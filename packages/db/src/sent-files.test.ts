import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    addLinkInput,
    addLinkSeal,
    closeDatabase,
    copyRacesDeletion,
    createTestAccount,
    createTestIdentity,
    heldByAddLink,
    holdOwnWorkspace,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import * as signed from '../test/signed';
import * as links from './add-links';
import { dropSentFiles, endExpiredAddLinks } from './add-links-end';
import { setUserSuspended } from './auth';
import { db } from './client';
import * as drive from './drive';
import { recordLinkNotices } from './link-notices';
import {
    driveAddLinks,
    driveNodes,
    driveObjectDeletions,
    driveObjects,
    driveSentFiles,
    workspaceStorage,
} from './schema';
import * as sent from './sent-files';

/*
 * Files sent through a link that lets people add files, in someone's own drive of 100 GB: whose space
 * they take and how much, who may go on with an upload, what stops one, and what a link that ended
 * keeps while they wait. A family's ways of ending a link are in groups.test.ts.
 */

const GB = 1n << 30n;
const MB = 1n << 20n;
type Link = links.CreateAddLink;
let owner: Awaited<ReturnType<typeof createTestAccount>>;
let inbox: { id: string; keyEpoch: number };

const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
    keyEpoch,
    parentKeyEpoch,
    keyEnvelope: randomBytes(72),
    metadataEnvelope: randomBytes(100),
});
beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount({ quotaBytes: 100n * GB });
    await createTestIdentity(owner.userId);
    await holdOwnWorkspace(owner);
    const { from } = (await drive.allocateKeyEpochs(owner.workspaceId, 1))!;
    const root = await signed.createRoot({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: envelopes(from, 1),
    });
    if (root.status !== 'created') throw new Error(root.status);
    inbox = await folder(root.root);
});
afterAll(closeDatabase);

async function folder(parent: { id: string; keyEpoch: number }) {
    const { from } = (await drive.allocateKeyEpochs(owner.workspaceId, 1))!;
    const made = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: [
            { id: randomUUID(), parentId: parent.id, envelopes: envelopes(from, parent.keyEpoch) },
        ],
    });
    if (made.status !== 'created') throw new Error(made.status);
    return made.nodes[0]!;
}
async function link(over: Partial<Link> = {}) {
    const on = { workspaceId: owner.workspaceId, nodeId: inbox.id, makerUserId: owner.userId };
    const given = addLinkInput(on, over);
    const result = await links.createAddLink(given);
    if (result.status !== 'ok') throw new Error(result.status);
    return given;
}
type Over = Parameters<typeof sentFileInput>[1];
/* Begun, and its bytes at the store as far as the database is told. */
async function begun(on: Link, over?: Over) {
    const input = sentFileInput(on, over);
    expect(await sent.beginSentFile(input)).toEqual({ status: 'ok' });
    return input;
}
const starting =
    ({ object, box }: ReturnType<typeof sentFileInput>) =>
    (visit: sent.Visit, id: string) =>
        sent.startReceiving(visit, id, object.id, box);
async function completing(on: Link, over?: Over) {
    const input = await begun(on, over);
    const started = await sent.startReceiving(input.visit, input.id, input.object.id, input.box);
    if (started.status !== 'ok') throw new Error(started.status);
    return { input, row: started.row };
}
async function waiting(on: Link, over?: Over) {
    const { input, row } = await completing(on, over);
    expect(await sent.finishReceiving(row, row.ciphertextSize)).toEqual({ status: 'received' });
    return input;
}
const tries = async (on: Link, over?: Over) =>
    (await sent.beginSentFile(sentFileInput(on, over))).status;
async function storage() {
    const { used, reserved } = (await drive.getStorage(owner.workspaceId))!;
    return { used, reserved };
}
/* The least there is: an empty file's tag. */
const LEAST = 16n;
const NOTHING = { used: 0n, reserved: 0n };
const statuses = async () =>
    (await db.select().from(driveSentFiles)).map(({ status }) => status).sort();
/* The objects the store is to delete. */
const retired = async () =>
    (await db.select().from(driveObjectDeletions)).map(({ objectId }) => objectId).sort();
const taken = (input: sent.BeginSentFile) =>
    db.transaction((tx) => dropSentFiles(tx, eq(driveSentFiles.id, input.id)));
