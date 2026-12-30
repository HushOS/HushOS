import { randomBytes, randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { registered, signedIn } from '../test/accounts';
import {
    behindRow,
    closeDatabase,
    createTestFamily,
    createTestIdentity,
    holdOwnWorkspace,
    insertLegacyShare,
    lockObserver,
    resetDatabase,
    setTestMember,
} from '../test/helpers';
import { account, driveOf, holdKey, type Account, type Item } from '../test/kept-device';
import { sending, type Sending } from '../test/uploads-v4';
import { onSigningVersion3, penV1 } from '../test/writing';
import { deleteAccount } from './auth';
import { db } from './client';
import * as drive from './drive';
import { NeedsIdentityV3Error, UpgradedIdentityError } from './record-signatures';
import {
    accountIdentities,
    driveNodes,
    driveObjectHashes,
    driveObjects,
    driveSignatureHalves,
    driveUploadHashes,
    driveUploads,
    fileVersions,
    groupHolds,
    workspaceStorage,
} from './schema';
import { addParts, uploadNow, type SentParts } from './upload-parts';

/*
 * Uploads in content suite 4 against a real database: each part's hash is written down once, the version is signed with
 * the last of them, and what is published is the list and root that were signed. The store is not involved.
 */
const HOURS = { hours: 24, most: 7 * 24 };
let maya: Account;
let sam: Account;
let groupId: string;
let family: string;
let top: Item;
let folder: Item;

/* A family's folder: Maya manages it, Sam uploads. */
beforeEach(async () => {
    await resetDatabase();
    [maya, sam] = [await account(), await account()];
    const made = await createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: sam.userId }],
    });
    groupId = made.groupId;
    family = made.areaIds[0]!;
    for (const { userId } of [maya, sam]) await holdKey(family, userId);
    const its = driveOf(family, maya.userId);
    top = await its.root();
    folder = await its.folder(top);
    for (const { userId } of [maya, sam]) await onSigningVersion3(userId);
});
afterAll(closeDatabase);

const send = (chunks = 1, to: { into: Item } | { onto: Item } = { into: folder }) =>
    sending(family, sam.userId, to, { chunks });
async function begun(file: Sending, parts: number[] = []) {
    const result = await file.begin(parts);
    if (result.status !== 'ok') throw new Error(result.status);
    return result.uploadId;
}
const add = (id: string, sent: SentParts, by = sam.userId) =>
    addParts({ workspaceId: family, id }, by, sent, HOURS);
const only = (parts: SentParts['parts']): SentParts => ({ parts, signature: null });
/* The hashes that are written down for an upload, by their parts. */
async function written(id: string) {
    const rows = await db
        .select()
        .from(driveUploadHashes)
        .where(eq(driveUploadHashes.uploadId, id))
        .orderBy(asc(driveUploadHashes.part));
    return rows.map((row) => row.part);
}
const uploadOf = async (id: string) =>
    (await db.select().from(driveUploads).where(eq(driveUploads.id, id)))[0]!;
const versionOf = async (id: string) =>
    (await db.select().from(fileVersions).where(eq(fileVersions.id, id)))[0]!;
async function space() {
    const [row] = await db
        .select()
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, family));
    return { used: row!.usedBytes, reserved: row!.reservedBytes };
}
async function complete(id: string, size: bigint) {
    const started = await drive.startCompleting(family, id, sam.userId);
    if (started.status !== 'ok') return started;
    return drive.finishCompleting(family, id, size, sam.userId);
}
/* The bytes of a published file as readers are told of them. */
async function published(file: Sending) {
    const [object] = await db.select().from(driveObjects).where(eq(driveObjects.id, file.objectId));
    const [list] = await db
        .select()
        .from(driveObjectHashes)
        .where(eq(driveObjectHashes.objectId, file.objectId));
    return { status: object?.status, root: object?.contentRoot, hashes: list?.hashes };
}
/* A small file that is there, for a new version of it. */
async function landed(): Promise<Item> {
    const file = await send();
    const result = await file.begin([1], { with: 'signature' });
    if (result.status !== 'ok') throw new Error(result.status);
    await complete(result.uploadId, file.size);
    const [node] = await db.select().from(driveNodes).where(eq(driveNodes.id, file.nodeId));
    return { id: file.nodeId, key: randomBytes(32), epoch: node!.keyEpoch };
}
const whole = (file: Sending) => ({
    status: 'ready',
    root: file.root,
    hashes: Buffer.concat(file.hashes),
});

