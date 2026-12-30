import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    addLinkInput,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    onVersion3,
    replacedVersion3,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import { onSigningVersion3, penV1, penV2, type Pen } from '../test/writing';
import * as links from './add-links';
import { db } from './client';
import * as drive from './drive';
import {
    checkRecords,
    keepSignatures,
    signingIdentity,
    UpgradedIdentityError,
} from './record-signatures';
import { restoreAsNew } from './restore';
import { driveNodes, driveSignatureBatches, driveSignatureHalves, fileVersions } from './schema';
import * as sent from './sent-files';
import { metadataSigned } from './signatures';
import { takeInSentFile } from './take-in';

/*
 * Every way a name or a version comes into a drive, by an account on version 3 keys: it takes version 2 with
 * both halves and stores the lattice one beside the record, takes version 1 from nobody who has those keys, and
 * version 2 from nobody who hasn't (docs/identity-v3-design.md 4). Every signature here is a real one.
 */
const MB = 1n << 20n;
type Folder = { id: string; keyEpoch: number };
type Owner = { userId: string; workspaceId: string };
let owner: Owner;

beforeEach(resetDatabase);
afterAll(closeDatabase);

const epoch = async () => (await drive.allocateKeyEpochs(owner.workspaceId, 1))!.from;
/* Whoever writes now, by the keys the account has. */
let pen: () => Pen;

/* A drive whose owner is on version `version`, still without a root. */
async function driveOn(version: 2 | 3) {
    owner = await createTestAccount({ quotaBytes: 100n << 30n });
    await createTestIdentity(owner.userId);
    await holdOwnWorkspace(owner);
    pen = () => penV1(owner.userId);
    if (version === 3) {
        await onSigningVersion3(owner.userId);
        pen = () => penV2(owner.userId);
    }
}

async function sealed(by: Pen, nodeId: string, kind: 'folder' | 'file', parent: number) {
    const metadataEnvelope = randomBytes(100);
    const statement = { workspaceId: owner.workspaceId, nodeId, kind, metadataVersion: 1 };
    return {
        keyEpoch: await epoch(),
        parentKeyEpoch: parent,
        keyEnvelope: randomBytes(72),
        metadataEnvelope,
        metadataSignature: await by.name(statement, metadataEnvelope),
    };
}
async function record(by: Pen, nodeId: string, objectId: string, versionId: string = randomUUID()) {
    const contentKeyEnvelope = randomBytes(84);
    const at = { workspaceId: owner.workspaceId, nodeId, versionId, objectId, contentSuite: 3 };
    return {
        id: versionId,
        contentKeyEnvelope,
        signature: await by.version(at, contentKeyEnvelope),
        keyId: null,
    };
}
const mine = () => ({ workspaceId: owner.workspaceId, userId: owner.userId });