const stop = (on: Link) => links.stopAddLink(owner.workspaceId, on.id, owner.userId, null);
const own = () => ({ workspaceId: owner.workspaceId, nodeId: inbox.id });

describe('a file sent', () => {
    test('takes the owner’s space from the first byte, waits, and makes nothing in the drive', async () => {
        const on = await link();
        const before = await db.select().from(driveNodes);
        const { input, row } = await completing(on);
        expect(await storage()).toEqual({ used: 0n, reserved: MB });
        expect(await sent.finishReceiving(row, MB)).toEqual({ status: 'received' });
        expect(await storage()).toEqual({ used: MB, reserved: 0n });
        expect(await drive.auditUsage()).toEqual([]);
        expect(await db.select().from(driveNodes)).toEqual(before);
        const [file] = await db.select().from(driveSentFiles);
        expect(file).toMatchObject({
            id: input.id,
            status: 'waiting',
            ...input.box,
            expiresAt: null,
        });
    });

    test('is received once, however often its end is asked for', async () => {
        const { input, row } = await completing(await link());
        expect(
            await sent.startReceiving(input.visit, input.id, input.object.id, input.box),
        ).toMatchObject({
            status: 'ok',
        });
        for (let i = 0; i < 2; i++)
            expect(await sent.finishReceiving(row, MB)).toEqual({ status: 'received' });
        // The page didn't hear the answer, and asks from the start.
        expect(
            await sent.startReceiving(input.visit, input.id, input.object.id, input.box),
        ).toMatchObject({
            status: 'ok',
            row: { status: 'waiting' },
        });
        expect(await storage()).toEqual({ used: MB, reserved: 0n });
    });

    test('has its box from the end of its upload on, and never another', async () => {
        const on = await link();
        const input = await begun(on);
        const box = async () => {
            const [{ keyEnvelope, body, status }] = (await db.select().from(driveSentFiles)) as [
                typeof driveSentFiles.$inferSelect,
            ];
            return { keyEnvelope, body, status };
        };
        const end = (over: object = {}, visit = input.visit, objectId = input.object.id) =>
            sent.startReceiving(visit, input.id, objectId, { ...input.box, ...over });
        const none = { keyEnvelope: null, body: null, status: 'open' };
        expect(await box()).toEqual(none);
        // Refused, nothing of it is kept: under a password changed since, or for another visit.
        const before = { ...input.visit, generation: 2 };
        expect(await end({}, before)).toEqual({ status: 'changed' });
        expect(await end({}, { ...input.visit, visitId: randomUUID() })).toEqual({
            status: 'not-found',
        });
        // Or for another object, under which it would never open: the right one still gets in after it.
        expect(await end({}, input.visit, randomUUID())).toEqual({ status: 'another' });
        expect(await box()).toEqual(none);
        // The upload isn't over without one, whatever writes it.
        await expect(
            db.update(driveSentFiles).set({ status: 'completing', completingAt: new Date() }),
        ).rejects.toMatchObject({ cause: { constraint: 'drive_sent_files_sealed' } });
        const started = await end();
        if (started.status !== 'ok') throw new Error(started.status);
        const other = sentFileInput(on).box;
        const refused = async () => {
            for (const part of ['keyEnvelope', 'body'] as const)
                expect(await end({ [part]: other[part] })).toEqual({ status: 'another' });
            expect(await end()).toMatchObject({ status: 'ok' });
        };
        await refused();
        expect(await box()).toEqual({ ...input.box, status: 'completing' });
        await sent.finishReceiving(started.row, MB);
        await refused();
        expect(await box()).toEqual({ ...input.box, status: 'waiting' });
    });

    test('that isn’t whole at the store is let go, and its space with it', async () => {
        for (const stored of [null, MB - 1n]) {
            const { row } = await completing(await link());
            expect(await sent.finishReceiving(row, stored)).toEqual({ status: 'size-mismatch' });
        }
        expect(await statuses()).toEqual([]);
        expect(await storage()).toEqual(NOTHING);
        expect(await retired()).toHaveLength(2);
    });

    test('under an id already used reserves nothing, and leaves the first as it was', async () => {
        const on = await link();
        const first = await begun(on);
        const again = { ...sentFileInput(on), id: first.id };
        expect(await sent.beginSentFile(again)).toEqual({ status: 'conflict' });
        expect(await sent.beginSentFile({ ...again, object: first.object })).toEqual({
            status: 'conflict',
        });
        expect(await storage()).toEqual({ used: 0n, reserved: MB });
        expect(await db.select().from(driveObjects)).toHaveLength(1);
        // Another link's may be the same: it says nothing of this one.
        await begun(await link(), { id: first.id });
    });

    test('asked for again by its own visit is the one that began, also when it was the last that fits', async () => {
        const on = await link({ spaceLimit: MB });
        const first = await begun(on);
        const lost = { ...first, multipartId: 'another' };
        expect(await sent.beginSentFile(lost)).toMatchObject({
            status: 'begun',
            row: { objectId: first.object.id, multipartId: first.multipartId, status: 'open' },
        });
        expect(await storage()).toEqual({ used: 0n, reserved: MB });
        expect(await tries(on)).toBe('full');
    });
});

