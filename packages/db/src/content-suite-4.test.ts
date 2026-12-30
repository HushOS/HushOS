import { randomBytes, randomUUID } from 'node:crypto';
import { checkedHashes } from '@hushos/crypto/content-root';
import { sealSignedVersion } from '@hushos/crypto/content-v4';
import { generateKey } from '@hushos/crypto/drive';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { objectV4, text, versionV4, type FileV4 } from '../test/files-v4';
import {
    addLinkInput,
    closeDatabase,
    createTestFamily,
    holdOwnWorkspace,
    resetDatabase,
    sentFileInput,
    setTestAdmin,
} from '../test/helpers';
import { change, entriesOf, signs, versionsOf } from '../test/history-device';
import { account, driveOf, holdKey, rowOf, type Account, type Item } from '../test/kept-device';
import { onSigningVersion3, penV1, penV2, type Pen } from '../test/writing';
import * as links from './add-links';
import { db } from './client';
import * as drive from './drive';
import { listOf } from './history';
import { NeedsIdentityV3Error } from './record-signatures';
import * as reports from './reports';
import { restoreAsNew } from './restore';
import {
    driveNodes,
    driveObjectDeletions,
    driveObjectHashes,
    driveObjects,
    driveOriginDrops,
    driveReportItems,
    fileVersions,
} from './schema';
import * as sent from './sent-files';
import { takeInSentFile } from './take-in';

/*
 * A file whose writer signed a root over its bytes (content suite 4), kept and carried along: whoever signs a version
 * of it signs that root, by the stored file the version points at, and the list the root is over lives exactly as
 * long as the bytes. Uploads of one aren't taken yet, so each is put in as one will be stored (test/files-v4.ts).
 */
const MB = 1n << 20n;
let owner: Account;
let own: ReturnType<typeof driveOf>;
let root: Item;
let folder: Item;
let file: Item;

beforeEach(async () => {
    await resetDatabase();
    owner = await account();
    await holdOwnWorkspace(owner);
    own = driveOf(owner.workspaceId, owner.userId);
    root = await own.root();
    folder = await own.folder(root);
    file = await own.file(folder);
});
afterAll(closeDatabase);

const presentOf = async (id: string) => (await rowOf(id)).currentVersionId!;
/* The file's present version made one of suite 4. */
const stored = async (item: Item, by = owner.userId) =>
    versionV4(item, await presentOf(item.id), by);
const nodeOf = async (id: string) =>
    (await db.transaction((tx) => drive.selectNodes(tx, [id])))[0]!;

type Made = { id: string; key: Uint8Array };
/* The envelope of a new version of `from`'s bytes, and its signature by `pen` over `said`. */
async function versionOver(
    pen: Pen,
    from: FileV4,
    into: Made,
    said: { contentSuite: number; contentRoot: Buffer | null },
) {
    const at = {
        workspaceId: own.workspaceId,
        nodeId: into.id,
        versionId: randomUUID(),
        objectId: from.objectId,
    };
    const record = { plaintextSize: 1000, thumbnailBytes: 0, thumbnailHash: null };
    const contentKeyEnvelope = Buffer.from(
        await sealSignedVersion({ contentKey: from.contentKey, ...record }, into.key, at),
    );
    const signature = await pen.version({ ...at, ...said }, contentKeyEnvelope);
    return { id: at.versionId, contentKeyEnvelope, signature, keyId: null };
}
async function newFile(pen: Pen, into: Item) {
    const id = randomUUID();
    const key = generateKey();
    const keyEpoch = (await drive.allocateKeyEpochs(own.workspaceId, 1))!.from;
    const metadataEnvelope = await own.named(id, key, 1, 'copy');
    const statement = {
        workspaceId: own.workspaceId,
        nodeId: id,
        kind: 'file' as const,
        metadataVersion: 1,
    };
    return {
        item: { id, key, epoch: keyEpoch },
        node: {
            id,
            parentId: into.id,
            envelopes: {
                keyEpoch,
                parentKeyEpoch: into.epoch,
                keyEnvelope: await own.wrapped(id, key, keyEpoch, into),
                metadataEnvelope,
                metadataSignature: await pen.name(statement, metadataEnvelope),
            },
        },
    };
}
type Said = Parameters<typeof versionOver>[3];
const mine = () => ({ workspaceId: own.workspaceId, userId: owner.userId });

async function copies(pen: Pen, from: FileV4, said: Said) {
    const { item, node } = await newFile(pen, folder);
    const result = await drive.copyFile({
        ...mine(),
        sourceNodeId: file.id,
        sourceVersionId: from.versionId,
        node,
        version: await versionOver(pen, from, item, said),
        halves: await pen.halves(),
    });
    return { status: result.status, item };
}
async function restores(pen: Pen, from: FileV4, said: Said) {
    const row = await rowOf(file.id);
    const result = await restoreAsNew({
        ...mine(),
        nodeId: file.id,
        keyEnvelope: row.keyEnvelope!,
        fromVersionId: from.versionId,
        expectedVersionId: row.currentVersionId!,
        version: await versionOver(pen, from, file, said),
        halves: await pen.halves(),
    });
    return { status: result.status, item: file };
}