describe('from begin to the file', () => {
    test('a small file brings its hash and signature with the begin, and lands with both', async () => {
        const file = await send();
        const result = await file.begin([1], { with: 'signature' });
        if (result.status !== 'ok') throw new Error(result.status);
        expect(await space()).toEqual({ used: 0n, reserved: file.size });
        expect(await complete(result.uploadId, file.size)).toMatchObject({ status: 'published' });
        expect(await published(file)).toEqual(whole(file));
        expect(await versionOf(file.versionId)).toMatchObject({
            status: 'ready',
            signerId: sam.userId,
            writtenBy: sam.userId,
        });
        expect(await written(result.uploadId)).toEqual([]);
        expect(await space()).toEqual({ used: file.size, reserved: 0n });
    });

    test('a large one gives its hashes in any order, over several requests, and signs with the last', async () => {
        const file = await send(5);
        const id = await begun(file, [4, 2]);
        expect(await versionOf(file.versionId)).toMatchObject({ signature: null, signerId: null });
        expect(await add(id, only(file.parts([5])))).toMatchObject({ status: 'ok', signed: false });
        expect(await add(id, await file.signed([3, 1]))).toMatchObject({
            status: 'ok',
            signed: true,
        });
        expect(await complete(id, file.size)).toMatchObject({ status: 'published' });
        expect(await published(file)).toEqual(whole(file));
    });

    test('a new version of a file lands the same way', async () => {
        const file = await send(2, { onto: await landed() });
        const id = await begun(file, [1]);
        await add(id, await file.signed([2]));
        expect(await complete(id, file.size)).toMatchObject({ status: 'published' });
        expect(await published(file)).toEqual(whole(file));
    });
});

describe('a hash once written down', () => {
    test('is taken again as it is, and never changed: nothing of the request that tries is kept', async () => {
        const file = await send(4);
        const id = await begun(file, [1, 2]);
        expect(await add(id, only(file.parts([2, 1])))).toMatchObject({ status: 'ok' });
        const other = [
            { partNumber: 3, hash: file.hashes[2]! },
            { partNumber: 2, hash: randomBytes(32) },
        ];
        expect(await add(id, only(other))).toEqual({ status: 'hash-changed', parts: [2] });
        expect(await written(id)).toEqual([1, 2]);
        // Twice in one request, two contents.
        const both = [3, 3].map((partNumber) => ({ partNumber, hash: randomBytes(32) }));
        expect(await add(id, only(both))).toEqual({ status: 'hash-changed', parts: [3] });
        await add(id, only(file.parts([3])));
        await add(id, await file.signed([4]));
        await complete(id, file.size);
        expect(await published(file)).toEqual(whole(file));
    });

    test('nor is its MD5, where that is all the store checks a part by', async () => {
        const file = await send(3);
        const id = await begun(file);
        await db.update(driveUploads).set({ partCheck: 'md5' }).where(eq(driveUploads.id, id));
        const [first, second] = [randomBytes(16), randomBytes(16)];
        const of = (partNumber: number, md5?: Buffer) => ({
            ...file.parts([partNumber])[0]!,
            md5,
        });
        expect(await add(id, only([of(1, first)]))).toMatchObject({ status: 'ok' });
        expect(await add(id, only([of(1, first)]))).toMatchObject({ status: 'ok' });
        // The same hash, and other bytes to send for it: also twice in one request.
        const changed = { status: 'hash-changed', parts: [1] };
        expect(await add(id, only([of(2, first), of(1, second)]))).toEqual(changed);
        expect(await add(id, only([of(2, first), of(2, second)]))).toEqual({
            ...changed,
            parts: [2],
        });
        expect(await add(id, only([of(2)]))).toEqual({ status: 'needs-md5' });
        expect(await written(id)).toEqual([1]);
    });

    test('of two at the same moment one stands, and the other is told', async () => {
        const file = await send(2);
        const id = await begun(file);
        const tried = await Promise.all(
            [randomBytes(32), randomBytes(32)].map((hash) =>
                add(id, only([{ partNumber: 1, hash }])),
            ),
        );
        expect(tried.map(({ status }) => status).sort()).toEqual(['hash-changed', 'ok']);
    });

    test('is of a part the file has', async () => {
        const file = await send(2);
        const id = await begun(file);
        const past = [{ partNumber: 3, hash: randomBytes(32) }];
        expect(await add(id, only(past))).toEqual({ status: 'no-such-part' });
        expect(await written(id)).toEqual([]);
    });
});