describe('who may go on with an upload', () => {
    test('its own visit, through its own link, and nobody else', async () => {
        const [on, other] = [await link(), await link()];
        const input = await begun(on);
        const stranger = { ...input.visit, visitId: randomUUID() };
        // A ticket for one link shown with the token of another, either way round.
        const crossed = [
            { ...input.visit, tokenHash: other.tokenHash },
            { ...input.visit, linkId: other.id },
        ];
        for (const act of [sent.getSentFile, starting(input), sent.cancelSentFile]) {
            expect(await act(stranger, input.id)).toEqual({ status: 'not-found' });
            for (const visit of crossed)
                expect(await act(visit, input.id)).toEqual({ status: 'gone' });
        }
        for (const visit of crossed)
            expect(await sent.beginSentFile({ ...sentFileInput(on), visit })).toEqual({
                status: 'gone',
            });
        expect(await sent.getSentFile(input.visit, input.id)).toMatchObject({ status: 'ok' });
        expect(await sent.cancelSentFile(input.visit, input.id)).toMatchObject({ status: 'ok' });
        expect(await storage()).toEqual(NOTHING);
        expect(await retired()).toEqual([input.object.id]);
    });

    test('and once it is whole, not even that visit can take it back', async () => {
        const on = await link();
        const input = await waiting(on);
        const { input: ending } = await completing(on);
        for (const { visit, id } of [input, ending])
            expect(await sent.cancelSentFile(visit, id)).toEqual({ status: 'too-late' });
        expect(await statuses()).toEqual(['completing', 'waiting']);
    });

    test('one cancelled is not begun again under its ids: its bytes are deleted by them', async () => {
        const input = await begun(await link());
        expect(await sent.cancelSentFile(input.visit, input.id)).toMatchObject({ status: 'ok' });
        expect(await sent.beginSentFile(input)).toEqual({ status: 'conflict' });
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
        expect(await db.select().from(driveObjects)).toHaveLength(0);
    });

    test('one let go of after its time is not begun again as it was, only under new ids', async () => {
        const on = await link();
        const input = await begun(on, { expiresAt: new Date(Date.now() - 1000) });
        for (const row of await sent.listUnfinishedSentFiles())
            expect(await sent.releaseSentFile(row)).toBe(true);
        // Its answer was lost, and the page asks once more: before the store was told, and after.
        const again = { ...input, expiresAt: new Date(Date.now() + 86_400_000) };
        expect(await sent.beginSentFile(again)).toEqual({ status: 'conflict' });
        await drive.markPrimaryDeleted(input.object.id, null);
        expect(await sent.beginSentFile(again)).toEqual({ status: 'conflict' });
        expect(await storage()).toEqual(NOTHING);
        expect(await tries(on, { visitId: input.visit.visitId })).toBe('ok');
    });

    test('an upload past its time can’t be ended', async () => {
        const input = await begun(await link(), { expiresAt: new Date(Date.now() - 1000) });
        expect(
            await sent.startReceiving(input.visit, input.id, input.object.id, input.box),
        ).toEqual({
            status: 'expired',
        });
    });
});

