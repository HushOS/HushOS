import { randomBytes, randomUUID } from 'node:crypto';
import { openSignedVersion, sealSignedVersion } from '@hushos/crypto/content-v4';
import {
    generateKey,
    openMetadata,
    openNodeKey,
    openVersion,
    sealMetadata,
    sealVersion,
    wrapNodeKey,
} from '@hushos/crypto/drive';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/client';
import * as drive from '../src/drive';
import * as keptRepair from '../src/kept-repair';
import {
    driveNodes,
    driveObjects,
    driveReplacedKeys,
    driveReplacedParts,
    driveRotations,
    fileVersions,
    workspaceKeys,
} from '../src/schema';
import { createTestAccount, createTestIdentity } from './helpers';
import * as signed from './signed';

/*
 * A drive written and read with the real envelopes, for the tests of what is kept
 * (drive.kept.test.ts): an item opens here only if its key really leads up to the workspace's.
 */

export type Account = Awaited<ReturnType<typeof createTestAccount>>;
export type Item = { id: string; key: Uint8Array; epoch: number };

export const garbage = (length = 72) => randomBytes(length);
const bytes = (value: Uint8Array) => Buffer.from(value);

export async function account() {
    const made = await createTestAccount();
    await createTestIdentity(made.userId);
    return made;
}
export async function holdKey(workspaceId: string, userId: string) {
    await db.insert(workspaceKeys).values({
        workspaceId,
        userId,
        keyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
}

/* What a member's batch replaced of an item, and is kept (kept.ts, keepReplaced). */
export const partsOf = (nodeId: string) =>
    db.select().from(driveReplacedParts).where(eq(driveReplacedParts.nodeId, nodeId));
/* Another record in place of the one kept of an item, its name or a version's. */
export const putPart = (
    nodeId: string,
    kind: 'name' | 'version',
    part: Partial<typeof driveReplacedParts.$inferInsert>,
) =>
    db
        .update(driveReplacedParts)
        .set(part)
        .where(and(eq(driveReplacedParts.nodeId, nodeId), eq(driveReplacedParts.kind, kind)));
/* The keys kept with it gone, as they would be from a server that lost them. */
export const dropReplacedKeysOf = (nodeId: string) =>
    db.delete(driveReplacedKeys).where(eq(driveReplacedKeys.nodeId, nodeId));
/* The records of an item's versions as they are now. */
export async function recordRowsOf(nodeId: string) {
    const rows = await db
        .select({
            id: fileVersions.id,
            objectId: driveObjects.id,
            suite: driveObjects.contentSuite,
            envelope: fileVersions.contentKeyEnvelope,
        })
        .from(fileVersions)
        .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
        .where(and(eq(fileVersions.nodeId, nodeId), eq(fileVersions.status, 'ready')));
    return rows.map((row) => ({ ...row, envelope: row.envelope! }));
}
export async function rowOf(id: string) {
    const [row] = await db.select().from(driveNodes).where(eq(driveNodes.id, id));
    return row!;
}
/* A name nothing opens, with nothing of the one before kept; `carried`: a key change has taken it along, marked. */
export async function nameless(id: string, carried = false) {
    const row = eq(driveNodes.id, id);
    await db
        .update(driveNodes)
        .set({ metadataEnvelope: garbage(300) })
        .where(row);
    // By itself: writing the envelope clears the mark.
    if (carried) await db.update(driveNodes).set({ metadataUnopened: true }).where(row);
}

/* One workspace and its key, as the devices of `owner` see it. */
export function driveOf(workspaceId: string, owner: string) {
    const top = generateKey();

    async function envelopes(
        id: string,
        key: Uint8Array,
        epoch: number,
        parent: { id: string; key: Uint8Array; epoch: number },
        name: string,
    ) {
        return {
            keyEpoch: epoch,
            parentKeyEpoch: parent.epoch,
            keyEnvelope: await wrapped(id, key, epoch, parent),
            metadataEnvelope: await named(id, key, 1, name),
        };
    }
    async function wrapped(
        id: string,
        key: Uint8Array,
        epoch: number,
        parent: { id: string; key: Uint8Array; epoch: number },
    ) {
        return bytes(
            await wrapNodeKey(key, parent.key, {
                workspaceId,
                nodeId: id,
                parentId: parent.id,
                parentKeyEpoch: parent.epoch,
                keyEpoch: epoch,
            }),
        );
    }
    async function named(id: string, key: Uint8Array, metadataVersion: number, name: string) {
        return bytes(
            await sealMetadata({ name, mime: null, size: null, modified: null }, key, {
                workspaceId,
                nodeId: id,
                metadataVersion,
            }),
        );
    }
    const nextEpoch = async () => (await drive.allocateKeyEpochs(workspaceId, 1))!.from;

    async function root(): Promise<Item> {
        const id = randomUUID();
        const key = generateKey();
        const epoch = await nextEpoch();
        const made = await signed.createRoot({
            workspaceId,
            userId: owner,
            id,
            envelopes: await envelopes(
                id,
                key,
                epoch,
                { id: workspaceId, key: top, epoch: 1 },
                'root',
            ),
        });
        if (made.status !== 'created') throw new Error(made.status);
        return { id, key, epoch };
    }
    async function folder(
        parent: Item,
        name = 'folder',
        by = owner,
        keyEpoch?: number,
    ): Promise<Item> {
        const id = randomUUID();
        const key = generateKey();
        const epoch = keyEpoch ?? (await nextEpoch());
        const made = await signed.createFolders({
            workspaceId,
            userId: by,
            folders: [
                {
                    id,
                    parentId: parent.id,
                    envelopes: await envelopes(id, key, epoch, parent, name),
                },
            ],
        });
        if (made.status !== 'created') throw new Error(made.status);
        return { id, key, epoch };
    }
    /* Begins an upload of a new file, or of a new version of `onto`, and returns how to finish it. */
    async function upload(
        input:
            | { into: Item; name?: string; moveOf?: drive.MoveOf; size?: bigint }
            /* `keyId`: the key the app names for it. */
            | {
                  onto: Item;
                  keyId?: Buffer;
                  /* A save in an editing session, and the session's own version it takes the place of. */
                  editSession?: { id: string; amends: string | null };
                  size?: bigint;
              },
        by = owner,
    ) {
        const existing = 'onto' in input;
        const item: Item = existing
            ? input.onto
            : { id: randomUUID(), key: generateKey(), epoch: await nextEpoch() };
        const objectId = randomUUID();
        const versionId = randomUUID();
        const size = input.size ?? 1_048_576n;
        const begun = await signed.beginUpload({
            workspaceId,
            userId: by,
            ...(!existing && input.moveOf && { moveOf: input.moveOf }),
            node: existing
                ? {
                      existing: true,
                      id: item.id,
                      keyEpoch: item.epoch,
                      expectedVersionId: (await rowOf(item.id)).currentVersionId,
                      editSession: input.editSession,
                  }
                : {
                      existing: false,
                      id: item.id,
                      parentId: input.into.id,
                      envelopes: await envelopes(
                          item.id,
                          item.key,
                          item.epoch,
                          input.into,
                          input.name ?? 'file',
                      ),
                  },
            version: {
                id: versionId,
                keyId: existing ? input.keyId : undefined,
                contentKeyEnvelope: bytes(
                    await sealVersion(
                        { contentKey: generateKey(), plaintextSize: 1000, thumbnailBytes: 0 },
                        item.key,
                        { workspaceId, nodeId: item.id, versionId, objectId, suite: 2 },
                    ),
                ),
            },
            object: {
                id: objectId,
                objectKey: `ws/${workspaceId}/${objectId}`,
                contentSuite: 2,
                chunkSize: 8 * 1024 * 1024,
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: size,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 3600_000),
        });
        if (begun.status !== 'ok') throw new Error(begun.status);
        return {
            item,
            uploadId: begun.uploadId,
            async finish() {
                await drive.startCompleting(workspaceId, begun.uploadId);
                const done = await drive.finishCompleting(workspaceId, begun.uploadId, size);
                if (done.status !== 'published') throw new Error(done.status);
                return item;
            },
        };
    }
    const file = async (into: Item, name = 'file', by = owner) =>
        (await upload({ into, name }, by)).finish();

    const numbered = async (item: Item, changeSeq: number | 'seen' | undefined) =>
        changeSeq === 'seen' ? (await rowOf(item.id)).changeSeq! : changeSeq;

    /* A move as a device makes it, `key` (the item's, unless said) wrapped under `to`'s. */
    async function move(
        item: Item,
        to: Item,
        by: string,
        options: {
            key?: Uint8Array;
            envelope?: Buffer;
            keyEpoch?: number | null;
            /* The item's change number, or 'seen': its present one. */
            changeSeq?: number | 'seen';
            sameKey?: boolean;
        } = {},
    ) {
        const keyEpoch = options.keyEpoch === undefined ? item.epoch : options.keyEpoch;
        return drive.moveNode({
            workspaceId,
            writer: by,
            nodeId: item.id,
            parentId: to.id,
            parentKeyEpoch: to.epoch,
            keyEnvelope:
                options.envelope ??
                (await wrapped(item.id, options.key ?? item.key, item.epoch, to)),
            ...(keyEpoch === null ? {} : { keyEpoch }),
            changeSeq: await numbered(item, options.changeSeq),
            sameKey: options.sameKey,
        });
    }
    async function rename(
        item: Item,
        by: string,
        to: string | Buffer,
        changeSeq?: number | 'seen',
        forms: signed.Forms = {},
    ) {
        const row = await rowOf(item.id);
        const input = {
            workspaceId,
            nodeId: item.id,
            userId: by,
            metadataVersion: row.metadataVersion,
            keyEpoch: item.epoch,
            metadataEnvelope:
                typeof to === 'string'
                    ? await named(item.id, item.key, row.metadataVersion + 1, to)
                    : to,
            changeSeq: await numbered(item, changeSeq),
        };
        return signed.renameNode(input, forms);
    }

    /* The whole of what is kept, as the owner's device reads it. */
    async function kept(by = owner) {
        const items: Awaited<ReturnType<typeof page>>['items'] = [];
        const steps: Awaited<ReturnType<typeof page>>['steps'] = [];
        for (let after: string | undefined; ;) {
            const next = await page(after, by);
            items.push(...next.items);
            steps.push(...next.steps);
            if (!next.nextCursor) return { items, steps };
            after = next.nextCursor;
        }
    }
    async function page(after: string | undefined, by: string) {
        const next = await keptRepair.listKept({ workspaceId, userId: by, after });
        if (next.status !== 'ok') throw new Error(next.status);
        return next;
    }
    /*
     * Every key of `id` the kept rows open, from the workspace's key alone: no live row is read, so
     * a folder on the way may be gone. From the top down, until nothing more opens: steps can lead
     * round in a circle.
     */
    async function keptKeys(id: string, by = owner) {
        const { items, steps } = await kept(by);
        return keysFrom(items.find((entry) => entry.node.id === id)?.keys ?? [], steps);
    }
    type Wrap = {
        node_id: string;
        key_epoch: number;
        key_envelope: Buffer;
        parent_id: string | null;
        parent_key_epoch: number;
    };
    async function keysFrom(wraps: readonly Wrap[], steps: readonly Wrap[]) {
        const opened = new Map<string, Uint8Array[]>();
        const under = (wrap: Wrap) =>
            wrap.parent_id === null
                ? [top]
                : (opened.get(`${wrap.parent_id}:${wrap.parent_key_epoch}`) ?? []);
        const open = async (wrap: Wrap) => {
            for (const parent of under(wrap)) {
                const key = await openNodeKey(wrap.key_envelope, parent, {
                    workspaceId,
                    nodeId: wrap.node_id,
                    parentId: wrap.parent_id ?? workspaceId,
                    parentKeyEpoch: wrap.parent_key_epoch,
                    keyEpoch: wrap.key_epoch,
                }).catch(() => null);
                if (key) return key;
            }
            return null;
        };
        let left: Wrap[] = [...steps];
        for (let before = -1; before !== left.length;) {
            before = left.length;
            const still: Wrap[] = [];
            for (const step of left) {
                const key = await open(step);
                const at = `${step.node_id}:${step.key_epoch}`;
                if (key) opened.set(at, [...(opened.get(at) ?? []), key]);
                else still.push(step);
            }
            left = still;
        }
        const keys: Uint8Array[] = [];
        for (const wrap of wraps) {
            const key = await open(wrap);
            if (key) keys.push(key);
        }
        return keys;
    }
    /* What a member's batch replaced of these items, or of all of a first page. */
    async function replaced(items?: string[], by = owner) {
        const page = await keptRepair.listReplaced({ workspaceId, userId: by, items });
        if (page.status !== 'ok') throw new Error(page.status);
        return page;
    }
    /* A replaced record opened with the keys that came with it: a name, or a version's sizes and key. */
    async function openPart(
        id: string,
        part: { metadata_version: number | null; envelope: Buffer },
    ) {
        const page = await replaced([id]);
        const item = page.items[0]!;
        const keys = await keysFrom(item.replaced.keys, page.replacedSteps);
        for (const key of keys) {
            if (part.metadata_version !== null) {
                const found = await name(part.envelope, id, part.metadata_version, key);
                if (found) return { name: found, record: null };
                continue;
            }
            const { version_id } = part as keptRepair.ReplacedPartRow;
            const now = item.versions.find((version) => version.id === version_id)!;
            const context = {
                workspaceId,
                nodeId: id,
                versionId: now.id,
                objectId: now.object_id,
                suite: now.content_suite,
            };
            const record = await openVersion(part.envelope, key, context).catch(() => null);
            if (record) return { name: null, record: { ...record, context } };
        }
        return null;
    }
    /* Whether one of `keys` is `key`. */
    const among = (keys: Uint8Array[], key: Uint8Array) =>
        keys.some((entry) => bytes(entry).equals(bytes(key)));

    /* An item's present key under `parentKey`, or null. */
    async function opens(id: string, parentKey: Uint8Array) {
        const row = await rowOf(id);
        return openNodeKey(row.keyEnvelope!, parentKey, {
            workspaceId,
            nodeId: id,
            parentId: row.parentId!,
            parentKeyEpoch: row.parentKeyEpoch,
            keyEpoch: row.keyEpoch,
        }).catch(() => null);
    }
    /* A kept key under its folder's `parentKey`, or null. */
    const keyUnder = (row: keptRepair.KeptKeyRow, parentKey: Uint8Array) =>
        openNodeKey(row.key_envelope, parentKey, {
            workspaceId,
            nodeId: row.node_id,
            parentId: row.parent_id,
            parentKeyEpoch: row.parent_key_epoch,
            keyEpoch: row.key_epoch,
        }).catch(() => null);
    async function name(envelope: Buffer, id: string, version: number, key: Uint8Array) {
        return openMetadata(envelope, key, {
            workspaceId,
            nodeId: id,
            metadataVersion: version,
        }).then(
            (metadata) => metadata.name,
            () => null,
        );
    }
    /* The file's newest version opened under `key`, or null. */
    async function opened(id: string, key: Uint8Array) {
        const [row] = await db
            .select({
                versionId: fileVersions.id,
                objectId: fileVersions.objectId,
                envelope: fileVersions.contentKeyEnvelope,
                suite: driveObjects.contentSuite,
            })
            .from(driveNodes)
            .innerJoin(fileVersions, eq(fileVersions.id, driveNodes.currentVersionId))
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(eq(driveNodes.id, id));
        if (!row) return null;
        const context = {
            workspaceId,
            nodeId: id,
            versionId: row.versionId,
            objectId: row.objectId!,
            suite: row.suite,
        };
        const opening: Promise<
            Awaited<ReturnType<typeof openVersion>> & { thumbnailHash?: Uint8Array | null }
        > =
            row.suite === 4
                ? openSignedVersion(row.envelope!, key, context)
                : openVersion(row.envelope!, key, context);
        const record = await opening.catch(() => null);
        return record && { ...record, context };
    }
    const version = async (id: string, key: Uint8Array) =>
        (await opened(id, key))?.plaintextSize ?? null;
    /* An item's one version, if it is a file, sealed again under `key`. */
    async function resealed(item: Item, key: Uint8Array) {
        const found = await opened(item.id, item.key);
        if (!found) return [];
        const { contentKey, plaintextSize, thumbnailBytes, thumbnailHash = null, context } = found;
        const record = { contentKey, plaintextSize: plaintextSize!, thumbnailBytes };
        const envelope =
            context.suite === 4
                ? await sealSignedVersion({ ...record, thumbnailHash }, key, context)
                : await sealVersion(record, key, context);
        return [
            {
                id: context.versionId,
                contentKeyEnvelope: bytes(envelope),
            },
        ];
    }
    async function confirm(id: string, changeSeq: number, by = owner) {
        const done = await keptRepair.confirmKept({
            workspaceId,
            userId: by,
            items: [{ id, changeSeq }],
        });
        if (done.status !== 'ok') return done.status;
        const result = done.results[0]!;
        return result.status === 'confirmed' ? 'confirmed' : result.reason;
    }
    return {
        workspaceId,
        workspaceKey: top,
        owner,
        /* The workspace's key. */
        top,
        root,
        folder,
        upload,
        file,
        move,
        rename,
        wrapped,
        named,
        kept,
        keptKeys,
        keysFrom,
        replaced,
        openPart,
        among,
        opens,
        keyUnder,
        name,
        version,
        resealed,
        confirm,
    };
}

/* The ten minutes in which a change that puts something back is the managers' are over. */
export const repairPassed = () =>
    db.update(driveRotations).set({ repairUntil: new Date(Date.now() - 1000) });
