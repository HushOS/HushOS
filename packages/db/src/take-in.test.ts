import { randomBytes, randomUUID } from 'node:crypto';
import { eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    addLinkInput,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    heldByAddLink,
    holdOwnWorkspace,
    resetDatabase,
    sentFileInput,
    unchecked,
} from '../test/helpers';
import * as signed from '../test/signed';
import { onSigningVersion3, penV2 } from '../test/writing';
import * as links from './add-links';
import { db } from './client';
import * as drive from './drive';
import {
    driveNodes,
    driveObjectDeletions,
    driveObjects,
    driveSentFiles,
    driveSignatureHalves,
    fileVersions,
} from './schema';
import * as rotations from './rotations';
import * as sent from './sent-files';
import * as taking from './take-in';

/*
 * What was sent through a link going into its maker's own drive: once, where it is allowed to and by
 * nobody else, with its space counted throughout. How it got here is sent-files.test.ts's; a family's
 * other people, and one a manager paused, are in family-shares.test.ts.
 */

const GB = 1n << 30n;
const MB = 1n << 20n;
type Folder = { id: string; keyEpoch: number };
type Sent = sent.BeginSentFile;
let owner: Awaited<ReturnType<typeof createTestAccount>>;
let top: Folder;
let inbox: Folder;

const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
    keyEpoch,
    parentKeyEpoch,
    keyEnvelope: randomBytes(72),
    metadataEnvelope: randomBytes(100),
});
const epoch = async () => (await drive.allocateKeyEpochs(owner.workspaceId, 1))!.from;
beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount({ quotaBytes: 100n * GB });
    await createTestIdentity(owner.userId);
    await holdOwnWorkspace(owner);
    const root = await signed.createRoot({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: envelopes(await epoch(), 1),
    });
    if (root.status !== 'created') throw new Error(root.status);
    top = root.root;
    inbox = await folder(top);
});
afterAll(closeDatabase);

async function folder(parent: Folder): Promise<Folder> {
    const made = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: [
            {
                id: randomUUID(),
                parentId: parent.id,
                envelopes: envelopes(await epoch(), parent.keyEpoch),
            },
        ],
    });
    if (made.status !== 'created') throw new Error(made.status);
    return made.nodes[0]!;
}
async function link(over: Partial<links.CreateAddLink> = {}) {
    const on = { workspaceId: owner.workspaceId, nodeId: inbox.id, makerUserId: owner.userId };
    const given = addLinkInput(on, over);
    expect((await links.createAddLink(given)).status).toBe('ok');
    return given;
}
async function waiting(on: links.CreateAddLink, size = MB) {
    const input = sentFileInput(on, { size });
    expect(await sent.beginSentFile(input)).toEqual({ status: 'ok' });
    const started = await sent.startReceiving(input.visit, input.id, input.object.id, input.box);
    if (started.status !== 'ok') throw new Error(started.status);
    expect(await sent.finishReceiving(started.row, size)).toEqual({ status: 'received' });
    return input;
}
/* What a device asks for one: into `into`, as it sees that folder and who may open it. */
async function asked(file: Sent, into: Folder = inbox) {
    const audience = await drive.audienceOf(owner.workspaceId, into.id);
    return {
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        linkId: file.visit.linkId,
        sentId: file.id,
        objectId: file.object.id,
        audience: drive.audienceDigest(audience ?? []),
        node: {
            id: randomUUID(),
            parentId: into.id,
            envelopes: envelopes(await epoch(), into.keyEpoch),
        },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
    };
}
async function takenIn(file: Sent, into?: Folder) {
    const result = await signed.takeIn(await asked(file, into));
    if (result.status !== 'ok') throw new Error(result.status);
    return result.node;
}
const at = (nodeId: string) => ({ workspaceId: owner.workspaceId, nodeId });
const storage = async () => {
    const { used, reserved } = (await drive.getStorage(owner.workspaceId))!;
    return { used, reserved };
};
const stillWaits = async () => (await db.select().from(driveSentFiles)).map(({ id }) => id).sort();
const stop = (on: links.CreateAddLink) =>
    links.stopAddLink(owner.workspaceId, on.id, owner.userId, null);