/* What can happen to a link between a visitor's requests, and what they are told. */
const stops: [string, (on: Link) => Promise<unknown>, 'gone' | 'changed'][] = [
    ['stopped', stop, 'gone'],
    [
        'past its end date',
        (on) =>
            db
                .update(driveAddLinks)
                .set({ expiresAt: new Date(Date.now() - 1000) })
                .where(eq(driveAddLinks.id, on.id)),
        'gone',
    ],
    [
        'given a new password',
        (on) =>
            links.updateAddLink({
                userId: owner.userId,
                workspaceId: owner.workspaceId,
                linkId: on.id,
                generation: 1,
                seal: addLinkSeal(),
            }),
        'changed',
    ],
    ['its maker suspended', () => setUserSuspended(owner.userId, true), 'gone'],
    ['its folder in the Trash', () => drive.trashNode(own()), 'gone'],
    ['its folder removed by an operator', () => drive.removeNode(own()), 'gone'],
];
describe.each(stops)('a link %s', (_how, change, status) => {
    test('begins nothing, and hands out nothing for what was begun', async () => {
        const on = await link();
        const input = await begun(on);
        await change(on);
        expect(await tries(on)).toBe(status);
        for (const act of [sent.getSentFile, starting(input), sent.cancelSentFile])
            expect(await act(input.visit, input.id)).toEqual({ status });
    });

    test('takes in no upload the store was finishing, and gives its space back', async () => {
        const on = await link();
        const { input, row } = await completing(on);
        await change(on);
        expect(await sent.finishReceiving(row, MB)).toEqual({ status });
        expect(await statuses()).toEqual([]);
        expect(await storage()).toEqual(NOTHING);
        expect(await retired()).toEqual([input.object.id]);
    });
});

