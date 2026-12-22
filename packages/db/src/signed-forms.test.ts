import { randomBytes, randomUUID } from 'node:crypto';
import { log } from '@hushos/logging';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    closeDatabase,
    createTestIdentity,
    createTestAccount,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import * as signed from '../test/signed';
import { driveWithInbox, envelopes, type Folder } from '../test/taking';
import { db } from './client';
import * as drive from './drive';
import * as rotations from './rotations';
import { accountIdentities, driveKeptNames, driveNodes, fileVersions } from './schema';

/*
 * What is made from a record that is nobody's own writing (saved from a link, or locked again by
 * somebody who couldn't check it) can't be signed as one's own. What came through an "add files" link
 * is take-in.test.ts's, a move to another drive drive.moves.test.ts's, a family's kept records
 * drive.rekeyed.test.ts's.
 */

const { SAVED } = signed;
const RESEALED = { name: 'resealed', version: 'resealed' } satisfies signed.Forms;
const NOBODYS = [SAVED, RESEALED];
const refused = { status: 'bad-signature' };
type Made = { id: string; currentVersionId: string | null };
let my: Awaited<ReturnType<typeof driveWithInbox>>;
/* Somebody else, who may change what is in the inbox. */
let editor: string;

beforeEach(async () => {
    await resetDatabase();
    my = await driveWithInbox();
    const other = await createTestAccount();
    await createTestIdentity(other.userId);
    editor = other.userId;
    const shared = await drive.createShare({
        workspaceId: my.owner.workspaceId,
        nodeId: my.inbox.id,
        granterUserId: my.owner.userId,
        granteeUserId: editor,
        role: 'editor',
        keyEpoch: my.inbox.keyEpoch,
        shareEnvelope: randomBytes(4565),
    });
    expect(shared.status).toBe('ok');
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDatabase);

const row = async (id: string) =>
    (await db.select().from(driveNodes).where(eq(driveNodes.id, id)))[0]!;

/* A new file of somebody's, each record signed as `forms` says. */
async function stored(forms: signed.Forms = {}, userId = my.owner.userId): Promise<Made> {
    const { workspaceId } = my.owner;
    const id = randomUUID();
    const { object, multipartId, expiresAt } = sentFileInput(await my.link());
    const begun = await signed.beginUpload(
        {
            workspaceId,
            userId,
            node: {
                existing: false,
                id,
                parentId: my.inbox.id,
                envelopes: envelopes(await my.epoch(), my.inbox.keyEpoch),
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            object,
            multipartId,
            expiresAt,
        },
        forms,
    );
    if (begun.status !== 'ok') throw new Error(begun.status);
    expect((await drive.startCompleting(workspaceId, begun.uploadId)).status).toBe('ok');
    const done = await drive.finishCompleting(workspaceId, begun.uploadId, object.ciphertextSize);
    expect(done.status).toBe('published');
    return row(id);
}
const copy = async (of: Made, forms: signed.Forms, userId = my.owner.userId) =>
    signed.copyFile(
        {
            workspaceId: my.owner.workspaceId,
            userId,
            sourceNodeId: of.id,
            sourceVersionId: of.currentVersionId!,
            node: {
                id: randomUUID(),
                parentId: my.inbox.id,
                envelopes: envelopes(await my.epoch(), my.inbox.keyEpoch),
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        },
        forms,
    );
async function rename(
    { id }: { id: string },
    name: signed.Forms['name'],
    userId = my.owner.userId,
    seen?: number,
) {
    const { keyEpoch, metadataVersion } = await row(id);
    const { status } = await signed.renameNode(
        {
            workspaceId: my.owner.workspaceId,
            nodeId: id,
            userId,
            metadataVersion: seen ?? metadataVersion,
            keyEpoch: keyEpoch!,
            metadataEnvelope: randomBytes(100),
        },
        { name },
    );
    return status;
}

test('a copy says so of each record by itself, whoever locked the one it is from', async () => {
    for (const from of NOBODYS)
        for (const by of [my.owner.userId, editor]) {
            const file = await stored(from, by);
            for (const of of ['name', 'version'] as const)
                expect(await copy(file, { ...from, [of]: 'ordinary' })).toEqual(refused);
            for (const as of NOBODYS) expect((await copy(file, as)).status).toBe('ok');
        }
    // A new version of one's own under a name that is nobody's, and the other way round.
    const mixed = await stored({ name: 'saved' });
    expect((await copy(mixed, { name: 'saved', version: 'ordinary' })).status).toBe('ok');
    expect(await copy(mixed, {})).toEqual(refused);
});

test('what somebody did write may be signed as checked, theirs too', async () => {
    const file = await stored({}, editor);
    expect((await copy(file, {})).status).toBe('ok');
    expect(await rename(file, 'ordinary')).toBe('ok');
});

test('nothing is held against a record that says nothing: unsigned, or under a key since replaced', async () => {
    const [unsigned, replaced] = [await stored(SAVED), await stored(SAVED, editor)];
    await db
        .update(driveNodes)
        .set({ metadataSignature: null, metadataSignerId: null })
        .where(eq(driveNodes.id, unsigned.id));
    await db
        .update(fileVersions)
        .set({ signature: null, signerId: null })
        .where(eq(fileVersions.nodeId, unsigned.id));
    await db
        .update(accountIdentities)
        .set({ signingPublicKey: randomBytes(32) })
        .where(eq(accountIdentities.userId, editor));
    for (const file of [unsigned, replaced]) expect((await copy(file, {})).status).toBe('ok');
});

describe('a new name', () => {
    test('for a file or a folder', async () => {
        const folder: Folder = await my.folder(my.inbox);
        for (const item of [folder, await stored()]) {
            expect(await rename(item, 'saved')).toBe('ok');
            await db.delete(driveKeptNames);
            expect(await rename(item, 'ordinary')).toBe('bad-signature');
            expect(await rename(item, 'resealed')).toBe('ok');
        }
    });

    test('over one that has changed since is stale, not refused for its signature', async () => {
        const file = await stored();
        expect(await rename(file, 'saved', editor)).toBe('ok');
        await db.delete(driveKeptNames);
        expect(await rename(file, 'ordinary', my.owner.userId, 1)).toBe('stale');
    });

    test('may be an earlier one of the owner’s put back, where the one in its place is nobody’s', async () => {
        const [mine, saved] = [await stored(), await stored(SAVED)];
        for (const file of [mine, saved]) expect(await rename(file, 'resealed', editor)).toBe('ok');
        expect((await db.select().from(driveKeptNames)).length).toBe(2);
        expect(await rename(mine, 'ordinary')).toBe('ok');
        expect(await rename(saved, 'ordinary')).toBe('bad-signature');
    });
});

describe('a key change', () => {
    async function rekeyed(of: Made, forms: signed.Forms, metadataFromKept?: number) {
        const { workspaceId, userId } = my.owner;
        const active = await rotations.startRotation({
            workspaceId,
            nodeId: of.id,
            startedBy: userId,
        });
        if (active.status !== 'ok') throw new Error(active.status);
        const { targetEpoch } = active.rotation;
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const [result] = await signed.rotateNodes(
            {
                workspaceId,
                rootId: of.id,
                userId,
                targetEpoch,
                nodes: [
                    {
                        id: of.id,
                        changeSeq: (await row(of.id)).changeSeq!,
                        parentKeyEpoch: my.inbox.keyEpoch,
                        keyEnvelope: randomBytes(72),
                        rotated: {
                            metadataEnvelope: randomBytes(100),
                            ...(metadataFromKept && { metadataFromKept }),
                            versions: [
                                { id: of.currentVersionId!, contentKeyEnvelope: randomBytes(84) },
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
        expect(result!.status).toBe('ok');
        expect(
            await rotations.finishRotation({ workspaceId, rootId: of.id, targetEpoch }),
        ).toBeTruthy();
        const lines = warn.mock.calls.map(([line]) => line);
        warn.mockRestore();
        return lines;
    }
    const counted = (records: number) => [
        {
            message: 'A key change signed what is nobody’s as written by its account',
            keyChange: { records },
        },
    ];

    test('goes on over such a claim and counts it, naming nobody and nothing', async () => {
        expect(await rekeyed(await stored(SAVED), {})).toEqual(counted(2));
        expect(
            await rekeyed(await stored(RESEALED, editor), { ...SAVED, version: 'ordinary' }),
        ).toEqual(counted(1));
    });

    test('says nothing of what is signed as every app signs it', async () => {
        for (const forms of [{}, ...NOBODYS])
            expect(await rekeyed(await stored(forms), forms)).toEqual([]);
        expect(await rekeyed(await stored({}, editor), {})).toEqual([]);
    });

    test('goes by the name that is put back, not by the one in its place', async () => {
        const [mine, saved] = [await stored(), await stored({ name: 'saved' })];
        for (const file of [mine, saved]) expect(await rename(file, 'resealed', editor)).toBe('ok');
        expect(await rekeyed(mine, {}, 1)).toEqual([]);
        expect(await rekeyed(saved, {}, 1)).toEqual(counted(1));
    });
});