/* A file sent through a link of the owner's that has arrived, as one in suite 4. */
async function sentThroughLink() {
    const made = addLinkInput({ ...mine(), nodeId: folder.id, makerUserId: owner.userId });
    expect((await links.createAddLink(made)).status).toBe('ok');
    const input = sentFileInput(made, { size: MB });
    expect(await sent.beginSentFile(input)).toEqual({ status: 'ok' });
    const started = await sent.startReceiving(input.visit, input.id, input.object.id, input.box);
    if (started.status !== 'ok') throw new Error(started.status);
    expect(await sent.finishReceiving(started.row, MB)).toEqual({ status: 'received' });
    const { root: over, hashes } = await objectV4(input.object.id);
    const from: FileV4 = {
        versionId: '',
        objectId: input.object.id,
        contentKey: generateKey(),
        root: over,
        hashes,
    };
    return { from, link: made, input };
}
type Ready = {
    from: FileV4;
    form: 'written' | 'saved';
    write: (pen: Pen, said: Said) => Promise<{ status: string; item: Item }>;
};
/* The three writes that make a version of bytes that are there already: what there is first, then the write. */
const WRITES: Record<string, () => Promise<Ready>> = {
    'a copy': async () => {
        const from = await stored(file);
        return { from, form: 'written', write: (pen: Pen, said: Said) => copies(pen, from, said) };
    },
    'an earlier version restored': async () => {
        const id = await presentOf(file.id);
        await (await own.upload({ onto: file })).finish();
        const from = await versionV4(file, id, owner.userId);
        return {
            from,
            form: 'written',
            write: (pen: Pen, said: Said) => restores(pen, from, said),
        };
    },
    'a file sent through a link and taken in': async () => {
        const { from, input } = await sentThroughLink();
        const audience = drive.audienceDigest(
            (await drive.audienceOf(own.workspaceId, folder.id))!,
        );
        const write = async (pen: Pen, said: Said) => {
            const { item, node } = await newFile(pen, folder);
            const result = await takeInSentFile({
                ...mine(),
                linkId: input.visit.linkId,
                sentId: input.id,
                audience,
                node,
                version: await versionOver(pen, from, item, said),
                halves: await pen.halves(),
            });
            return { status: result.status, item };
        };
        return { from, form: 'saved', write };
    },
};
/* What a person's device is served of a file opens with its key, and its list holds to the root that was signed. */
async function reads(item: Item, from: FileV4) {
    expect(await own.version(item.id, item.key)).toBe(1000);
    const { currentVersion } = await nodeOf(item.id);
    expect(currentVersion).toMatchObject({
        objectId: from.objectId,
        contentSuite: 4,
        contentRoot: from.root,
    });
    const list = (await drive.hashLists([from.objectId])).get(from.objectId)!;
    const { contentNonce, ciphertextSize } = currentVersion!;
    const object = {
        objectId: from.objectId,
        contentNonce,
        objectBytes: Number(ciphertextSize),
    };
    await checkedHashes(object, list, text(from.root));
}

test.each(Object.entries(WRITES))(
    '%s is signed over the root of the stored file it points at, and refused over any other or none',
    async (_, ready) => {
        const { from, form, write } = await ready();
        const other = await stored(await own.file(folder, 'other'));
        await onSigningVersion3(owner.userId);
        for (const said of [
            { contentSuite: 4, contentRoot: other.root },
            { contentSuite: 3, contentRoot: null },
        ]) {
            const refused = await write(penV2(owner.userId, { form }), said);
            expect(refused.status).toBe('bad-signature');
        }
        const said = { contentSuite: 4, contentRoot: from.root };
        const done = await write(penV2(owner.userId, { form }), said);
        expect(done.status).toBe('ok');
        await reads(done.item, from);
    },
);

test('version 2 keys can’t sign one: a copy by them is refused by a name of its own', async () => {
    const from = await stored(file);
    const asked = copies(penV1(owner.userId), from, { contentSuite: 4, contentRoot: null });
    await expect(asked).rejects.toBeInstanceOf(NeedsIdentityV3Error);
    expect(await db.$count(driveNodes, eq(driveNodes.kind, 'file'))).toBe(1);
});