describe('space', () => {
    test('a link takes its own limit and no byte more, what waits and what is on its way counted', async () => {
        const on = await link({ spaceLimit: 10n * MB });
        await waiting(on, { size: 4n * MB });
        await begun(on, { size: 4n * MB });
        expect(await tries(on, { size: 2n * MB + LEAST })).toBe('full');
        // Another link's files are not its own.
        await waiting(await link(), { size: 4n * MB });
        await begun(on, { size: 2n * MB });
        expect(await tries(on, { size: LEAST })).toBe('full');
    });

    test('a limit lowered while a file was on its way holds at its end', async () => {
        const on = await link({ spaceLimit: null });
        const first = await waiting(on, { size: 100n * MB });
        const { row } = await completing(on, { size: LEAST });
        const change = { userId: owner.userId, workspaceId: owner.workspaceId, linkId: on.id };
        await links.updateAddLink({ ...change, generation: 1, spaceLimit: 100n * MB });
        expect(await sent.finishReceiving(row, LEAST)).toEqual({ status: 'full' });
        // What is here already stays.
        expect((await db.select().from(driveSentFiles)).map(({ id }) => id)).toEqual([first.id]);
    });

    test('a link without one leaves a tenth of the storage free, 10 GB at most', async () => {
        const on = await link({ spaceLimit: null });
        await begun(on, { size: 90n * GB });
        expect(await tries(on, { size: LEAST })).toBe('full');
        // The owner's own uploads aren't held to it: the tenth is theirs.
        expect((await drive.getStorage(owner.workspaceId))!.free).toBe(10n * GB);
        // A tenth of 1,000 GB would be more.
        await db.update(workspaceStorage).set({ baseQuotaBytes: 1000n * GB });
        await begun(on, { size: 900n * GB });
        expect(await tries(on, { size: LEAST })).toBe('full');
    });

    test('sent at once, they don’t get past what one link, or the drive, has left', async () => {
        const small = await link({ spaceLimit: 10n * MB });
        const four = Array.from({ length: 4 }, () => tries(small, { size: 4n * MB }));
        expect((await Promise.all(four)).sort()).toEqual(['full', 'full', 'ok', 'ok']);
        const both = [await link({ spaceLimit: null }), await link({ spaceLimit: null })];
        const large = both.map((on) => tries(on, { size: 60n * GB }));
        expect((await Promise.all(large)).sort()).toEqual(['full', 'ok']);
        expect(await storage()).toEqual({ used: 0n, reserved: 60n * GB + 8n * MB });
    });

    test('at the same moment as the owner’s own upload, the two never take more than there is, nor a sender the tenth', async () => {
        const ownUpload = async (size: bigint) => {
            const { object, multipartId, expiresAt } = sentFileInput(on, { size });
            const { from } = (await drive.allocateKeyEpochs(owner.workspaceId, 1))!;
            const result = await signed.beginUpload({
                workspaceId: owner.workspaceId,
                userId: owner.userId,
                node: {
                    existing: false,
                    id: randomUUID(),
                    parentId: inbox.id,
                    envelopes: envelopes(from, inbox.keyEpoch),
                },
                version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
                object,
                multipartId,
                expiresAt,
            });
            return result.status;
        };
        const on = await link({ spaceLimit: null });
        const both = [tries(on, { size: 60n * GB }), ownUpload(60n * GB)];
        expect((await Promise.all(both)).filter((status) => status === 'ok')).toHaveLength(1);
        expect((await storage()).reserved).toBe(60n * GB);
        // 40 GB left: each fits beside the other, but for the tenth, which only the owner may use.
        const [theirs, mine] = await Promise.all([
            tries(on, { size: 25n * GB }),
            ownUpload(10n * GB),
        ]);
        expect(mine).toBe('ok');
        const { reserved } = await storage();
        expect(reserved).toBe(theirs === 'ok' ? 95n * GB : 70n * GB);
        expect(await tries(on, { size: 21n * GB })).toBe('full');
        expect(await ownUpload(100n * GB - reserved)).toBe('ok');
        expect(await ownUpload(LEAST)).toBe('over-quota');
    });

    test('five at once from one visit, twenty through one link, however many visits', async () => {
        const on = await link();
        for (let visit = 0; visit < 4; visit++) {
            const visitId = randomUUID();
            for (let i = 0; i < 5; i++) await begun(on, { visitId });
            expect(await tries(on, { visitId })).toBe('busy');
        }
        expect(await tries(on)).toBe('busy');
        // Nobody else's link is held up by it, and one that has ended leaves room for the next.
        expect(await tries(await link())).toBe('ok');
        const [open] = await db
            .select()
            .from(driveSentFiles)
            .where(eq(driveSentFiles.linkId, on.id));
        await db.transaction((tx) => dropSentFiles(tx, eq(driveSentFiles.id, open!.id)));
        expect(await tries(on)).toBe('ok');
    });

    test('a thousand files wait at most', async () => {
        const on = await link({ spaceLimit: null });
        await db.execute(sql`
            with made as (
                insert into drive_objects (id, workspace_id, object_key, content_suite, chunk_size,
                    chunk_count, content_nonce, ciphertext_size, status, ready_at)
                select gen_random_uuid(), ${owner.workspaceId}, gen_random_uuid()::text, 3, 8388608, 1,
                    ${randomBytes(16)}, 16, 'ready', now()
                from generate_series(1, 999) returning id
            )
            insert into drive_sent_files (id, link_id, workspace_id, generation, visit_id, object_id,
                key_envelope, body, status, received_at)
            select gen_random_uuid(), ${on.id}, ${owner.workspaceId}, 1, gen_random_uuid(), id,
                ${randomBytes(1704)}, ${randomBytes(340)}, 'waiting', now()
            from made`);
        await waiting(on);
        const said: string[] = [];
        const say = async (some: { kind: string }[]) => said.push(...some.map(({ kind }) => kind));
        await recordLinkNotices(say);
        expect(await tries(on)).toBe('full');
        await recordLinkNotices(say);
        expect(said).toEqual(['link-files', 'link-full']);
        expect(await tries(await link())).toBe('ok');
    });
});