async function root(by: Pen, id: string = randomUUID()) {
    const envelopes = await sealed(by, id, 'folder', 1);
    return drive.createRoot({ ...mine(), id, envelopes, halves: await by.halves() });
}
async function folders(by: Pen, parent: Folder, count = 1) {
    const made = [];
    for (let at = 0; at < count; at++) {
        const id = randomUUID();
        made.push({
            id,
            parentId: parent.id,
            envelopes: await sealed(by, id, 'folder', parent.keyEpoch),
        });
    }
    return drive.createFolders({ ...mine(), folders: made, halves: await by.halves() });
}
async function begin(by: Pen, node: { in: Folder } | { of: drive.NodeRow }) {
    const objectId = randomUUID();
    const id = 'of' in node ? node.of.id : randomUUID();
    return drive.beginUpload({
        ...mine(),
        node:
            'of' in node
                ? {
                      existing: true,
                      id,
                      keyEpoch: node.of.keyEpoch,
                      expectedVersionId: node.of.currentVersionId,
                  }
                : {
                      existing: false,
                      id,
                      parentId: node.in.id,
                      envelopes: await sealed(by, id, 'file', node.in.keyEpoch),
                  },
        version: await record(by, id, objectId),
        object: {
            id: objectId,
            objectKey: `ws/${owner.workspaceId}/${objectId}`,
            contentSuite: 3,
            chunkSize: 8 << 20,
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: 4096n,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
        halves: await by.halves(),
    });
}
const ok = <T extends { status: string }, S extends T['status']>(result: T, status: S) => {
    if (result.status !== status) throw new Error(result.status);
    return result as Extract<T, { status: S }>;
};
async function publish(uploadId: string) {
    ok(await drive.startCompleting(owner.workspaceId, uploadId), 'ok');
    return ok(await drive.finishCompleting(owner.workspaceId, uploadId, 4096n), 'published').node;
}
const file = async (parent: Folder) =>
    publish(ok(await begin(pen(), { in: parent }), 'ok').uploadId);
const top = async (): Promise<Folder> => ok(await root(pen()), 'created').root;

/* An upload whose bytes are there, but whose folder's key (or its file's own) changed on the way. */
async function lateUpload(node: { in: Folder } | { of: drive.NodeRow }) {
    const { uploadId } = ok(await begin(pen(), node), 'ok');
    await db
        .update(driveNodes)
        .set({ keyEpoch: sql`${driveNodes.keyEpoch} + 1` })
        .where(eq(driveNodes.id, 'of' in node ? node.of.id : node.in.id));
    ok(await drive.startCompleting(owner.workspaceId, uploadId), 'ok');
    ok(await drive.finishCompleting(owner.workspaceId, uploadId, 4096n), 'conflicted');
    const { rows } = await db.execute<{ version_id: string; object_id: string }>(
        sql`select version_id, object_id from drive_uploads where id = ${uploadId}`,
    );
    return { uploadId, versionId: rows[0]!.version_id, objectId: rows[0]!.object_id };
}
/* Attached as a new file in `parent`, under the key the folder has by then. */
async function attachBeside(
    by: Pen,
    { uploadId, versionId, objectId }: Awaited<ReturnType<typeof lateUpload>>,
    parent: Folder,
    { id = randomUUID() as string, parentKeyEpoch = parent.keyEpoch + 1 } = {},
) {
    const { contentKeyEnvelope, signature } = await record(by, id, objectId, versionId);
    return drive.attachUpload(owner.workspaceId, uploadId, {
        mode: 'sibling',
        userId: owner.userId,
        contentKeyEnvelope,
        versionSignature: signature,
        node: { id, parentId: parent.id, ...(await sealed(by, id, 'file', parentKeyEpoch)) },
        halves: await by.halves(),
    });
}
/* The name an upload of a new file ends with, sealed again. */
async function endWithName(by: Pen, uploadId: string) {
    const { rows } = await db.execute<{ node_id: string; key_epoch: number }>(
        sql`select node_id, key_epoch from drive_uploads where id = ${uploadId}`,
    );
    const metadataEnvelope = randomBytes(100);
    const statement = {
        workspaceId: owner.workspaceId,
        nodeId: rows[0]!.node_id,
        kind: 'file' as const,
        metadataVersion: 2,
    };
    const name = {
        metadataVersion: 1,
        keyEpoch: Number(rows[0]!.key_epoch),
        metadataEnvelope,
        metadataSignature: await by.name(statement, metadataEnvelope),
    };
    const { workspaceId, userId } = owner;
    const sending = await by.halves();
    return drive.startCompleting(workspaceId, uploadId, userId, name, undefined, sending);
}

/*
 * The writes, each up to the one that is asked about: `at` says what it takes to get there and gives the write
 * itself, for whichever pen it is signed with; `signs` is how many records that one stores.
 */
const WRITES: Record<
    string,
    { signs: number; at: () => Promise<(by: Pen) => Promise<{ status: string }>> }
> = {
    'the first folder of a drive': { signs: 1, at: async () => (by) => root(by) },
    'a batch of folders': {
        signs: 3,
        at: async () => {
            const parent = await top();
            return (by) => folders(by, parent, 3);
        },
    },
    'a new name': {
        signs: 1,
        at: async () => {
            const { id, keyEpoch } = await top();
            const metadataEnvelope = randomBytes(100);
            const statement = {
                workspaceId: owner.workspaceId,
                nodeId: id,
                kind: 'folder' as const,
                metadataVersion: 2,
            };
            return async (by) =>
                drive.renameNode({
                    ...mine(),
                    nodeId: id,
                    metadataVersion: 1,
                    keyEpoch,
                    metadataEnvelope,
                    metadataSignature: await by.name(statement, metadataEnvelope),
                    halves: await by.halves(),
                });
        },
    },
    'an upload begun': {
        signs: 2,
        at: async () => {
            const parent = await top();
            return (by) => begin(by, { in: parent });
        },
    },
    'the name an upload ends with': {
        signs: 1,
        at: async () => {
            const { uploadId } = ok(await begin(pen(), { in: await top() }), 'ok');
            return (by) => endWithName(by, uploadId);
        },
    },
    'an upload attached beside': {
        signs: 2,
        at: async () => {
            const parent = await top();
            const late = await lateUpload({ in: parent });
            return (by) => attachBeside(by, late, parent);
        },
    },
    'an upload attached to its file': {
        signs: 1,
        at: async () => {
            const of = await file(await top());
            const { uploadId, versionId, objectId } = await lateUpload({ of });
            return async (by) => {
                const mine = await record(by, of.id, objectId, versionId);
                return drive.attachUpload(owner.workspaceId, uploadId, {
                    mode: 'same-node',
                    userId: owner.userId,
                    keyEpoch: of.keyEpoch + 1,
                    contentKeyEnvelope: mine.contentKeyEnvelope,
                    versionSignature: mine.signature,
                    halves: await by.halves(),
                });
            };
        },
    },
    'a copy': {
        signs: 2,
        at: async () => {
            const parent = await top();
            const source = await file(parent);
            const [from] = await db
                .select()
                .from(fileVersions)
                .where(eq(fileVersions.id, source.currentVersionId!));
            return async (by) => {
                const id = randomUUID();
                return drive.copyFile({
                    ...mine(),
                    sourceNodeId: source.id,
                    sourceVersionId: from!.id,
                    node: {
                        id,
                        parentId: parent.id,
                        envelopes: await sealed(by, id, 'file', parent.keyEpoch),
                    },
                    version: await record(by, id, from!.objectId!),
                    halves: await by.halves(),
                });
            };
        },
    },
    'an earlier version restored': {
        signs: 1,
        at: async () => {
            const first = await file(await top());
            const [past] = await db
                .select()
                .from(fileVersions)
                .where(eq(fileVersions.id, first.currentVersionId!));
            const now = await publish(ok(await begin(pen(), { of: first }), 'ok').uploadId);
            return async (by) =>
                restoreAsNew({
                    ...mine(),
                    nodeId: now.id,
                    keyEnvelope: now.keyEnvelope!,
                    fromVersionId: past!.id,
                    expectedVersionId: now.currentVersionId!,
                    version: await record(by, now.id, past!.objectId!),
                    halves: await by.halves(),
                });
        },
    },
};
/* As the others, but signed as saved: whoever sent it isn't known. */
const takenIn = async () => {
    const parent = await top();
    const link = addLinkInput({ ...mine(), nodeId: parent.id, makerUserId: owner.userId });
    ok(await links.createAddLink(link), 'ok');
    const input = sentFileInput(link, { size: MB });
    ok(await sent.beginSentFile(input), 'ok');
    const { row } = ok(
        await sent.startReceiving(input.visit, input.id, input.object.id, input.box),
        'ok',
    );
    ok(await sent.finishReceiving(row, MB), 'received');
    const audience = drive.audienceDigest((await drive.audienceOf(owner.workspaceId, parent.id))!);
    return async (by: Pen) => {
        const id = randomUUID();
        return takeInSentFile({
            ...mine(),
            linkId: input.visit.linkId,
            sentId: input.id,
            audience,
            node: {
                id,
                parentId: parent.id,
                envelopes: await sealed(by, id, 'file', parent.keyEpoch),
            },
            version: await record(by, id, input.object.id),
            halves: await by.halves(),
        });
    };
};

const REFUSED = 'bad-signature';
const halves = async () => (await db.select().from(driveSignatureHalves)).length;
/* Everything a refused write might have changed. */
const stored = async () => {
    const { rows } = await db.execute<Record<string, unknown>>(
        sql`select (select coalesce(json_agg(n order by n.id), '[]') from drive_nodes n) as nodes,
                   (select coalesce(json_agg(v order by v.id), '[]') from file_versions v) as versions,
                   (select coalesce(json_agg(u order by u.id), '[]') from drive_uploads u) as uploads,
                   (select coalesce(json_agg(b order by b.id), '[]') from drive_signature_batches b) as batches,
                   (select coalesce(json_agg(h order by h.id), '[]') from drive_signature_halves h) as halves`,
    );
    return rows[0];
};
const { table, saved } = {
    table: [
        ...Object.entries(WRITES).map(([name, { signs, at }]) => [name, signs, at] as const),
        ['a file sent through a link and taken in', 2, takenIn] as const,
    ],
    saved: (name: string) => name.startsWith('a file sent'),
};
/* The pens of the present keys' version, and of the other one. */
const v1 = (name: string) => penV1(owner.userId, saved(name) ? 'saved' : 'ordinary');
const v2 = (name: string, more: { bring?: boolean; keyVersion?: number } = {}) =>
    penV2(owner.userId, { form: saved(name) ? 'saved' : 'written', ...more });

describe.each(table)('%s', (name, signs, at) => {
    test('is taken from version 3 keys with both halves, and the lattice ones are kept with it', async () => {
        await driveOn(3);
        const write = await at();
        const [before, batches] = [await halves(), await db.$count(driveSignatureBatches)];
        const by = v2(name);
        const result = await write(by);
        expect(['ok', 'created', 'published']).toContain(result.status);
        expect(await halves()).toBe(before + signs);
        // However many it wrote, they were signed together.
        expect(await db.$count(driveSignatureBatches)).toBe(batches + 1);
    });

    test('is refused in version 1 from version 3 keys, and says why', async () => {
        await driveOn(3);
        const write = await at();
        const before = await stored();
        await expect(write(v1(name))).rejects.toBeInstanceOf(UpgradedIdentityError);
        expect(await stored()).toEqual(before);
    });

    test('is refused without the lattice halves, or signed at a key version that is gone', async () => {
        await driveOn(3);
        const write = await at();
        const before = await stored();
        expect((await write(v2(name, { bring: false }))).status).toBe(REFUSED);
        expect((await write(v2(name, { keyVersion: 1 }))).status).toBe(REFUSED);
        expect(await stored()).toEqual(before);
    });

    test('is refused in version 2 from version 2 keys, whose writes stay as they were', async () => {
        await driveOn(2);
        const write = await at();
        const before = await stored();
        expect((await write(v2(name))).status).toBe(REFUSED);
        expect(await stored()).toEqual(before);
        expect(['ok', 'created', 'published']).toContain((await write(v1(name))).status);
        expect(await halves()).toBe(0);
    });
});

describe('a write whose signatures hold and that is refused for something else keeps no half', () => {
    test('an upload attached beside: the folder has another key by now, or the id is taken', async () => {
        await driveOn(3);
        const parent = await top();
        const late = await lateUpload({ in: parent });
        const before = await stored();
        const old = { parentKeyEpoch: parent.keyEpoch };
        expect((await attachBeside(pen(), late, parent, old)).status).toBe('stale');
        expect(await stored()).toEqual(before);
        const taken = { id: parent.id };
        expect((await attachBeside(pen(), late, parent, taken)).status).toBe('conflict');
        expect(await stored()).toEqual(before);
        // It can still be attached.
        expect((await attachBeside(pen(), late, parent)).status).toBe('published');
    });

    test('the name an upload ends with: it says as its writer’s own what was only saved', async () => {
        await driveOn(3);
        const saving = penV2(owner.userId, { form: 'saved' });
        const { uploadId } = ok(await begin(saving, { in: await top() }), 'ok');
        const before = await stored();
        expect((await endWithName(pen(), uploadId)).status).toBe(REFUSED);
        expect(await stored()).toEqual(before);
    });
});

test('a row keeps the signature with its head, and each half under the digest of the Ed25519 one', async () => {
    await driveOn(3);
    const by = penV2(owner.userId);
    const { id } = ok(await root(by), 'created').root;
    const [row] = await db.select().from(driveNodes).where(eq(driveNodes.id, id));
    // Version 2, written, by an account, nothing held, key version 2, no origin.
    expect(row!.metadataSignature!.subarray(0, 12).toString('hex')).toBe(
        '020101000000000200000000',
    );
    expect(row!.metadataSignature!.subarray(12)).toEqual(by.signed[0]!.ed25519);
    const [half] = await db.select().from(driveSignatureHalves);
    expect(half!.id).toEqual(createHash('sha256').update(by.signed[0]!.ed25519).digest());
});

test('what an account began in version 1 before its upgrade is still finished after it', async () => {
    await driveOn(2);
    const { uploadId } = ok(await begin(pen(), { in: await top() }), 'ok');
    await onSigningVersion3(owner.userId);
    const node = await publish(uploadId);
    expect(node.currentVersion?.signature).toHaveLength(64);
});

/* As a family's folder is made (groups.ts): its request goes again as the very same bytes after an upgrade. */
test('a family folder signed just before the upgrade lands after it, and nobody else’s in version 1', async () => {
    const make = async (listKey?: Buffer) => {
        const [by, id] = [penV1(owner.userId), randomUUID()];
        const input = { ...mine(), id, envelopes: await sealed(by, id, 'folder', 1) };
        return db.transaction((tx) => drive.createRootIn(tx, { ...input, listKey }));
    };
    const present = async () =>
        (await db.transaction((tx) => signingIdentity(tx, owner.userId)))!.mlDsaPublicKey!;
    const refused = (listKey?: Buffer) =>
        expect(make(listKey)).rejects.toBeInstanceOf(UpgradedIdentityError);
    // One that began on version 3, or whose larger keys were replaced since, signed nothing just before.
    await driveOn(3);
    await refused(await present());
    await driveOn(2);
    const first = await present();
    await onVersion3(owner.userId);
    await replacedVersion3(owner.userId);
    await refused(first);
    await driveOn(2);
    const before = await present();
    await onVersion3(owner.userId);
    await refused();
    // Its member list is signed with the keys of now: so would the folder be.
    await refused(await present());
    expect((await make(before)).status).toBe('created');
});

test('a half that is sent again keeps one row, with its date renewed', async () => {
    await driveOn(3);
    const envelope = randomBytes(100);
    const statement = {
        workspaceId: owner.workspaceId,
        nodeId: randomUUID(),
        kind: 'file' as const,
        metadataVersion: 1,
    };
    const by = penV2(owner.userId);
    const signature = await by.name(statement, envelope);
    const sending = await by.halves();
    const send = () =>
        db.transaction(async (tx) => {
            const signed = {
                ...metadataSigned({ ...statement, metadataEnvelope: envelope }, signature),
                record: { record: 'metadata' as const, statement, envelope },
            };
            const checked = await checkRecords(tx, owner.userId, [signed], sending);
            return keepSignatures(tx, checked!);
        });
    const long = new Date(0);
    expect(await send()).toEqual([signature]);
    await db.update(driveSignatureHalves).set({ storedAt: long });
    await db.update(driveSignatureBatches).set({ storedAt: long });
    await send();
    for (const kept of [driveSignatureHalves, driveSignatureBatches]) {
        const rows = await db.select({ storedAt: kept.storedAt }).from(kept);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.storedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    }
});
