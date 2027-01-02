import { randomBytes, randomUUID } from 'node:crypto';
import { CREATED_METADATA_VERSION, madeWith, nothingMade, type Made } from '@hushos/crypto/made';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
    addLinkInput,
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    reading,
    resetDatabase,
    sentFileInput,
    statements,
} from '../test/helpers';
import * as signed from '../test/signed';
import { createAddLink, stopAddLink } from './add-links';
import { db } from './client';
import * as drive from './drive';
import {
    driveNodes,
    driveObjectDeletions,
    groupHolds,
    workspaceKeys,
    workspaceStorage,
} from './schema';
import { beginSentFile, finishReceiving, startReceiving } from './sent-files';

/*
 * Delete forever for a selection (purgeNodes): each node goes as purgeNode
 * would send it, through the same purgeOne (versions, the outbox, the
 * tombstone), or is refused on its own; nothing about one keeps another back.
 */

type Account = Awaited<ReturnType<typeof createTestAccount>>;
type Folder = { id: string; keyEpoch: number };
type Where = { workspaceId: string; userId: string };

const MiB = 1024n * 1024n;
let owner: Account;
let root: Folder;

async function hold(workspaceId: string, userId: string) {
    await db.insert(workspaceKeys).values({
        workspaceId,
        userId,
        keyVersion: 1,
        workspaceKeyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
}
async function makeRoot(where: Where): Promise<Folder> {
    const keyEpoch = (await drive.allocateKeyEpochs(where.workspaceId, 1))!.from;
    const created = await signed.createRoot({
        ...where,
        id: randomUUID(),
        envelopes: {
            keyEpoch,
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(100),
        },
    });
    if (created.status !== 'created') throw new Error(created.status);
    return { id: created.root.id, keyEpoch: created.root.keyEpoch };
}
async function folders(parent: Folder, count: number, where: Where = owner): Promise<Folder[]> {
    const range = (await drive.allocateKeyEpochs(where.workspaceId, count))!;
    const made = Array.from({ length: count }, (_, i) => ({
        id: randomUUID(),
        parentId: parent.id,
        envelopes: {
            keyEpoch: range.from + i,
            parentKeyEpoch: parent.keyEpoch,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(100),
        },
    }));
    for (let start = 0; start < made.length; start += 100) {
        const created = await signed.createFolders({
            ...where,
            folders: made.slice(start, start + 100),
        });
        if (created.status !== 'created') throw new Error(created.status);
    }
    return made.map((folder) => ({ id: folder.id, keyEpoch: folder.envelopes.keyEpoch }));
}
/*
 * A published file of one 1 MiB chunk under `parent`: its node id, version, object and stored size.
 * `onto`: a new version of that file instead; `open`: begun and not finished.
 */
async function file(
    parent: Folder,
    where: Where = owner,
    {
        onto,
        open,
    }: { onto?: { id: string; keyEpoch: number; versionId: string }; open?: true } = {},
) {
    const ciphertext = MiB + 16n;
    const objectId = randomUUID();
    const begun = await signed.beginUpload({
        ...where,
        node: onto
            ? {
                  existing: true,
                  id: onto.id,
                  keyEpoch: onto.keyEpoch,
                  expectedVersionId: onto.versionId,
              }
            : {
                  existing: false,
                  id: randomUUID(),
                  parentId: parent.id,
                  envelopes: {
                      keyEpoch: (await drive.allocateKeyEpochs(where.workspaceId, 1))!.from,
                      parentKeyEpoch: parent.keyEpoch,
                      keyEnvelope: randomBytes(72),
                      metadataEnvelope: randomBytes(100),
                  },
              },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(72) },
        object: {
            id: objectId,
            objectKey: `ws/${where.workspaceId}/${objectId}`,
            contentSuite: 2,
            chunkSize: Number(8n * MiB),
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: ciphertext,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    if (open) return null as never;
    await drive.startCompleting(where.workspaceId, begun.uploadId);
    const done = await drive.finishCompleting(where.workspaceId, begun.uploadId, ciphertext);
    if (done.status !== 'published') throw new Error(done.status);
    return {
        id: done.node.id,
        keyEpoch: done.node.keyEpoch,
        versionId: done.node.currentVersionId!,
        objectId,
        ciphertext,
    };
}
const trashOne = (nodeId: string, where: Where = owner) =>
    drive.trashNode({ workspaceId: where.workspaceId, nodeId, writer: where.userId });
async function trashEach(ids: string[], where: Where = owner) {
    for (const id of ids) {
        const result = await trashOne(id, where);
        if (result.status !== 'ok') throw new Error(result.status);
    }
}
const purgeAll = (nodeIds: string[], writer = owner.userId, workspaceId = owner.workspaceId) =>
    drive.purgeNodes({ workspaceId, nodeIds, writer });
const summary = (outcomes: drive.PurgeOutcome[]) =>
    Object.fromEntries(
        outcomes.map((outcome) => [
            outcome.id,
            outcome.status === 'refused'
                ? `refused ${outcome.reason}`
                : outcome.status === 'covered'
                  ? `covered by ${outcome.by}`
                  : outcome.status,
        ]),
    );
async function rows(ids: string[]) {
    const found = await db
        .select({
            id: driveNodes.id,
            purgedAt: driveNodes.purgedAt,
            trashedAt: driveNodes.trashedAt,
            keyEnvelope: driveNodes.keyEnvelope,
            changeSeq: driveNodes.changeSeq,
            purgedAncestorIds: driveNodes.purgedAncestorIds,
        })
        .from(driveNodes)
        .where(inArray(driveNodes.id, ids));
    return new Map(found.map((row) => [row.id, row]));
}
async function inOutbox(objectIds: string[]) {
    const found = await db
        .select({ objectId: driveObjectDeletions.objectId })
        .from(driveObjectDeletions)
        .where(inArray(driveObjectDeletions.objectId, objectIds));
    return new Set(found.map((row) => row.objectId));
}
async function used(workspaceId = owner.workspaceId) {
    const [row] = await db
        .select({ used: workspaceStorage.usedBytes })
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, workspaceId));
    return row!.used;
}
async function workspaceSeq(workspaceId = owner.workspaceId) {
    const result = await db.execute<{ change_seq: string }>(
        sql`select change_seq from workspaces where id = ${workspaceId}::uuid`,
    );
    return Number(result.rows[0]!.change_seq);
}
async function purgedCount(workspaceId = owner.workspaceId) {
    const found = await db
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(and(eq(driveNodes.workspaceId, workspaceId), isNotNull(driveNodes.purgedAt)));
    return found.length;
}
/* Another transaction holding the workspace's row, as a long write would, until released. */
async function holdingLock(workspaceId = owner.workspaceId) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const done = db.transaction(async (tx) => {
        await tx.execute(sql`select id from workspaces where id = ${workspaceId}::uuid for update`);
        locked();
        await released;
    });
    await holding;
    return async () => {
        release();
        await done;
    };
}
const within = <T>(pending: Promise<T>, ms: number) =>
    Promise.race([
        pending.then((value) => ({ settled: true as const, value })),
        new Promise<{ settled: false }>((resolve) =>
            setTimeout(() => resolve({ settled: false }), ms),
        ),
    ]);

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount({ quotaBytes: 1024n * MiB });
    await createTestIdentity(owner.userId);
    await hold(owner.workspaceId, owner.userId);
    root = await makeRoot(owner);
});
afterAll(closeDatabase);