describe('a link that ended while files wait', () => {
    // And what is still to be said, which nobody asked for here.
    const kept = ['generation', 'makerRecord', 'noticesDue', 'waiting'];
    const ways: [string, (on: Link) => Promise<unknown>][] = [
        ['stopped', stop],
        [
            'by its date',
            async (on) => {
                await stops[1]![1](on);
                expect(await endExpiredAddLinks()).toBe(1);
            },
        ],
    ];
    test.each(ways)(
        '%s: keeps what opens them, and nothing else, until the last one is gone',
        async (_how, end) => {
            const on = await link();
            const seal = addLinkSeal();
            await links.updateAddLink({
                userId: owner.userId,
                workspaceId: owner.workspaceId,
                linkId: on.id,
                generation: 1,
                seal,
            });
            const files = [
                await waiting(on, { generation: 2 }),
                await waiting(on, { generation: 2 }),
            ];
            await end(on);
            const row = async () =>
                (await db.select().from(driveAddLinks).where(eq(driveAddLinks.id, on.id)))[0];
            expect((await heldByAddLink(on.id)).sort()).toEqual(kept);
            expect(await row()).toMatchObject({ generation: 2, makerRecord: seal.makerRecord });
            await taken(files[0]!);
            expect((await heldByAddLink(on.id)).sort()).toEqual(kept);
            expect(await row()).toMatchObject({ generation: 2, makerRecord: seal.makerRecord });
            await taken(files[1]!);
            expect(await heldByAddLink(on.id)).toEqual([]);
        },
    );

    test('one that is live keeps all of it when the last one is gone', async () => {
        const on = await link();
        const before = await heldByAddLink(on.id);
        await taken(await waiting(on));
        expect(await heldByAddLink(on.id)).toEqual(expect.arrayContaining(before));
        expect((await links.resolveAddLink(on.tokenHash)).link?.id).toBe(on.id);
    });

    test('an upload that never became whole keeps nothing', async () => {
        const on = await link();
        await begun(on);
        await completing(on);
        await stop(on);
        expect(await heldByAddLink(on.id)).toEqual([]);
    });
});

test.each(['copy', 'deletion'] as const)(
    'a copy that begins while a sent file is let go is on the outbox row, the %s first',
    async (first) => {
        const input = await waiting(await link());
        const go = () => taken(input);
        expect(await copyRacesDeletion(first, input.object.id, go, drive.beginCopy)).toBe(true);
    },
);

describe('what goes with its folder', () => {
    const gone: [string, () => Promise<unknown>][] = [
        [
            'deleted for good',
            async () => {
                await drive.trashNode(own());
                expect((await drive.purgeNode(own())).status).toBe('ok');
                while (await drive.purgeDescendants());
            },
        ],
        ['removed by an operator', () => drive.removeNode(own())],
    ];
    test.each(gone)(
        '%s: files that wait, uploads, their space and the record',
        async (_how, end) => {
            // The second is on a folder inside, and over before the folder goes.
            const [on, ended] = [await link(), await link({ nodeId: (await folder(inbox)).id })];
            const files = [await waiting(on), await begun(on), await waiting(ended)];
            await stop(ended);
            await end();
            expect(await statuses()).toEqual([]);
            expect(await storage()).toEqual(NOTHING);
            expect(await retired()).toEqual(files.map(({ object }) => object.id).sort());
            for (const { id } of [on, ended]) expect(await heldByAddLink(id)).toEqual([]);
            expect(await drive.auditUsage()).toEqual([]);
        },
    );

    test('in the Trash it keeps them, and has them when it is put back', async () => {
        const on = await link();
        await waiting(on);
        await drive.trashNode(own());
        expect(await storage()).toEqual({ used: MB, reserved: 0n });
        await drive.restoreNode(own());
        expect(await statuses()).toEqual(['waiting']);
        expect(await tries(on)).toBe('ok');
    });
});

test('the clean-up finds uploads that ended, ran out or hang, and none that go on or wait', async () => {
    const [on, ended] = [await link(), await link()];
    await waiting(on);
    await begun(on);
    await completing(on);
    const late = await begun(on, { expiresAt: new Date(Date.now() - 1000) });
    const { input: hung } = await completing(on);
    await db
        .update(driveSentFiles)
        .set({ completingAt: new Date(Date.now() - 3_700_000) })
        .where(eq(driveSentFiles.id, hung.id));
    await waiting(ended);
    const open = await begun(ended);
    await stop(ended);
    const found = await sent.listUnfinishedSentFiles();
    expect(found.map(({ objectId }) => objectId).sort()).toEqual(
        [late, hung, open].map(({ object }) => object.id).sort(),
    );
    // One that became whole after it was listed is not let go.
    const one = found.find(({ objectId }) => objectId === hung.object.id)!;
    expect(await sent.finishReceiving(one, MB)).toEqual({ status: 'received' });
    expect(await sent.releaseSentFile(one)).toBe(false);
    for (const row of found.filter((row) => row !== one))
        expect(await sent.releaseSentFile(row)).toBe(true);
    expect(await statuses()).toEqual(['completing', 'open', 'waiting', 'waiting', 'waiting']);
    expect(await storage()).toEqual({ used: 3n * MB, reserved: 2n * MB });
});