describe('a key change', () => {
    /* The file with one earlier version, both in suite 4. */
    async function withPast() {
        const id = await presentOf(file.id);
        await (await own.upload({ onto: file })).finish();
        // Kept for longer than the next save, or a change has no past to carry.
        await db.update(fileVersions).set({ retained: true }).where(eq(fileVersions.id, id));
        const past = await versionV4(file, id, owner.userId);
        return { past, present: await stored(file) };
    }
    /* The device was told `root` of a stored file, and the server has the true one when the batch comes. */
    async function told(objectId: string, wrong: Buffer) {
        const at = eq(driveObjects.id, objectId);
        const right = (await db.select().from(driveObjects).where(at))[0]!.contentRoot;
        await db.update(driveObjects).set({ contentRoot: wrong }).where(at);
        return () => db.update(driveObjects).set({ contentRoot: right }).where(at);
    }

    test('takes it along twice, its list with it, and it still opens and can be restored', async () => {
        const { past, present } = await withPast();
        await onSigningVersion3(owner.userId);
        let [above, now] = [folder, file];
        for (let round = 0; round < 2; round++) {
            const run = await change(own, above);
            const { now: folderNow, status } = await run.send(above, root);
            const sentFile = await run.send(now, folderNow, signs(own, now, owner.userId));
            expect([status, sentFile.status, await run.finish()]).toEqual(['ok', 'ok', true]);
            [above, now] = [folderNow, sentFile.now];
            await reads(now, present);
        }
        const served = await drive.listVersions(own.workspaceId, file.id);
        expect(
            Object.fromEntries(served!.versions.map(({ id, contentRoot }) => [id, contentRoot])),
        ).toEqual({ [past.versionId]: past.root, [present.versionId]: present.root });
        [folder, file] = [above, now];
        const said = { contentSuite: 4, contentRoot: past.root };
        const done = await restores(penV2(owner.userId), past, said);
        expect(done.status).toBe('ok');
        await reads(file, past);
    });

    test('is refused where the present version, or the list of the past ones, says another file’s root', async () => {
        const { past, present } = await withPast();
        await onSigningVersion3(owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        for (const { objectId } of [present, past]) {
            const right = await told(objectId, randomBytes(32));
            const wrong = await run.send(file, above.now, {
                ...signs(own, file, owner.userId),
                sent: async () => {
                    await right();
                },
            });
            expect(wrong.status).toBe('bad-signature');
        }
        expect(await entriesOf(file.id)).toHaveLength(0);
        const good = await run.send(file, above.now, signs(own, file, owner.userId));
        expect([good.status, await run.finish()]).toEqual(['ok', true]);
    });

    test('leaves a file as it was where a version is sealed as another suite has it', async () => {
        const four = await stored(file);
        const three = await own.file(folder, 'three');
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        for (const [item, length] of [
            [file, 84],
            [three, 120],
        ] as const) {
            const id = await presentOf(item.id);
            const wrong = await run.send(item, above.now, {
                over: async () => ({
                    versions: [{ id, contentKeyEnvelope: randomBytes(length) }],
                }),
            });
            expect(wrong.status).toBe('unsupported');
            expect(await own.version(item.id, item.key)).toBe(1000);
        }
        await reads(file, four);
    });

    test('goes through beside an upload in suite 4 that began and never ended', async () => {
        await own.upload({ onto: file });
        await own.upload({ into: folder });
        // As one is before its last part: its writer signs the root at the end.
        const begun = await db
            .update(driveObjects)
            .set({ contentSuite: 4 })
            .where(eq(driveObjects.status, 'pending'))
            .returning();
        expect(begun).toMatchObject([{ contentRoot: null }, { contentRoot: null }]);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const done = await run.send(file, above.now);
        expect([done.status, await run.finish()]).toEqual(['ok', true]);
        expect(await own.version(file.id, done.now.key)).toBe(1000);
    });

    test('goes through for a member on version 2 keys, who keeps the writer’s signature beside', async () => {
        const sam = await account();
        const manager = await account();
        const { areaIds } = await createTestFamily({
            organizerId: manager.userId,
            members: [{ userId: sam.userId }],
        });
        for (const person of [manager, sam]) await holdKey(areaIds[0]!, person.userId);
        const family = driveOf(areaIds[0]!, manager.userId);
        const top = await family.root();
        const his = await family.file(top);
        const from = await versionV4(his, await presentOf(his.id), sam.userId);
        const written = (await versionsOf(his.id))[0]!.signature;
        const run = await change(family, top);
        const above = await run.send(top, { id: family.workspaceId, key: family.top, epoch: 1 });
        const done = await run.send(his, above.now);
        expect([done.status, await run.finish()]).toEqual(['ok', true]);
        expect((await versionsOf(his.id))[0]).toMatchObject({
            signerId: manager.userId,
            originSignerId: sam.userId,
            originSignature: written,
        });
        expect(await family.version(his.id, done.now.key)).toBe(1000);
        expect((await nodeOf(his.id)).currentVersion!.contentRoot).toEqual(from.root);
    });

    test('that drops the writer’s signature keeps what it was over as evidence, the root too', async () => {
        const from = await stored(file);
        await onSigningVersion3(owner.userId);
        const once = await change(own, folder);
        const above = await once.send(folder, root);
        const first = await once.send(file, above.now);
        await once.finish();
        const run = await change(own, above.now);
        const next = await run.send(above.now, root);
        const dropped = await run.send(first.now, next.now, {
            over: async (key) => ({
                versions: (await own.resealed(first.now, key)).map((version) => ({
                    ...version,
                    dropOrigin: true,
                })),
            }),
        });
        expect(dropped.status).toBe('ok');
        const [drop] = await db.select().from(driveOriginDrops);
        expect(drop).toMatchObject({ contentSuite: 4, contentRoot: from.root });
    });
});

test('a list of past versions can’t be made of a suite 4 row whose root is missing', async () => {
    const { root: over } = await stored(file);
    const [row] = await versionsOf(file.id);
    const earlier = {
        id: row!.id,
        object_id: row!.objectId!,
        content_suite: 4,
        content_root: over,
        content_key_envelope: row!.contentKeyEnvelope!,
        signer: row!.signerId,
        signature: row!.signature,
        rekey_signature: null,
    } as unknown as Parameters<typeof listOf>[0][number];
    expect(listOf([earlier], 2)).toHaveLength(32);
    expect(() => listOf([{ ...earlier, content_root: null }], 2)).toThrow();
    // Nor does the database take one.
    const without = db
        .update(driveObjects)
        .set({ contentRoot: null })
        .where(eq(driveObjects.id, row!.objectId!));
    await expect(without).rejects.toThrow();
});

describe('the list of a file’s hashes', () => {
    const listed = async () =>
        (await db.select().from(driveObjectHashes)).map((row) => row.objectId);
    /* The store has deleted all it may by now, as the worker has it do. */
    async function storeDeletes() {
        const gone = await drive.listPendingObjectDeletions();
        for (const { objectId } of gone) await drive.markPrimaryDeleted(objectId, null);
        return gone.map(({ objectId }) => objectId);
    }
    /* Its version goes by `goes`: the list is there until the bytes are deleted, and gone with them. */
    async function goesWithTheBytes(objectId: string, goes: () => Promise<unknown>) {
        expect(await listed()).toContain(objectId);
        expect(await storeDeletes()).toEqual([]);
        await goes();
        expect(await db.$count(driveObjects, eq(driveObjects.id, objectId))).toBe(0);
        expect(await listed()).toContain(objectId);
        expect(await storeDeletes()).toContain(objectId);
        expect(await listed()).not.toContain(objectId);
    }
    const purged = async (id: string) => {
        await drive.trashNode({ workspaceId: own.workspaceId, nodeId: id });
        await drive.purgeNode({ workspaceId: own.workspaceId, nodeId: id });
    };

    test('stays while a copy has the same bytes, and goes with the last', async () => {
        const from = await stored(file);
        await onSigningVersion3(owner.userId);
        const said = { contentSuite: 4, contentRoot: from.root };
        const { item } = await copies(penV2(owner.userId), from, said);
        await purged(file.id);
        expect(await storeDeletes()).toEqual([]);
        await reads(item, from);
        await goesWithTheBytes(from.objectId, () => purged(item.id));
    });

    test('stays for a report as long as the bytes do, with the root in what it keeps, and goes after', async () => {
        const from = await stored(file);
        const operator = await account();
        await setTestAdmin(operator.userId);
        const filed = await reports.createReport({
            id: randomUUID(),
            workspaceId: own.workspaceId,
            nodeId: file.id,
            keyEpoch: file.epoch,
            linkId: null,
            shareId: null,
            category: 'other',
            reason: 'Looks wrong.',
            reporterUserId: null,
            reporterEmail: null,
            reporterAddressHash: randomBytes(32),
            keys: [{ operatorUserId: operator.userId, keyEnvelope: randomBytes(1224) }],
        });
        if (filed.status !== 'ok') throw new Error(filed.status);
        await purged(file.id);
        expect(await db.$count(driveObjectDeletions)).toBe(1);
        expect(await storeDeletes()).toEqual([]);
        expect(await listed()).toEqual([from.objectId]);
        const item = async () => (await db.select().from(driveReportItems))[0]!;
        expect(await item()).toMatchObject({ contentSuite: 4, contentRoot: from.root });
        await reports.resolveReport(filed.report.id, operator.userId, {
            status: 'dismissed',
            hold: false,
        });
        // What the report kept of the file is let go of with it.
        expect((await item()).contentRoot).toBeNull();
        expect(await storeDeletes()).toEqual([from.objectId]);
        expect(await listed()).toEqual([]);
    });
});