describe('deleting a selection forever', () => {
    test('a refused item keeps none of the rest back; what went reaches the outbox and frees its bytes', async () => {
        const [a, live, d] = [await file(root), await file(root), await file(root)];
        await trashEach([a.id, d.id]);
        const before = await used();
        const missing = randomUUID();
        const outcomes = await purgeAll([a.id, live.id, missing, root.id, d.id]);
        expect(outcomes.map((outcome) => outcome.id)).toEqual([
            a.id,
            live.id,
            missing,
            root.id,
            d.id,
        ]);
        expect(summary(outcomes)).toEqual({
            [a.id]: 'purged',
            [live.id]: 'refused not-trashed',
            [missing]: 'refused not-found',
            [root.id]: 'refused root',
            [d.id]: 'purged',
        });
        const after = await rows([a.id, live.id, d.id, root.id]);
        for (const id of [a.id, d.id]) {
            expect(after.get(id)!.purgedAt).not.toBeNull();
            expect(after.get(id)!.keyEnvelope).toBeNull();
        }
        expect(after.get(live.id)).toMatchObject({ purgedAt: null, trashedAt: null });
        expect(after.get(root.id)!.purgedAt).toBeNull();
        expect(await inOutbox([a.objectId, live.objectId, d.objectId])).toEqual(
            new Set([a.objectId, d.objectId]),
        );
        expect(await used()).toBe(before - a.ciphertext - d.ciphertext);
    });

    test('a folder and a trashed item inside it: the folder is purged, the item goes with it by the fan-out', async () => {
        const [folder] = await folders(root, 1);
        const inside = await file(folder!);
        // Each in the Trash on its own: two rows of the Trash.
        await trashEach([inside.id, folder!.id]);
        const before = await used();
        const outcomes = await purgeAll([inside.id, folder!.id]);
        expect(summary(outcomes)).toEqual({
            [inside.id]: `covered by ${folder!.id}`,
            [folder!.id]: 'purged',
        });
        // Not this request's to purge: unreachable now, gone once the fan-out reaches it, as
        // after a single purge of the folder.
        expect((await rows([inside.id])).get(inside.id)!.purgedAt).toBeNull();
        expect(await inOutbox([inside.objectId])).toEqual(new Set());
        expect(await used()).toBe(before);
        expect(await drive.purgeDescendants()).toBe(1);
        expect((await rows([inside.id])).get(inside.id)!.purgedAt).not.toBeNull();
        expect(await inOutbox([inside.objectId])).toEqual(new Set([inside.objectId]));
        // Its bytes are freed once, when the fan-out reaches it, and never again.
        expect(await used()).toBe(before - inside.ciphertext);
        expect(await drive.purgeDescendants()).toBe(0);
        expect(await used()).toBe(before - inside.ciphertext);
    });

    test('an id from another workspace is not found, and its node is left alone', async () => {
        const other = await createTestAccount();
        await createTestIdentity(other.userId);
        await hold(other.workspaceId, other.userId);
        const theirs = await file(await makeRoot(other), other);
        await trashEach([theirs.id], other);
        const mine = await file(root);
        await trashEach([mine.id]);
        expect(summary(await purgeAll([theirs.id, mine.id]))).toEqual({
            [theirs.id]: 'refused not-found',
            [mine.id]: 'purged',
        });
        expect((await rows([theirs.id])).get(theirs.id)!.purgedAt).toBeNull();
        expect(await inOutbox([theirs.objectId])).toEqual(new Set());
    });

    test('a tombstone keeps the folders it was in, root first, for the share feeds', async () => {
        const [outer] = await folders(root, 1);
        const [inner] = await folders(outer!, 1);
        const deep = await file(inner!);
        const loose = await file(root);
        await trashEach([deep.id, loose.id]);
        expect(summary(await purgeAll([deep.id, loose.id]))).toEqual({
            [deep.id]: 'purged',
            [loose.id]: 'purged',
        });
        const after = await rows([deep.id, loose.id]);
        expect(after.get(deep.id)!.purgedAncestorIds).toEqual([root.id, outer!.id, inner!.id]);
        expect(after.get(loose.id)!.purgedAncestorIds).toEqual([root.id]);
    });

    test('change numbers: one each, in the order sent', async () => {
        const made = await folders(root, 3);
        await trashEach(made.map((node) => node.id));
        const [a, b, c] = made;
        const start = await workspaceSeq();
        const outcomes = await purgeAll([c!.id, a!.id, b!.id]);
        expect(
            outcomes.map((outcome) => (outcome.status === 'purged' ? outcome.changeSeq : null)),
        ).toEqual([start + 1, start + 2, start + 3]);
        const after = await rows([a!.id, b!.id, c!.id]);
        expect([c!, a!, b!].map((node) => after.get(node.id)!.changeSeq)).toEqual([
            start + 1,
            start + 2,
            start + 3,
        ]);
        expect(await workspaceSeq()).toBe(start + 3);
    });

    test('takes at most 200 items, each named once; 200 files split by the lock’s budget, the rest sent again until all are gone', async () => {
        // A database that takes 5 ms a statement, by the clock the batch reads: where it stops follows
        // from what it asks, not from how busy this machine is.
        let now = performance.now();
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        onTestFinished(() => clock.mockRestore());
        const purgeIn = async (nodeIds: string[], budgetMs?: number) => {
            let outcomes: drive.PurgeOutcome[] = [];
            await reading(
                () => (now += 5),
                async () => {
                    outcomes = await drive.purgeNodes({
                        workspaceId: owner.workspaceId,
                        nodeIds,
                        writer: owner.userId,
                        budgetMs,
                    });
                },
            );
            return outcomes;
        };
        const many: Awaited<ReturnType<typeof file>>[] = [];
        for (let i = 0; i < 200; i++) many.push(await file(root));
        const ids = many.map((entry) => entry.id);
        await drive.trashNodes({
            workspaceId: owner.workspaceId,
            nodeIds: ids,
            writer: owner.userId,
        });
        await expect(purgeAll([...ids, randomUUID()])).rejects.toThrow(RangeError);
        await expect(purgeAll([ids[0]!, ids[1]!, ids[0]!])).rejects.toThrow(RangeError);
        await expect(purgeAll([])).rejects.toThrow(RangeError);
        expect(await purgedCount()).toBe(0);
        const before = await used();
        const isBusy = (outcome: drive.PurgeOutcome) =>
            outcome.status === 'refused' && outcome.reason === 'busy';
        const first = await purgeIn(ids, 500);
        const purged = first.filter((outcome) => outcome.status === 'purged').length;
        expect(purged).toBeGreaterThan(1);
        expect(purged).toBeLessThan(200);
        // In the order given: what went is the front, every one after it waits.
        expect(first.map((outcome) => outcome.status)).toEqual([
            ...Array<string>(purged).fill('purged'),
            ...Array<string>(200 - purged).fill('refused'),
        ]);
        expect(first.slice(purged).every(isBusy)).toBe(true);
        // What it purged stays purged: committed, its bytes freed, nothing of the rest touched.
        expect(await purgedCount()).toBe(purged);
        expect(await used()).toBe(before - BigInt(purged) * many[0]!.ciphertext);
        expect((await inOutbox(many.map((entry) => entry.objectId))).size).toBe(purged);
        // As the web sends them, with the real budget: the busy ones again, while that gets further.
        const took: number[] = [];
        let left = first.filter(isBusy).map((outcome) => outcome.id);
        while (left.length) {
            const started = performance.now();
            const outcomes = await purgeIn(left);
            took.push(performance.now() - started);
            expect(
                outcomes.every((outcome) => outcome.status === 'purged' || isBusy(outcome)),
            ).toBe(true);
            expect(
                outcomes.filter((outcome) => outcome.status === 'purged').length,
            ).toBeGreaterThan(0);
            left = outcomes.filter(isBusy).map((outcome) => outcome.id);
        }
        expect(await purgedCount()).toBe(200);
        expect((await inOutbox(many.map((entry) => entry.objectId))).size).toBe(200);
        expect(await used()).toBe(before - 200n * many[0]!.ciphertext);
        // The budget, not the end of the list, stopped the requests, each inside the lock's limit: none
        // rolls back.
        expect(took.length).toBeGreaterThan(1);
        for (const ms of took) expect(ms).toBeLessThan(drive.BATCH_HOLD_MS);
    }, 120_000);

    /*
     * One a node, on a database across a network, would spend the budget before anything is purged: each
     * request would then delete one item, however many it named.
     */
    test.each([
        ['the walks cost', false],
        ['asking what was made costs', true],
    ])('%s as many statements for sixty items as for one', async (_what, asked) => {
        const ids = (await folders(root, 61)).map((node) => node.id);
        const trashed = await drive.trashNodes({
            workspaceId: owner.workspaceId,
            nodeIds: ids,
            writer: owner.userId,
        });
        const made = new Map(
            trashed.map((outcome) => {
                if (outcome.status !== 'trashed') throw new Error(outcome.status);
                const { id, trashedAt } = outcome;
                const item = { id, parentId: root.id, metadataVersion: 1, versionId: null };
                return [id, { ...madeWith(nothingMade(), item), trashedAt }];
            }),
        );
        // No time at all: one item is purged each time, so all that differs is what is asked before.
        const sent = async (nodeIds: string[]) => {
            const before = await purgedCount();
            const count = await statements(() =>
                drive.purgeNodes({
                    workspaceId: owner.workspaceId,
                    nodeIds,
                    writer: owner.userId,
                    budgetMs: 0,
                    ...(asked ? { made } : {}),
                }),
            );
            expect(await purgedCount()).toBe(before + 1);
            return count;
        };
        const one = await sent(ids.slice(0, 1));
        expect(one).toBeGreaterThan(0);
        expect(await sent(ids.slice(1))).toBe(one);
    });

    test('out of time, it keeps what it purged and answers the rest busy, with what they cover', async () => {
        const [first, second] = await folders(root, 2);
        const insideSecond = await file(second!);
        const loose = await file(root);
        await trashEach([insideSecond.id, first!.id, second!.id, loose.id]);
        // No time at all: the first goes, as every request must get somewhere; the rest wait.
        const outcomes = await drive.purgeNodes({
            workspaceId: owner.workspaceId,
            nodeIds: [first!.id, insideSecond.id, second!.id, loose.id],
            writer: owner.userId,
            budgetMs: 0,
        });
        expect(summary(outcomes)).toEqual({
            [first!.id]: 'purged',
            [insideSecond.id]: 'refused busy',
            [second!.id]: 'refused busy',
            [loose.id]: 'refused busy',
        });
        const after = await rows([first!.id, second!.id, loose.id, insideSecond.id]);
        expect(after.get(first!.id)!.purgedAt).not.toBeNull();
        for (const id of [second!.id, loose.id, insideSecond.id])
            expect(after.get(id)!.purgedAt).toBeNull();
        expect(await inOutbox([loose.objectId, insideSecond.objectId])).toEqual(new Set());
        // Sent again, they go.
        expect(summary(await purgeAll([insideSecond.id, second!.id, loose.id]))).toEqual({
            [insideSecond.id]: `covered by ${second!.id}`,
            [second!.id]: 'purged',
            [loose.id]: 'purged',
        });
    });
});

