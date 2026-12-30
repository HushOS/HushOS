import { randomBytes } from 'node:crypto';
import { contentRoot } from '@hushos/crypto/content-root';
import { CHUNK_SIZE, CHUNK_TAG_BYTES } from '@hushos/crypto/drive';
import * as drive from '../src/drive';
import { scopedId } from '../src/ids';
import type { SentParts } from '../src/upload-parts';
import { text } from './files-v4';
import { rowOf, type Item } from './kept-device';
import { onWire, penV2, sentOf } from './writing';

type Told = { with?: 'signature' | 'nothing'; root?: Buffer<ArrayBuffer>; keyVersion?: number };
export type Sending = Awaited<ReturnType<typeof sending>>;

/*
 * A file of `chunks` parts as a device on version 3 keys sends it in content suite 4: what it begins with, the hash of
 * each part and its signature over all of them. The hashes are random, unless `sealed` has those of real parts.
 */
export async function sending(
    workspaceId: string,
    by: string,
    to: { into: Item } | { onto: Item },
    {
        chunks = 1,
        moveOf,
        /* The hash of each part, where they are really sent. */
        sealed,
    }: {
        chunks?: number;
        moveOf?: drive.MoveOf;
        sealed?: { size: number; hashes: Buffer[]; contentNonce: Buffer };
    } = {},
) {
    const seeds = Array.from({ length: 3 }, () => randomBytes(16).toString('base64url'));
    const made = (['node', 'version', 'object'] as const).map((kind, at) =>
        scopedId(kind, workspaceId, seeds[at]!)!,
    ) as [string, string, string];
    const [, versionId, objectId] = made;
    const nodeId = 'onto' in to ? to.onto.id : made[0];
    const at = { workspaceId, nodeId };
    const contentNonce = sealed?.contentNonce ?? randomBytes(16);
    const size = sealed?.size ?? (chunks - 1) * (CHUNK_SIZE + CHUNK_TAG_BYTES) + 4096;
    const hashes = sealed?.hashes ?? Array.from({ length: chunks }, () => randomBytes(32));
    const root = Buffer.from(
        await contentRoot({ objectId, contentNonce, objectBytes: size }, Buffer.concat(hashes)),
        'base64url',
    );
    const contentKeyEnvelope = randomBytes(120);
    const metadataEnvelope = randomBytes(296);
    const keyEpoch =
        'onto' in to ? to.onto.epoch : (await drive.allocateKeyEpochs(workspaceId, 1))!.from;
    const names = {
        keyEpoch,
        parentKeyEpoch: 'into' in to ? to.into.epoch : 0,
        keyEnvelope: randomBytes(72),
        metadataEnvelope,
    };
    const expectedVersionId = 'onto' in to ? (await rowOf(nodeId)).currentVersionId : null;
    /* The version signed over `over`: the root of this file, unless a test says another. */
    const version = (pen: ReturnType<typeof penV2>, over = root) =>
        pen.version(
            { ...at, versionId, objectId, contentSuite: 4, contentRoot: over },
            contentKeyEnvelope,
        );
    const parts = (numbers: readonly number[]): SentParts['parts'] =>
        numbers.map((partNumber) => ({ partNumber, hash: hashes[partNumber - 1]! }));

    /* What begins it, with the hashes of these parts. */
    async function asked(
        numbers: readonly number[],
        told: Told & { hashes?: SentParts['parts'] } = {},
    ) {
        const pen = penV2(by, { keyVersion: told.keyVersion });
        const statement = { ...at, kind: 'file' as const, metadataVersion: 1 };
        const metadataSignature = await pen.name(statement, metadataEnvelope);
        const signature = told.with === 'signature' ? await version(pen, told.root) : null;
        const node =
            'onto' in to
                ? { existing: true as const, id: nodeId, keyEpoch, expectedVersionId }
                : {
                      existing: false as const,
                      id: nodeId,
                      parentId: to.into.id,
                      envelopes: { ...names, metadataSignature },
                  };
        return {
            workspaceId,
            userId: by,
            node,
            version: { id: versionId, contentKeyEnvelope, signature },
            halves: await pen.halves(),
            bytes: { parts: told.hashes ?? parts(numbers), check: 'off' as const },
            object: {
                id: objectId,
                objectKey: `ws/${workspaceId}/${objectId}`,
                contentSuite: 4,
                chunkSize: CHUNK_SIZE,
                chunkCount: chunks,
                contentNonce,
                ciphertextSize: BigInt(size),
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 24 * 3600_000),
            moveOf,
        } satisfies drive.UploadBegin;
    }

    return {
        nodeId,
        versionId,
        objectId,
        size: BigInt(size),
        hashes,
        root,
        contentKeyEnvelope,
        parts,
        /* What an address request has with the last hashes. */
        async signed(numbers: readonly number[], told: Told = {}): Promise<SentParts> {
            const pen = penV2(by, { keyVersion: told.keyVersion });
            const signature = await version(pen, told.root);
            return { parts: parts(numbers), signature, halves: await pen.halves() };
        },
        begin: async (...how: Parameters<typeof asked>) => drive.beginUpload(await asked(...how)),
        /*
         * The upload put in as a new file of `into`, because its folder or file got new keys while it was on its way:
         * signed again over the same bytes. For the repository, and as an app sends it.
         */
        async attached(into: Item, over = root) {
            const pen = penV2(by);
            const seed = randomBytes(16).toString('base64url');
            const id = scopedId('node', workspaceId, seed)!;
            const [envelope, metadata] = [randomBytes(120), randomBytes(296)];
            const its = { workspaceId, nodeId: id };
            const envelopes = {
                keyEpoch: (await drive.allocateKeyEpochs(workspaceId, 1))!.from,
                parentKeyEpoch: into.epoch,
                keyEnvelope: randomBytes(72),
                metadataEnvelope: metadata,
                metadataSignature: await pen.name(
                    { ...its, kind: 'file', metadataVersion: 1 },
                    metadata,
                ),
            };
            const versionSignature = await pen.version(
                { ...its, versionId, objectId, contentSuite: 4, contentRoot: over },
                envelope,
            );
            const halves = await pen.halves();
            return {
                input: {
                    mode: 'sibling' as const,
                    userId: by,
                    node: { id, parentId: into.id, ...envelopes },
                    contentKeyEnvelope: envelope,
                    versionSignature,
                    halves,
                },
                body: {
                    attach: {
                        mode: 'sibling' as const,
                        node: {
                            id,
                            idSeed: seed,
                            parentId: into.id,
                            keyEpoch: envelopes.keyEpoch,
                            parentKeyEpoch: envelopes.parentKeyEpoch,
                            keyEnvelope: text(envelopes.keyEnvelope),
                            metadataEnvelope: text(metadata),
                            metadataSignature: text(envelopes.metadataSignature),
                        },
                        contentKeyEnvelope: text(envelope),
                        versionSignature: text(versionSignature),
                    },
                    halves: onWire(sentOf(halves!)),
                },
            };
        },
        /* The same as an app sends it: a new file. */
        async body(...how: Parameters<typeof asked>) {
            const { node, version: record, object, bytes, halves } = await asked(...how);
            if (node.existing) throw new Error('Only a new file has a body here.');
            const { envelopes } = node;
            return {
                node: {
                    existing: false as const,
                    id: nodeId,
                    idSeed: seeds[0]!,
                    parentId: node.parentId,
                    keyEpoch: envelopes.keyEpoch,
                    parentKeyEpoch: envelopes.parentKeyEpoch,
                    keyEnvelope: text(envelopes.keyEnvelope),
                    metadataEnvelope: text(envelopes.metadataEnvelope),
                    metadataSignature: text(envelopes.metadataSignature),
                },
                versionId,
                versionIdSeed: seeds[1]!,
                objectId,
                objectIdSeed: seeds[2]!,
                contentKeyEnvelope: text(record.contentKeyEnvelope),
                contentNonce: text(contentNonce),
                contentSuite: 4,
                chunkCount: object.chunkCount,
                ciphertextSize: String(object.ciphertextSize),
                ...asBody({ parts: bytes.parts, signature: record.signature, halves }),
            };
        },
    };
}

/* Hashes and a signature as an app sends them. */
export const asBody = ({ parts, signature, halves }: SentParts) => ({
    parts: parts.map(({ partNumber, hash }) => ({ partNumber, sha256: text(hash) })),
    ...(signature && { versionSignature: text(signature) }),
    ...(halves && { halves: onWire(sentOf(halves)) }),
});