describe('the signature', () => {
    test('is due with the last hash, which isn’t written down without it, and before the file can land', async () => {
        const file = await send(2);
        const id = await begun(file, [1]);
        expect(await add(id, only(file.parts([2])))).toEqual({ status: 'signature-due' });
        expect(await written(id)).toEqual([1]);
        expect(await complete(id, file.size)).toEqual({ status: 'signature-due' });
        expect((await uploadOf(id)).status).toBe('open');
        await add(id, await file.signed([2]));
        expect(await complete(id, file.size)).toMatchObject({ status: 'published' });
    });

    test('is due also where two requests bring the last two hashes at once', async () => {
        const file = await send(3);
        const id = await begun(file, [1]);
        const tried = await Promise.all([2, 3].map((part) => add(id, only(file.parts([part])))));
        expect(tried.map(({ status }) => status).sort()).toEqual(['ok', 'signature-due']);
    });

    test('too early, it is refused with what is missing, and what came with it isn’t kept', async () => {
        const file = await send(5);
        const id = await begun(file, [1]);
        expect(await add(id, await file.signed([3]))).toEqual({
            status: 'parts-due',
            parts: [2, 4, 5],
            count: 3,
        });
        expect(await written(id)).toEqual([1]);
        const early = await send(2);
        expect(await early.begin([1], { with: 'signature' })).toMatchObject({
            status: 'parts-due',
            parts: [2],
        });
        expect(await space()).toEqual({ used: 0n, reserved: file.size });
    });

    test('over another root, it is refused with the server’s, and the right one is taken after it', async () => {
        const file = await send(2);
        const id = await begun(file, [1]);
        const halves = await db.$count(driveSignatureHalves);
        expect(await add(id, await file.signed([2], { root: randomBytes(32) }))).toEqual({
            status: 'bad-signature',
            root: file.root.toString('base64url'),
        });
        expect(await written(id)).toEqual([1]);
        expect(await db.$count(driveSignatureHalves)).toBe(halves);
        expect((await versionOf(file.versionId)).signature).toBeNull();
        expect(await add(id, await file.signed([2]))).toMatchObject({ signed: true });
        expect(await complete(id, file.size)).toMatchObject({ status: 'published' });
    });

    test('at begin, one that doesn’t hold begins nothing', async () => {
        const file = await send();
        const told = { with: 'signature', root: randomBytes(32) } as const;
        expect(await file.begin([1], told)).toMatchObject({ status: 'bad-signature' });
        expect(await db.$count(driveUploads)).toBe(0);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('is by the keys the account has when it comes', async () => {
        const file = await send(2);
        const id = await begun(file, [1]);
        await onSigningVersion3(sam.userId, 3);
        expect(await add(id, await file.signed([2]))).toMatchObject({ status: 'bad-signature' });
        expect(await add(id, await file.signed([2], { keyVersion: 3 }))).toMatchObject({
            signed: true,
        });
        // Signed, it stands: other keys later don't undo it.
        await onSigningVersion3(sam.userId, 4);
        expect(await complete(id, file.size)).toMatchObject({ status: 'published' });
    });

    test('in version 1 it says nothing of the bytes, and is refused', async () => {
        const file = await send(1);
        const id = await begun(file);
        const signature = await penV1(sam.userId).version(
            {
                workspaceId: family,
                nodeId: file.nodeId,
                versionId: file.versionId,
                objectId: file.objectId,
                contentSuite: 4,
            },
            file.contentKeyEnvelope,
        );
        await expect(add(id, { parts: file.parts([1]), signature })).rejects.toBeInstanceOf(
            UpgradedIdentityError,
        );
        expect(await written(id)).toEqual([]);
    });
});

test('an account on version 2 keys begins none, and holds no space for it', async () => {
    const late = await account();
    await holdOwnWorkspace(late);
    const own = driveOf(late.workspaceId, late.userId);
    const file = await sending(late.workspaceId, late.userId, { into: await own.root() });
    // Its name in version 1, as such an account signs it.
    await expect(file.begin([1])).rejects.toBeInstanceOf(NeedsIdentityV3Error);
    expect(await db.$count(driveUploads)).toBe(0);
});

describe('who may add to an upload', () => {
    const held = () =>
        db.insert(groupHolds).values({
            groupId,
            userId: sam.userId,
            heldBy: maya.userId,
            expiresAt: new Date(Date.now() + 3600_000),
        });
    test.each([
        ['another who may write there', async () => {}, () => maya.userId, 'not-found'],
        [
            'its uploader once removed',
            () => setTestMember({ groupId, userId: sam.userId, state: 'left' }),
            () => sam.userId,
            'not-found',
        ],
        ['its uploader while paused', held, () => sam.userId, 'held'],
    ])('%s: no', async (_who, change, by, status) => {
        const file = await send(2);
        const id = await begun(file, [1]);
        await change();
        expect(await add(id, await file.signed([2]), by())).toEqual({ status });
        expect(await add(id, only(file.parts([1])), by())).toEqual({ status });
        expect(await written(id)).toEqual([1]);
        expect((await versionOf(file.versionId)).signature).toBeNull();
    });

    test('whoever began it cancels it unsigned: its hashes and its space go', async () => {
        const file = await send(3);
        const id = await begun(file, [1, 2]);
        expect(await drive.abortUpload(family, id, { by: sam.userId })).toMatchObject({
            status: 'ok',
        });
        expect(await db.$count(driveUploadHashes)).toBe(0);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });
});

describe('an upload’s end', () => {
    test('one that ended while more hashes waited for it takes none of them', async () => {
        const file = await send(3);
        const id = await begun(file, [1]);
        const row = { text: 'select 1 from drive_uploads where id = $1 for update', values: [id] };
        const waited = await behindRow(
            row,
            () => add(id, only(file.parts([2]))),
            (held) => held.query("update drive_uploads set status = 'aborted' where id = $1", [id]),
        );
        expect(waited).toEqual({ status: 'ended', uploadStatus: 'aborted' });
        expect(await written(id)).toEqual([1]);
    });

    test('past its time it takes no more; before that, each request gives it more, up to the most', async () => {
        const file = await send(4);
        const id = await begun(file, [1]);
        const at = (expiresAt: Date, createdAt = new Date()) =>
            db.update(driveUploads).set({ expiresAt, createdAt }).where(eq(driveUploads.id, id));
        await at(new Date(Date.now() + 60_000));
        const more = await add(id, only(file.parts([2])));
        if (more.status !== 'ok') throw new Error(more.status);
        expect(more.expiresAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
        const begunAt = new Date(Date.now() - 6.5 * 24 * 3600_000);
        await at(new Date(Date.now() + 60_000), begunAt);
        const last = await add(id, only(file.parts([3])));
        expect(last).toMatchObject({
            expiresAt: new Date(begunAt.getTime() + HOURS.most * 3600_000),
        });
        await at(new Date(Date.now() - 1000));
        expect(await add(id, await file.signed([4]))).toEqual({ status: 'expired' });
    });

    test.each([
        [
            'more hashes',
            (id: string, file: Sending): Promise<object> => add(id, only(file.parts([2]))),
        ],
        [
            'the begin sent again',
            (_id: string, file: Sending): Promise<object> => file.begin([1, 2]),
        ],
    ])('past its time while %s waited for its row: nothing more is taken', async (_what, ask) => {
        const file = await send(3);
        const id = await begun(file, [1]);
        const over = Date.now() + 2000;
        await db
            .update(driveUploads)
            .set({ expiresAt: new Date(over) })
            .where(eq(driveUploads.id, id));
        const row = { text: 'select 1 from drive_uploads where id = $1 for update', values: [id] };
        // Whoever held it changed nothing.
        const waited = await behindRow(
            row,
            () => ask(id, file),
            () => new Promise((done) => setTimeout(done, over + 50 - Date.now())),
        );
        expect(waited).toEqual({ status: 'expired' });
        expect(await written(id)).toEqual([1]);
    });

    test('each attempt to finish it has a time of its own, also by a clock that stands still', async () => {
        const file = await send(1);
        const id = await begun(file);
        await add(id, await file.signed([1]));
        const attempt = async () => {
            const started = await drive.startCompleting(family, id, sam.userId);
            if (started.status !== 'ok') throw new Error(started.status);
            return started.upload.completingAt!;
        };
        await attempt();
        const ahead = new Date(Date.now() + 60_000);
        await db.update(driveUploads).set({ completingAt: ahead }).where(eq(driveUploads.id, id));
        const latest = await attempt();
        expect(latest.getTime()).toBeGreaterThan(ahead.getTime());
        // The one before it found nothing whole, and lets go of nothing.
        const settle = (one: Date) => drive.finishCompleting(family, id, null, sam.userId, one);
        expect(await settle(ahead)).toMatchObject({ status: 'not-completing' });
        expect(await settle(latest)).toMatchObject({ status: 'size-mismatch' });
    });

    test('signed, the time running out ends nothing: it is finished after it as before', async () => {
        const [file, unsigned] = [await send(2), await send(2)];
        const [id, other] = [await begun(file, [1]), await begun(unsigned, [1])];
        await add(id, await file.signed([2]));
        await db.update(driveUploads).set({ expiresAt: new Date(Date.now() - 1000) });
        expect(await complete(other, unsigned.size)).toEqual({ status: 'expired' });
        expect(await complete(id, file.size)).toMatchObject({ status: 'published' });
    });

    test('its end asks for no more room: what the begin reserved is what it takes', async () => {
        const file = await send(2);
        await db
            .update(workspaceStorage)
            .set({ baseQuotaBytes: file.size })
            .where(eq(workspaceStorage.workspaceId, family));
        const id = await begun(file, [1]);
        await add(id, await file.signed([2]));
        expect(await complete(id, file.size)).toMatchObject({ status: 'published' });
        expect(await space()).toEqual({ used: file.size, reserved: 0n });
    });

    // The upload's row stays, unlike a new file's: its hashes have to be let go of by themselves.
    test('of a new version, cancelled or with its file deleted: no hash stays behind', async () => {
        const onto = await landed();
        const first = await begun(await send(3, { onto }), [1, 2]);
        await drive.abortUpload(family, first, { by: sam.userId });
        expect((await uploadOf(first)).status).toBe('aborted');
        expect(await written(first)).toEqual([]);

        const second = await begun(await send(3, { onto }), [1, 2]);
        const nodeId = onto.id;
        await drive.trashNode({ workspaceId: family, nodeId, writer: maya.userId });
        await drive.purgeNode({ workspaceId: family, nodeId, writer: maya.userId });
        expect((await uploadOf(second)).status).toBe('aborted');
        expect(await written(second)).toEqual([]);
    });

    test('an unsigned one doesn’t become a file, whatever finishes it', async () => {
        const file = await send(2);
        const id = await begun(file, [1]);
        await db
            .update(driveUploads)
            .set({ status: 'completing', completingAt: new Date() })
            .where(eq(driveUploads.id, id));
        expect(await drive.finishCompleting(family, id, file.size)).toMatchObject({
            status: 'signature-due',
        });
        expect(await db.$count(driveNodes, eq(driveNodes.id, file.nodeId))).toBe(0);
        expect(await db.$count(driveUploadHashes)).toBe(0);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('its uploader’s account deleted as the last hash comes: neither waits for the other for good', async () => {
        const file = await send(2);
        const id = await begun(file, [1]);
        const sent = await file.signed([2]);
        const waited = await behindRow(
            { text: 'select 1 from users where id = $1 for update', values: [sam.userId] },
            () => add(id, sent),
            async (held) => {
                // What deleting an account does to its uploads, and then to itself.
                await held.query('update drive_uploads set begun_by = null where id = $1', [id]);
                await held.query('delete from users where id = $1', [sam.userId]);
            },
        );
        expect(waited).toEqual({ status: 'not-found' });
        expect(await written(id)).toEqual([1]);
    });
});

describe('its uploader deletes their account at the same moment: each waits for the other in one order', () => {
    /* Someone whose account can go: a credential and a live session. */
    async function leaving() {
        const { user, workspaceId } = await registered();
        await db.delete(accountIdentities).where(eq(accountIdentities.userId, user.id));
        await createTestIdentity(user.id);
        const into = await driveOf(workspaceId, user.id).root();
        await onSigningVersion3(user.id);
        const sessionTokenHash = await signedIn(user.id);
        return {
            userId: user.id,
            workspaceId,
            into,
            remove: () =>
                deleteAccount({ userId: user.id, credentialVersion: 1, sessionTokenHash }),
        };
    }
    /* Both queued behind one row, the first of them first. */
    async function queued<T>(
        table: 'workspaces' | 'file_versions',
        id: string,
        first: () => Promise<T>,
        second: () => Promise<unknown>,
    ) {
        const held = lockObserver();
        const waiting = async () => {
            await held.query('select pg_stat_clear_snapshot()');
            const [row] = await held.query(`select count(*)::int as n from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`);
            return row.n;
        };
        try {
            await held.query('begin');
            await held.query(`select 1 from ${table} where id = $1 for update`, [id]);
            const one = first();
            await expect.poll(waiting).toBe(1);
            const two = second();
            await expect.poll(waiting).toBe(2);
            await held.query('commit');
            return await Promise.all([one, two]);
        } finally {
            await held.end();
        }
    }

    test('signing in their own drive', async () => {
        const lee = await leaving();
        const { userId, workspaceId, into } = lee;
        const file = await sending(workspaceId, userId, { into }, { chunks: 2 });
        const id = await begun(file, [1]);
        const last = await file.signed([2]);
        const sign = () => addParts({ workspaceId, id }, userId, last, HOURS);
        expect(await queued('workspaces', workspaceId, sign, lee.remove)).toEqual([
            expect.objectContaining({ status: 'ok', signed: true }),
            true,
        ]);
    });

    test('begun again with all of its hashes, in somebody else’s drive', async () => {
        const lee = await leaving();
        const owner = await account();
        const { workspaceId } = owner;
        await holdOwnWorkspace(owner);
        const into = await driveOf(workspaceId, owner.userId).root();
        await insertLegacyShare({
            workspaceId,
            nodeId: into.id,
            granterUserId: owner.userId,
            granteeUserId: lee.userId,
            role: 'editor',
            keyEpoch: into.epoch,
            shareEnvelope: randomBytes(4565),
        });
        const file = await sending(workspaceId, lee.userId, { into }, { chunks: 2 });
        const id = await begun(file, [1]);
        const again = () => file.begin([1, 2], { with: 'signature' });
        expect(await queued('file_versions', file.versionId, again, lee.remove)).toEqual([
            { status: 'ok', uploadId: id, again: true },
            true,
        ]);
    });
});

test('hashes don’t wait for whoever else writes in the drive; the signature does', async () => {
    const file = await send(3);
    const id = await begun(file, [1]);
    const other = lockObserver();
    try {
        await other.query('begin');
        await other.query('select 1 from workspaces where id = $1 for no key update', [family]);
        expect(await add(id, only(file.parts([2])))).toMatchObject({ status: 'ok' });
        const last = add(id, await file.signed([3]));
        await expect.poll(() => other.waitingOn('workspaces')).toBe(true);
        await other.query('commit');
        expect(await last).toMatchObject({ signed: true });
    } finally {
        await other.end();
    }
});

describe('begun again, its answer lost', () => {
    test('it is the same upload, also once it is signed, and with more hashes than at first', async () => {
        const file = await send(3);
        const id = await begun(file, [1]);
        expect(await file.begin([1, 2])).toEqual({ status: 'ok', uploadId: id, again: true });
        expect(await written(id)).toEqual([1, 2]);
        await add(id, await file.signed([3]));
        expect(await file.begin([1])).toEqual({ status: 'ok', uploadId: id, again: true });
        expect(await space()).toEqual({ used: 0n, reserved: file.size });
    });

    test('out of time it is said to be, and takes nothing more', async () => {
        const file = await send(2);
        const id = await begun(file, [1]);
        await db.update(driveUploads).set({ expiresAt: new Date() }).where(eq(driveUploads.id, id));
        expect(await file.begin([1, 2], { with: 'signature' })).toEqual({ status: 'expired' });
        expect(await written(id)).toEqual([1]);
    });

    test('with another hash for a part it is refused, and the upload stays as it was', async () => {
        const file = await send(2);
        const id = await begun(file, [1]);
        const hashes = [{ partNumber: 1, hash: randomBytes(32) }];
        expect(await file.begin([], { hashes })).toEqual({ status: 'hash-changed', parts: [1] });
        expect(await add(id, await file.signed([2]))).toMatchObject({ signed: true });
    });
});

describe('the folder got new keys while it was on its way', () => {
    async function conflicted() {
        const file = await send(2);
        const id = await begun(file, [1]);
        await add(id, await file.signed([2]));
        await db.update(driveUploads).set({ keyEpoch: 1 }).where(eq(driveUploads.id, id));
        expect(await complete(id, file.size)).toMatchObject({ status: 'conflicted' });
        const attach = async (contentRoot: Buffer<ArrayBuffer>) =>
            drive.attachUpload(
                family,
                id,
                (await file.attached(folder, contentRoot)).input,
                sam.userId,
            );
        return { file, id, attach };
    }

    test('it is signed again over the same bytes and lands, nothing of it sent again', async () => {
        const { file, id, attach } = await conflicted();
        expect(await attach(randomBytes(32))).toMatchObject({ status: 'bad-signature' });
        expect(await attach(file.root)).toMatchObject({ status: 'published' });
        expect(await published(file)).toEqual(whole(file));
        expect(await written(id)).toEqual([]);
    });

    test('let go of instead, its hashes go with it', async () => {
        const { id } = await conflicted();
        await drive.abortUpload(family, id, { by: sam.userId });
        expect(await db.$count(driveUploadHashes)).toBe(0);
    });
});

describe('how an upload stands', () => {
    const now = (id: string) => uploadNow({ workspaceId: family, id });
    const runs = async (id: string) =>
        (await now(id))!.going?.runs.map(({ from, hashes }) => [from, hashes.length / 32]);

    test('the hashes there are come in runs, each from its first part', async () => {
        const file = await send(7);
        const id = await begun(file);
        expect((await now(id))!.going).toEqual({ signed: false, runs: [] });
        for (const part of [6, 2, 1, 3])
            await add(id, { parts: file.parts([part]), signature: null });
        expect(await runs(id)).toEqual([
            [1, 3],
            [6, 1],
        ]);
        await add(id, await file.signed([4, 5, 7]));
        expect((await now(id))!.going).toEqual({
            signed: true,
            runs: [{ from: 1, hashes: Buffer.concat(file.hashes) }],
        });
    });

    test('once it is a file, or gone, there are none to go on with', async () => {
        const file = await send();
        const id = await begun(file);
        await add(id, await file.signed([1]));
        await complete(id, file.size);
        expect(await now(id)).toMatchObject({ row: { status: 'completed' }, going: null });
        expect(await now(randomUUID())).toBeNull();
    });
});

test('a file moved out of its uploader’s own drive: the original goes as the signed copy lands, not before', async () => {
    const own = await account();
    await holdOwnWorkspace(own);
    const its = driveOf(own.workspaceId, own.userId);
    const mine = await its.root();
    await setTestMember({ groupId, userId: own.userId, state: 'active' });
    await holdKey(family, own.userId);
    await onSigningVersion3(own.userId);
    const original = await sending(own.workspaceId, own.userId, { into: mine });
    const first = await original.begin([1], { with: 'signature' });
    if (first.status !== 'ok') throw new Error(first.status);
    const finish = async (workspaceId: string, id: string, size: bigint) => {
        await drive.startCompleting(workspaceId, id, own.userId);
        return drive.finishCompleting(workspaceId, id, size, own.userId);
    };
    expect((await finish(own.workspaceId, first.uploadId, original.size)).status).toBe('published');

    const { nodeId, versionId } = original;
    const moveOf = { workspaceId: own.workspaceId, nodeId, versionId };
    const copy = await sending(family, own.userId, { into: folder }, { chunks: 2, moveOf });
    const id = await begun(copy, [1]);
    const purgedAt = async () =>
        (await db.select().from(driveNodes).where(eq(driveNodes.id, nodeId)))[0]!.purgedAt;
    // Unsigned, it doesn't land, and what it moves stays.
    expect(await drive.startCompleting(family, id, own.userId)).toEqual({
        status: 'signature-due',
    });
    expect(await purgedAt()).toBeNull();
    expect(await add(id, await copy.signed([2]), own.userId)).toMatchObject({ signed: true });
    expect(await purgedAt()).toBeNull();
    expect((await finish(family, id, copy.size)).status).toBe('published');
    expect(await published(copy)).toEqual(whole(copy));
    expect(await purgedAt()).not.toBeNull();
});