/*
 * A clean-up's delete, which nobody asked for: each item only while it and everything below it are
 * what the caller made (`made`). Whatever anyone did since is theirs, and would go for good.
 */
describe('deleting what was made, and nothing else', () => {
    type Item = { id: string; parentId: string; versionId?: string };
    const madeOf = (...items: Item[]) =>
        items.reduce(
            (made, { versionId = null, ...item }) =>
                madeWith(made, { ...item, versionId, metadataVersion: CREATED_METADATA_VERSION }),
            nothingMade(),
        );
    const trashedAt = async (id: string) =>
        (await rows([id])).get(id)!.trashedAt ?? new Date('2026-01-01');
    /* As the caller's own trash answered it: the one standing now, unless `since` says another. */
    const purgeMade = async (
        made: Record<string, Made>,
        { nodeIds = Object.keys(made), since }: { nodeIds?: string[]; since?: Date } = {},
    ) =>
        drive.purgeNodes({
            workspaceId: owner.workspaceId,
            nodeIds,
            writer: owner.userId,
            made: new Map(
                await Promise.all(
                    Object.entries(made).map(
                        async ([id, what]) =>
                            [id, { ...what, trashedAt: since ?? (await trashedAt(id)) }] as const,
                    ),
                ),
            ),
        });
    /* A folder holding a file and a folder with a file of its own, as a run makes them. */
    async function extracted() {
        const [top] = await folders(root, 1);
        const [inner] = await folders(top!, 1);
        const near = await file(top!);
        const deep = await file(inner!);
        const made = madeOf(
            { id: deep.id, parentId: inner!.id, versionId: deep.versionId },
            { id: top!.id, parentId: root.id },
            { id: near.id, parentId: top!.id, versionId: near.versionId },
            { id: inner!.id, parentId: top!.id },
        );
        return { top: top!, inner: inner!, near, deep, made };
    }
    const at = (nodeId: string) => ({ workspaceId: owner.workspaceId, nodeId });
    const move = (node: Folder, to: Folder) =>
        drive.moveNode({
            ...at(node.id),
            parentId: to.id,
            parentKeyEpoch: to.keyEpoch,
            keyEnvelope: randomBytes(72),
        });
    const rename = (node: Folder) =>
        signed.renameNode({
            ...at(node.id),
            userId: owner.userId,
            keyEpoch: node.keyEpoch,
            metadataVersion: 1,
            metadataEnvelope: randomBytes(100),
        });
    const share = async (node: Folder) => {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        return drive.createShare({
            ...at(node.id),
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: node.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
    };
    const link = (node: Folder) =>
        drive.createLink({
            ...at(node.id),
            id: randomUUID(),
            granterUserId: owner.userId,
            tokenHash: randomBytes(32),
            keyEpoch: node.keyEpoch,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: false,
            expiresAt: null,
        });

    test('a folder still as it was made goes, and all it holds after it', async () => {
        const { top, near, deep, made } = await extracted();
        await trashEach([top.id]);
        expect(summary(await purgeMade({ [top.id]: made }))).toEqual({ [top.id]: 'purged' });
        while (await drive.purgeDescendants());
        expect(await inOutbox([near.objectId, deep.objectId])).toEqual(
            new Set([near.objectId, deep.objectId]),
        );
    });

    type Tree = Awaited<ReturnType<typeof extracted>>;
    const ok = async (result: Promise<{ status: string }>) =>
        expect(['ok', 'published', 'created']).toContain((await result).status);
    test.each<[string, (tree: Tree) => Promise<unknown>]>([
        ['a newer version of a file', ({ inner, deep }) => file(inner, owner, { onto: deep })],
        [
            'a newer version, the first one current again',
            async ({ inner, deep }) => {
                await file(inner, owner, { onto: deep });
                await ok(drive.restoreVersion(owner.workspaceId, deep.versionId));
            },
        ],
        [
            'an upload begun onto a file',
            ({ inner, deep }) => file(inner, owner, { onto: deep, open: true }),
        ],
        ['an upload begun into it', ({ inner }) => file(inner, owner, { open: true })],
        ['a file renamed', ({ deep }) => ok(rename(deep))],
        ['the folder itself renamed', ({ top }) => ok(rename(top))],
        [
            'a file moved in, two folders down',
            async ({ inner }) => ok(move(await file(root), inner)),
        ],
        [
            'a file moved in, then put in the Trash there',
            async ({ inner }) => {
                const theirs = await file(root);
                await ok(move(theirs, inner));
                await trashEach([theirs.id]);
            },
        ],
        ['a file moved within it', ({ near, inner }) => ok(move(near, inner))],
        ['a file moved out of it', ({ near }) => ok(move(near, root))],
        ['a share on a file', ({ deep }) => ok(share(deep))],
        ['a link to a folder inside', ({ inner }) => ok(link(inner))],
        [
            'a link that lets people add files to a folder inside',
            ({ inner }) =>
                ok(createAddLink(addLinkInput({ ...at(inner.id), makerUserId: owner.userId }))),
        ],
        [
            'a file sent through such a link, which has ended and still keeps it',
            async ({ inner }) => {
                const on = addLinkInput({ ...at(inner.id), makerUserId: owner.userId });
                await ok(createAddLink(on));
                const sent = sentFileInput(on);
                await ok(beginSentFile(sent));
                const begun = await startReceiving(sent.visit, sent.id, sent.object.id, sent.box);
                if (begun.status !== 'ok') throw new Error(begun.status);
                await finishReceiving(begun.row, begun.row.ciphertextSize);
                expect(await stopAddLink(owner.workspaceId, on.id, owner.userId, null)).toBe('ok');
            },
        ],
        [
            'one file swapped for another',
            async ({ near, inner }) => {
                await ok(move(near, root));
                await file(inner);
            },
        ],
    ])('%s since: nothing of it goes, and all of it can be put back', async (_what, change) => {
        const tree = await extracted();
        await change(tree);
        await trashEach([tree.top.id]);
        const seq = await workspaceSeq();
        expect(summary(await purgeMade({ [tree.top.id]: tree.made }))).toEqual({
            [tree.top.id]: 'refused changed',
        });
        expect(await workspaceSeq()).toBe(seq);
        expect(await purgedCount()).toBe(0);
        expect((await drive.restoreNode({ ...at(tree.top.id), writer: owner.userId })).status).toBe(
            'ok',
        );
    });

    test('put back by someone it stays there, and trashed again by them it stays in the Trash', async () => {
        const { top, made } = await extracted();
        await trashEach([top.id]);
        const since = await trashedAt(top.id);
        await ok(drive.restoreNode({ ...at(top.id), writer: owner.userId }));
        expect(summary(await purgeMade({ [top.id]: made }, { since }))).toEqual({
            [top.id]: 'refused not-trashed',
        });
        // Nothing in it changed, but this trash is theirs, not the one the clean-up made.
        await trashEach([top.id]);
        expect(summary(await purgeMade({ [top.id]: made }, { since }))).toEqual({
            [top.id]: 'refused changed',
        });
    });

    test('one changed keeps back what else of the request is in it, and nothing beside it; one not spoken of stays', async () => {
        const { top, inner, deep, near, made } = await extracted();
        const beside = await file(root);
        const unsaid = await file(root);
        const said = (node: typeof near, parent: Folder) =>
            madeOf({ id: node.id, parentId: parent.id, versionId: node.versionId });
        await file(top, owner, { onto: near });
        await trashEach([deep.id, top.id, beside.id, unsaid.id]);
        const all = {
            [deep.id]: said(deep, inner),
            [top.id]: made,
            [beside.id]: said(beside, root),
        };
        expect(
            summary(await purgeMade(all, { nodeIds: [...Object.keys(all), unsaid.id] })),
        ).toEqual({
            [deep.id]: 'refused changed',
            [top.id]: 'refused changed',
            [beside.id]: 'purged',
            [unsaid.id]: 'refused changed',
        });
    });

    test('one moved into a folder that went to the Trash is that folder’s now: changed, not refused for later', async () => {
        const { top, made } = await extracted();
        const beside = await file(root);
        const said = madeOf({ id: beside.id, parentId: root.id, versionId: beside.versionId });
        await ok(move(beside, top));
        await trashEach([top.id]);
        expect(summary(await purgeMade({ [top.id]: made, [beside.id]: said }))).toEqual({
            [top.id]: 'refused changed',
            [beside.id]: 'refused changed',
        });
    });

    test('the refusals every delete has come first, and a stranger hears only not found', async () => {
        const { top, made } = await extracted();
        expect(summary(await purgeMade({ [top.id]: made }))).toEqual({
            [top.id]: 'refused not-trashed',
        });
        await trashEach([top.id]);
        const stranger = await createTestAccount();
        const asked = (said: Made) =>
            drive.purgeNodes({
                workspaceId: owner.workspaceId,
                nodeIds: [top.id],
                writer: stranger.userId,
                made: new Map([[top.id, { ...said, trashedAt: new Date() }]]),
            });
        for (const said of [made, { ...made, count: made.count + 1 }])
            expect(summary(await asked(said))).toEqual({ [top.id]: 'refused not-found' });
    });

    /* A folder of `count` things, itself included, all of them folders: and what was made of it. */
    async function holding(count: number) {
        const [top] = await folders(root, 1);
        const [one] = await folders(top!, 1);
        const seq = await workspaceSeq();
        const result = await db.transaction(async (tx) => {
            await tx.execute(sql`select set_config('hushos.numbers_by_hand', 'on', true)`);
            const { rows: inside } = await tx.execute<{ id: string }>(sql`
                insert into drive_nodes
                select made.*
                from drive_nodes n, generate_series(1, ${count - 2}::int) i,
                    jsonb_populate_record(n, jsonb_build_object(
                        'id', gen_random_uuid(), 'change_seq', ${seq}::int + i)) made
                where n.id = ${one!.id}
                returning id`);
            await tx.execute(
                sql`update workspaces set change_seq = ${seq + count} where id = ${owner.workspaceId}`,
            );
            return inside;
        });
        const made = madeOf(
            { id: top!.id, parentId: root.id },
            ...[one!, ...result].map(({ id }) => ({ id, parentId: top!.id })),
        );
        expect(made.count).toBe(count);
        return { top: top!, one: one!, made };
    }

    test('as many things as one request looks through go within the lock’s time, and one more keeps them', async () => {
        const most = await holding(drive.MAX_MADE_ITEMS);
        const over = await holding(drive.MAX_MADE_ITEMS + 1);
        const added = await holding(10_000);
        await folders(added.one, 1);
        await trashEach([most.top.id, over.top.id, added.top.id]);
        // Nothing in either changed, or one thing did.
        for (const { top, made } of [over, added])
            expect(summary(await purgeMade({ [top.id]: made }))).toEqual({
                [top.id]: 'refused changed',
            });
        expect(summary(await purgeMade({ [most.top.id]: most.made }))).toEqual({
            [most.top.id]: 'purged',
        });
    }, 60_000);

    test('what is past one request’s share waits for the next, and goes then', async () => {
        const first = await holding(15_000);
        const second = await holding(15_000);
        await trashEach([first.top.id, second.top.id]);
        const both = { [first.top.id]: first.made, [second.top.id]: second.made };
        expect(summary(await purgeMade(both))).toEqual({
            [first.top.id]: 'purged',
            [second.top.id]: 'refused busy',
        });
        expect(summary(await purgeMade({ [second.top.id]: second.made }))).toEqual({
            [second.top.id]: 'purged',
        });
    }, 60_000);

    test('the planner is only told how to read for the look itself, not for the delete after it', async () => {
        const { top, made } = await extracted();
        await trashEach([top.id]);
        const since = await trashedAt(top.id);
        const proto = pg.Client.prototype;
        const query = Object.getOwnPropertyDescriptor(proto, 'query')!;
        const original = query.value as (this: pg.Client, ...args: unknown[]) => unknown;
        const scans: string[] = [];
        Object.defineProperty(proto, 'query', {
            ...query,
            value: function (this: pg.Client, ...args: unknown[]) {
                const asked = args[0] as { text?: string };
                if (!asked.text?.startsWith('update "drive_nodes"'))
                    return original.apply(this, args);
                return (
                    original.call(
                        this,
                        "select current_setting('enable_seqscan') scan, current_setting('jit') jit",
                    ) as Promise<pg.QueryResult>
                ).then(({ rows: [row] }) => {
                    scans.push(`${row.scan} ${row.jit}`);
                    return original.apply(this, args);
                });
            },
        });
        try {
            expect(summary(await purgeMade({ [top.id]: made }, { since }))).toEqual({
                [top.id]: 'purged',
            });
        } finally {
            Object.defineProperty(proto, 'query', query);
        }
        expect(scans).toEqual(['on on']);
    });
});

describe('the workspace’s lock', () => {
    test('someone who is not a member is answered without ever taking it, an editor included', async () => {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const [shared] = await folders(root, 1);
        const inside = await file(shared!);
        await trashEach([inside.id]);
        const made = await drive.createShare({
            workspaceId: owner.workspaceId,
            nodeId: shared!.id,
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            role: 'editor',
            keyEpoch: shared!.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        if (made.status !== 'ok') throw new Error(made.status);
        const seq = await workspaceSeq();
        const release = await holdingLock();
        try {
            const answered = await within(purgeAll([inside.id, randomUUID()], guest.userId), 1_000);
            expect(answered.settled).toBe(true);
            if (!answered.settled) return;
            expect(answered.value.map((outcome) => outcome.status)).toEqual(['refused', 'refused']);
        } finally {
            await release();
        }
        expect(await workspaceSeq()).toBe(seq);
        expect((await rows([inside.id])).get(inside.id)!.purgedAt).toBeNull();
    });

    test('a member waits for it only a few seconds, then gives up having purged nothing', async () => {
        const item = await file(root);
        await trashEach([item.id]);
        const seq = await workspaceSeq();
        const release = await holdingLock();
        try {
            const started = performance.now();
            const answered = await within(
                purgeAll([item.id]).then(
                    () => 'answered',
                    (error: unknown) => error,
                ),
                6_000,
            );
            expect(answered.settled).toBe(true);
            if (!answered.settled) return;
            expect(answered.value).toBeInstanceOf(drive.BatchBusyError);
            expect(performance.now() - started).toBeGreaterThan(1_500);
            expect(performance.now() - started).toBeLessThan(4_000);
        } finally {
            await release();
        }
        expect(await workspaceSeq()).toBe(seq);
        expect(await inOutbox([item.objectId])).toEqual(new Set());
    }, 30_000);

    test('a family member held ahead of a removal purges nothing', async () => {
        const ben = await createTestAccount();
        await createTestIdentity(ben.userId);
        const { groupId, areaIds } = await createTestFamily({
            organizerId: owner.userId,
            members: [{ userId: ben.userId }],
        });
        const areaId = areaIds[0]!;
        for (const person of [owner, ben]) await hold(areaId, person.userId);
        const area = { workspaceId: areaId, userId: owner.userId };
        const item = await file(await makeRoot(area), area);
        await trashEach([item.id], area);
        await db.insert(groupHolds).values({
            groupId,
            userId: ben.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        await expect(purgeAll([item.id], ben.userId, areaId)).rejects.toBeInstanceOf(
            drive.AccessEndedError,
        );
        expect((await rows([item.id])).get(item.id)!.purgedAt).toBeNull();
        expect(await inOutbox([item.objectId])).toEqual(new Set());
    });
});