describe('taking in', () => {
    test('makes a new file of the maker’s over the object that is there, and moves no byte of space', async () => {
        const on = await link();
        const file = await waiting(on);
        const input = await asked(file);
        const since = (await drive.getPersonalWorkspace(owner.userId))!.changeSeq;
        const result = await signed.takeIn(input);
        expect(result).toMatchObject({
            status: 'ok',
            node: {
                id: input.node.id,
                parentId: inbox.id,
                metadataSigner: { id: owner.userId },
                currentVersion: {
                    id: input.version.id,
                    objectId: file.object.id,
                    status: 'ready',
                    signer: { id: owner.userId },
                },
            },
        });
        expect(await stillWaits()).toEqual([]);
        expect(await storage()).toEqual({ used: MB, reserved: 0n });
        expect(await drive.auditUsage()).toEqual([]);
        expect(await db.select().from(driveObjectDeletions)).toEqual([]);
        const [version] = await db.select().from(fileVersions);
        expect(version).toMatchObject({ writerLink: on.id, writtenBy: owner.userId });
        // Seen by a device that only asks what changed.
        const feed = await drive.listChanges({
            userId: owner.userId,
            workspaceId: owner.workspaceId,
            since,
        });
        expect(feed!.changes).toMatchObject([{ kind: 'node', node: { id: input.node.id } }]);
    });

    test('from a link that ended: what opens the files stays until the last one is in', async () => {
        const on = await link();
        const files = [await waiting(on), await waiting(on)];
        await stop(on);
        const { rows } = await taking.listWaitingFiles(owner.userId);
        expect(rows.map(({ id }) => id).sort()).toEqual(files.map(({ id }) => id).sort());
        expect(rows[0]).toMatchObject({
            record: { generation: 1, makerRecord: on.makerRecord },
            endedAt: expect.any(Date),
        });
        await takenIn(files[0]!);
        expect((await heldByAddLink(on.id)).sort()).toEqual([
            'makerRecord',
            'noticesDue',
            'waiting',
        ]);
        await takenIn(files[1]!);
        expect(await heldByAddLink(on.id)).toEqual([]);
    });

    test('two devices at once make one file, and the one whose answer was lost hears it again', async () => {
        const file = await waiting(await link());
        const both = [await asked(file), await asked(file)];
        const results = await Promise.all(both.map((input) => signed.takeIn(input)));
        expect(results.map(({ status }) => status).sort()).toEqual(['gone', 'ok']);
        const won = both[results.findIndex(({ status }) => status === 'ok')]!;
        const files = db.select().from(driveNodes).where(eq(driveNodes.kind, 'file'));
        expect((await files).map(({ id }) => id)).toEqual([won.node.id]);
        expect(await storage()).toEqual({ used: MB, reserved: 0n });
        // Also once it is in the Trash, but not once it is deleted for good.
        await drive.trashNode(at(won.node.id));
        expect(await signed.takeIn(won)).toMatchObject({
            status: 'taken',
            node: { id: won.node.id },
        });
        await drive.purgeNode(at(won.node.id));
        expect(await signed.takeIn(won)).toEqual({ status: 'gone' });
        expect(await files).toMatchObject([{ id: won.node.id, purgedAt: expect.any(Date) }]);
    });

    test('asked for again after the maker got new keys, it is the same file, and keeps the signatures it has', async () => {
        const given = await asked(await waiting(await link()));
        expect((await signed.takeIn(given)).status).toBe('ok');
        const kept = async () => {
            const [node] = await db.select().from(driveNodes).where(eq(driveNodes.kind, 'file'));
            const versions = await db.select().from(fileVersions);
            return [node!.metadataSignature, ...versions.map(({ signature }) => signature)];
        };
        const first = await kept();
        // The answer was lost, and the same file goes again as the new keys sign it.
        await onSigningVersion3(owner.userId);
        const pen = penV2(owner.userId, { form: 'saved' });
        const { objectId, ...rest } = given;
        const { workspaceId } = owner;
        const [nodeId, versionId] = [given.node.id, given.version.id];
        const { metadataEnvelope } = given.node.envelopes;
        const { contentKeyEnvelope } = given.version;
        const again = {
            ...rest,
            node: {
                ...given.node,
                envelopes: {
                    ...given.node.envelopes,
                    metadataSignature: await pen.name(
                        { workspaceId, nodeId, kind: 'file', metadataVersion: 1 },
                        metadataEnvelope,
                    ),
                },
            },
            version: {
                ...given.version,
                signature: await pen.version(
                    { workspaceId, nodeId, versionId, objectId, contentSuite: 3 },
                    contentKeyEnvelope,
                ),
            },
            halves: await pen.halves(),
        };
        const taken = { status: 'taken', node: { id: nodeId } };
        expect(await taking.takeInSentFile(again)).toMatchObject(taken);
        expect(await signed.takeIn(given)).toMatchObject(taken);
        expect(await kept()).toEqual(first);
        // Nothing stays of what signed a record that isn't there.
        expect(await db.select().from(driveSignatureHalves)).toEqual([]);
        expect(await storage()).toEqual({ used: MB, reserved: 0n });
    });

    test('a folder that can’t have it, or not as it was sealed, says why; the file waits, and another can', async () => {
        const [file, other] = [await waiting(await link()), await folder(top)];
        const stranger = await createTestAccount();
        await createTestIdentity(stranger.userId);
        const share = await waiting(await link());
        const input = await asked(file);
        const before = { waits: await stillWaits(), storage: await storage() };
        const wrong = async (over: object) => {
            const change = await signed.takeIn({ ...input, ...over });
            expect(await stillWaits()).toEqual(before.waits);
            expect(await storage()).toEqual(before.storage);
            return change;
        };
        const under = { ...input.node, envelopes: { ...input.node.envelopes, parentKeyEpoch: 99 } };
        expect(await wrong({ node: under })).toEqual({ status: 'stale' });
        const nowhere = { ...input.node, parentId: randomUUID() };
        expect(await wrong({ node: nowhere })).toEqual({ status: 'not-found' });
        const older = { ...input.version, contentKeyEnvelope: randomBytes(72) };
        expect(await wrong({ version: older })).toEqual({ status: 'invalid' });
        // Signed over another object: the bytes of one file under the name of another.
        expect(await wrong({ objectId: share.object.id })).toEqual({ status: 'bad-signature' });
        const same = { ...input.node, id: other.id };
        expect(await wrong({ node: same })).toEqual({ status: 'conflict' });
        // The store has lost it, for all the server knows: a file over nothing would look like one.
        const lost = (status: 'missing' | 'ready') =>
            db.update(driveObjects).set({ status }).where(eq(driveObjects.id, file.object.id));
        await lost('missing');
        expect(await wrong({})).toEqual({ status: 'unavailable' });
        await lost('ready');
        // Shared with somebody the device doesn’t know of yet.
        const shared = await drive.createShare({
            ...at(inbox.id),
            granterUserId: owner.userId,
            granteeUserId: stranger.userId,
            role: 'viewer',
            keyEpoch: inbox.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        expect(shared.status).toBe('ok');
        const audience = [`person:${stranger.userId}`];
        expect(await wrong({})).toEqual({ status: 'audience-changed', audience });
        await drive.trashNode(at(inbox.id));
        expect(await wrong({})).toEqual({ status: 'parent-trashed' });

        expect((await takenIn(file, other)).parentId).toBe(other.id);
        expect(await stillWaits()).toEqual([share.id]);
    });

    test('is nobody else’s: not to see, to take in or to delete', async () => {
        const on = await link();
        const file = await waiting(on);
        const other = await createTestAccount();
        await createTestIdentity(other.userId);
        expect((await taking.listWaitingFiles(other.userId)).rows).toEqual([]);
        const input = { ...(await asked(file)), userId: other.userId };
        expect(await signed.takeIn(input)).toEqual({ status: 'gone' });
        const { workspaceId } = owner;
        const which = { workspaceId, linkId: file.visit.linkId, id: file.id };
        expect(await taking.deleteWaitingFile(other.userId, which)).toBe('gone');
        // Nor is one that is still on its way anybody's to take in.
        const open = sentFileInput(on);
        await sent.beginSentFile(open);
        expect(await signed.takeIn(await asked(open))).toEqual({ status: 'gone' });
        expect((await taking.listWaitingFiles(owner.userId)).rows.map(({ id }) => id)).toEqual([
            file.id,
        ]);
        expect((await stillWaits()).length).toBe(2);
    });
});

/*
 * A stranger wrote it: everybody who can open the folder reads that from the two signatures, which an
 * app that was changed would make its owner's own (docs/integrity-design.md, "What the server enforces").
 */
describe('is never signed as its maker’s own writing', () => {
    const { SAVED } = signed;
    const refused = { status: 'bad-signature' };
    /* A copy's answer: its source may have been signed anew since it was read. */
    const changed = { status: 'stale' };
    /* Each record as one's own, the other as it should be, then both rightly. */
    const own = [
        { ...SAVED, name: 'ordinary' },
        { ...SAVED, version: 'ordinary' },
    ] satisfies signed.Forms[];
    type Made = { id: string; currentVersionId: string | null };
    const row = async (id: string) =>
        (await db.select().from(driveNodes).where(eq(driveNodes.id, id)))[0]!;
    const copy = async (of: Made, forms?: signed.Forms) =>
        signed.copyFile(
            {
                workspaceId: owner.workspaceId,
                userId: owner.userId,
                sourceNodeId: of.id,
                sourceVersionId: of.currentVersionId!,
                node: {
                    id: randomUUID(),
                    parentId: inbox.id,
                    envelopes: envelopes(await epoch(), inbox.keyEpoch),
                },
                version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            },
            forms,
        );
    const rename = (of: { id: string }, metadataVersion: number, forms?: signed.Forms) =>
        row(of.id).then(({ keyEpoch }) =>
            signed.renameNode(
                {
                    ...at(of.id),
                    userId: owner.userId,
                    metadataVersion,
                    keyEpoch: keyEpoch!,
                    metadataEnvelope: randomBytes(100),
                },
                forms,
            ),
        );
    /* New keys for one file, its name as `name` says. */
    async function rekeyed(of: Made, forms: signed.Forms, metadataFromKept?: number) {
        const ws = { workspaceId: owner.workspaceId, nodeId: of.id };
        const active = await rotations.startRotation({ ...ws, startedBy: owner.userId });
        if (!('rotation' in active) || !active.rotation) throw new Error(active.status);
        const [result] = await signed.rotateNodes(
            {
                workspaceId: owner.workspaceId,
                rootId: of.id,
                userId: owner.userId,
                targetEpoch: active.rotation.targetEpoch,
                nodes: [
                    {
                        id: of.id,
                        changeSeq: (await row(of.id)).changeSeq!,
                        parentKeyEpoch: inbox.keyEpoch,
                        keyEnvelope: randomBytes(72),
                        rotated: {
                            metadataEnvelope: randomBytes(100),
                            ...(metadataFromKept && { metadataFromKept }),
                            versions: [
                                {
                                    id: of.currentVersionId!,
                                    contentKeyEnvelope: randomBytes(84),
                                },
                            ],
                            shares: [],
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            },
            forms,
        );
        return result!.status;
    }

    test('when it is taken in, which nothing but the saved form will do', async () => {
        const file = await waiting(await link());
        const input = await asked(file);
        for (const forms of [...own, { ...SAVED, version: 'resealed' } as const])
            expect(await signed.takeIn(input, forms)).toEqual(refused);
        expect(await stillWaits()).toEqual([file.id]);
        expect((await signed.takeIn(input)).status).toBe('ok');
    });

    test('by a copy, or by what is made of that copy', async () => {
        const file = await takenIn(await waiting(await link()));
        for (const forms of own) expect(await copy(file, forms)).toEqual(changed);
        const first = await copy(file, SAVED);
        if (first.status !== 'ok') throw new Error(first.status);
        for (const forms of own) expect(await copy(first.node, forms)).toEqual(changed);
        expect(await rename(first.node, 1)).toEqual(refused);
        // One that an app couldn't check goes along as nobody's too, and stays it.
        const second = await copy(first.node, { name: 'resealed', version: 'resealed' });
        if (second.status !== 'ok') throw new Error(second.status);
        for (const forms of own) expect(await copy(second.node, forms)).toEqual(changed);
    });

    test('by a new name, on its own or with a new version', async () => {
        const file = await takenIn(await waiting(await link()));
        expect(await rename(file, 1)).toEqual(refused);
        expect((await rename(file, 1, SAVED)).status).toBe('ok');
        const { object, multipartId, expiresAt } = sentFileInput(await link());
        // What is in the new version is the maker's own; the name is still the one it came with,
        // also where that version counts as older, its transaction having begun first.
        const begun = await signed.beginUpload({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            node: {
                existing: true,
                id: file.id,
                keyEpoch: file.keyEpoch,
                expectedVersionId: file.currentVersion!.id,
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            object,
            multipartId,
            expiresAt,
        });
        if (begun.status !== 'ok') throw new Error(begun.status);
        await db
            .update(fileVersions)
            .set({ createdAt: new Date(0) })
            .where(isNull(fileVersions.writerLink));
        expect(await rename(file, 2)).toEqual(refused);
        const name = {
            metadataVersion: 2,
            keyEpoch: file.keyEpoch,
            metadataEnvelope: randomBytes(100),
        };
        const complete = async (form: 'ordinary' | 'saved') =>
            drive.startCompleting(
                owner.workspaceId,
                begun.uploadId,
                owner.userId,
                await signed.completedName(owner.userId, begun.uploadId, name, form),
            );
        expect(await complete('ordinary')).toEqual(refused);
        expect((await complete('saved')).status).toBe('ok');
    });

    test('by a key change, nor by the older name one puts back', async () => {
        const file = await takenIn(await waiting(await link()));
        for (const forms of own) expect(await rekeyed(file, forms)).toBe('unsupported');
        expect((await rename(file, 1, SAVED)).status).toBe('ok');
        expect(await rekeyed(file, own[0]!, 1)).toBe('unsupported');
        expect(await rekeyed(file, SAVED, 1)).toBe('ok');
    });

    test('once the signatures on it say nothing any more: it still came through a link', async () => {
        const file = await takenIn(await waiting(await link()));
        await db
            .update(fileVersions)
            .set({ signature: unchecked(randomBytes(64)) })
            .where(eq(fileVersions.id, file.currentVersion!.id));
        await db
            .update(driveNodes)
            .set({ metadataSignature: unchecked(randomBytes(64)) })
            .where(eq(driveNodes.id, file.id));
        for (const forms of own) expect(await copy(file, forms)).toEqual(changed);
        for (const forms of own) expect(await rekeyed(file, forms)).toBe('unsupported');
    });
});

test('deleted instead: its bytes come back and the store is told, and the next one still waits', async () => {
    const on = await link();
    const [file, kept] = [await waiting(on), await waiting(on)];
    await stop(on);
    const which = (id: string) => ({ workspaceId: owner.workspaceId, linkId: on.id, id });
    expect(await taking.deleteWaitingFile(owner.userId, which(file.id))).toBe('deleted');
    expect(await taking.deleteWaitingFile(owner.userId, which(file.id))).toBe('gone');
    expect(await stillWaits()).toEqual([kept.id]);
    expect(await storage()).toEqual({ used: MB, reserved: 0n });
    expect(await db.select().from(driveObjectDeletions)).toMatchObject([
        { objectId: file.object.id },
    ]);
    expect((await heldByAddLink(on.id)).sort()).toEqual(['makerRecord', 'noticesDue', 'waiting']);
    await taking.deleteWaitingFile(owner.userId, which(kept.id));
    expect(await heldByAddLink(on.id)).toEqual([]);
});

test('a page at a time, each file once, whatever can’t be taken in', async () => {
    const on = await link();
    const elsewhere = await waiting(await link({ nodeId: (await folder(top)).id }));
    await db.execute(sql`
        with made as (
            insert into drive_objects (id, workspace_id, object_key, content_suite, chunk_size,
                chunk_count, content_nonce, ciphertext_size, status, ready_at)
            select gen_random_uuid(), ${owner.workspaceId}, gen_random_uuid()::text, 3, 8388608, 1,
                ${randomBytes(16)}, 16, 'ready', now()
            from generate_series(1, 100) returning id
        )
        insert into drive_sent_files (id, link_id, workspace_id, generation, visit_id, object_id,
            key_envelope, body, status, received_at)
        select gen_random_uuid(), ${on.id}, ${owner.workspaceId}, 1, gen_random_uuid(), id,
            ${randomBytes(1704)}, ${randomBytes(340)}, 'waiting', now()
        from made`);
    const seen: string[] = [];
    const pages: number[] = [];
    let after: string | null = null;
    do {
        const page = await taking.listWaitingFiles(owner.userId, after);
        pages.push(page.rows.length);
        seen.push(...page.rows.map(({ id }) => id));
        after = page.more ? page.rows.at(-1)!.objectId : null;
    } while (after);
    expect(pages).toEqual([50, 50, 1]);
    expect(seen.sort()).toEqual(await stillWaits());
    expect(seen).toContain(elsewhere.id);
});

test('what waits says which folders it is in, and which of them are in the Trash', async () => {
    const shelf = await folder(top);
    const inner = await folder(shelf);
    const on = await link({ nodeId: inner.id });
    await waiting(on);
    const row = async () => (await taking.listWaitingFiles(owner.userId)).rows[0]!;
    const trashed = async () => (await row()).trashed;
    expect((await row()).path.sort()).toEqual([top.id, shelf.id, inner.id].sort());
    expect(await trashed()).toEqual([]);
    await drive.trashNode(at(inner.id));
    expect(await trashed()).toEqual([inner.id]);
    await drive.trashNode(at(shelf.id));
    expect((await trashed()).sort()).toEqual([inner.id, shelf.id].sort());
});

test('what waits for a folder in the Trash, or in one, is space that emptying it frees', async () => {
    const shelf = await folder(top);
    const inner = await folder(shelf);
    const free = async () => (await drive.getStorageBreakdown(owner.workspaceId)).trashBytes;
    const on = await link({ nodeId: inner.id });
    await waiting(on, 4n * MB);
    await waiting(await link({ nodeId: shelf.id }), 2n * MB);
    await waiting(await link(), MB);
    // Not whole yet: it holds space of its own, which its end gives back.
    expect(await sent.beginSentFile(sentFileInput(on, { size: MB }))).toEqual({ status: 'ok' });
    expect(await free()).toBe(0n);
    await drive.trashNode(at(shelf.id));
    expect(await free()).toBe(6n * MB);
});

describe('what a link brought', () => {
    test('counts towards its space while it is stored: taken in, an earlier version, in the Trash', async () => {
        const on = await link({ spaceLimit: 10n * MB });
        const [first, second] = [await waiting(on, 4n * MB), await waiting(on, 4n * MB)];
        const fits = async () => {
            const file = sentFileInput(on, { size: 4n * MB });
            const { status } = await sent.beginSentFile(file);
            if (status === 'ok') await sent.cancelSentFile(file.visit, file.id);
            return status;
        };
        const [one, two] = [await takenIn(first), await takenIn(second)];
        expect(await fits()).toBe('full');
        const [listed] = await links.listAddLinks(owner.workspaceId, inbox.id, owner.userId);
        expect(listed!.maker).toMatchObject({ waiting: 0, files: 2, bytes: String(8n * MB) });

        // A copy is the owner's, and so is what they save on top; what lies beneath is still the link's.
        const copied = await signed.copyFile(
            {
                workspaceId: owner.workspaceId,
                userId: owner.userId,
                sourceNodeId: two.id,
                sourceVersionId: two.currentVersion!.id,
                node: {
                    id: randomUUID(),
                    parentId: inbox.id,
                    envelopes: envelopes(await epoch(), inbox.keyEpoch),
                },
                version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            },
            signed.SAVED,
        );
        expect(copied.status).toBe('ok');
        const { object, multipartId, expiresAt } = sentFileInput(on, { size: 4n * MB });
        const saved = await signed.beginUpload({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            node: {
                existing: true,
                id: one.id,
                keyEpoch: one.keyEpoch,
                expectedVersionId: one.currentVersion!.id,
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            object,
            multipartId,
            expiresAt,
        });
        if (saved.status !== 'ok') throw new Error(saved.status);
        await drive.startCompleting(owner.workspaceId, saved.uploadId);
        await drive.finishCompleting(owner.workspaceId, saved.uploadId, 4n * MB);
        await drive.trashNode(at(two.id));
        expect(await fits()).toBe('full');
        const brought = async () =>
            (await links.listAddLinks(owner.workspaceId, inbox.id, owner.userId))[0]!.maker;
        expect(await brought()).toMatchObject({ files: 2, bytes: String(8n * MB) });

        await drive.purgeNode(at(two.id));
        expect(await brought()).toMatchObject({ files: 1, bytes: String(4n * MB) });
        expect(await fits()).toBe('ok');
        await waiting(on, 4n * MB);
        expect(await fits()).toBe('full');
        expect(await brought()).toMatchObject({ waiting: 1, files: 2, bytes: String(8n * MB) });
    });

    test('a thousand files at most, those taken in with them', async () => {
        const on = await link({ spaceLimit: null });
        const first = await waiting(on);
        await takenIn(first);
        await db.execute(sql`
            with made as (
                insert into drive_objects (id, workspace_id, object_key, content_suite, chunk_size,
                    chunk_count, content_nonce, ciphertext_size, status, ready_at)
                select gen_random_uuid(), ${owner.workspaceId}, gen_random_uuid()::text, 3, 8388608,
                    1, ${randomBytes(16)}, 16, 'ready', now()
                from generate_series(1, 998) returning id
            )
            insert into drive_sent_files (id, link_id, workspace_id, generation, visit_id,
                object_id, key_envelope, body, status, received_at)
            select gen_random_uuid(), ${on.id}, ${owner.workspaceId}, 1, gen_random_uuid(), id,
                ${randomBytes(1704)}, ${randomBytes(340)}, 'waiting', now()
            from made`);
        await waiting(on);
        expect((await sent.beginSentFile(sentFileInput(on))).status).toBe('full');
    });

    test('its own reading of a link is the maker’s alone', async () => {
        const on = await link();
        await waiting(on);
        const other = await createTestAccount();
        const [seen] = await links.listAddLinks(owner.workspaceId, inbox.id, other.userId);
        expect(seen!.maker).toBeNull();
        expect(Object.keys(seen!)).not.toEqual(expect.arrayContaining(['waiting']));
        expect(Object.keys(seen!)).not.toEqual(expect.arrayContaining(['bytes']));
    });
});
