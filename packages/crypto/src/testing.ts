import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity } from './account/identity';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type SessionHooks,
} from './session';
import { chunkHash, contentRoot } from './drive/content-root';
import {
    encryptSignedChunk,
    encryptSignedThumbnail,
    SIGNED_CONTENT_SUITE,
} from './drive/content-v4';
import { CHUNK_SIZE, CHUNK_TAG_BYTES, chunkCount, contentLength, openNodeKey } from './drive/drive';
import { sealVersionRecord, type StoredContent } from './drive/stored-content';
import type { FileAddress } from './drive/stored-pieces';
import { createWorkspaceGrant, openWorkspaceKey } from './drive/workspace';
import { encryptKey } from './primitives/aead';
import { decode, encode, wrappingKey } from './primitives/keys';
import { accountKeyContext, ENVELOPE_VERSION } from './protocol';

/* The seal of the photo index, for a test to make a damaged or a foreign one. */
export { openPhotoIndex, sealPhotoIndex } from './drive/photo-index-seal';

/*
 * For tests only: a new account's envelope over `root`, sealed under the export key of a password
 * registered outside a session, such as one longer than a new password may be.
 */
export async function sealedAccountKey(root: Uint8Array, userId: string, exportKey: string) {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const key = await wrappingKey(exportKey, salt);
    return {
        envelopeVersion: ENVELOPE_VERSION as typeof ENVELOPE_VERSION,
        keyVersion: 1,
        credentialVersion: 1,
        wrappingSalt: encode(salt),
        wrappingNonce: encode(nonce),
        encryptedKey: encode(await encryptKey(root, key, nonce, accountKeyContext(userId, 1, 1))),
    };
}

export const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
};
/*
 * A whole file in suite 4, as its writer's device stores it and the server has it: for the tests of whatever reads
 * one. No client makes such a file yet.
 */
export async function signedFile(
    at: { workspaceId: string; nodeId: string; versionId: string; objectId: string },
    nodeKey: Uint8Array,
    plaintext: Uint8Array,
    thumbnail?: Uint8Array,
) {
    const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
    const { workspaceId, objectId } = at;
    const [contentKey, contentNonce] = [random(32), random(16)];
    const thumbnailBytes = thumbnail?.length ?? 0;
    const plaintextSize = plaintext.length;
    const length = contentLength(SIGNED_CONTENT_SUITE, plaintextSize, thumbnailBytes);
    const count = chunkCount(length);
    const padded = new Uint8Array(length);
    padded.set(plaintext);
    const chunks: Uint8Array[] = [];
    for (let index = 0; index < count; index++) {
        const some = padded.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
        const ctx = { workspaceId, objectId, index, chunkCount: count, plaintextSize };
        chunks.push(
            await encryptSignedChunk(some, contentKey, contentNonce, { ...ctx, thumbnailBytes }),
        );
    }
    const trailer =
        thumbnail &&
        (await encryptSignedThumbnail(thumbnail, contentKey, contentNonce, {
            workspaceId,
            objectId,
            plaintextSize,
        }));
    if (trailer) chunks.push(concat(chunks.pop()!, trailer.sealed));
    const object = concat(...chunks);
    const hashes = concat(...(await Promise.all(chunks.map((chunk) => chunkHash(chunk)))));
    const root = await contentRoot({ objectId, contentNonce, objectBytes: object.length }, hashes);
    const content: StoredContent = {
        workspaceId,
        objectId,
        contentNonce,
        suite: SIGNED_CONTENT_SUITE,
        contentKey,
        plaintextSize,
        thumbnailBytes,
        thumbnailHash: trailer?.hash ?? null,
    };
    return {
        content,
        object,
        chunks,
        hashes: encode(hashes),
        root,
        envelope: encode(await sealVersionRecord(content, nodeKey, at)),
        /* The file with a record that says something else of it, sealed as its own is. */
        withRecord: async (said: Partial<StoredContent>) => ({
            envelope: encode(await sealVersionRecord({ ...content, ...said }, nodeKey, at)),
        }),
        /* Where it is, cut behind these numbers of chunks: `cut(2, 3)` is pieces of 2, 3 and whatever is left. */
        cut(...sizes: number[]): Extract<FileAddress, { pieces: unknown }> {
            const sealed = CHUNK_SIZE + CHUNK_TAG_BYTES;
            const ends = sizes.map(
                (_, at) => sizes.slice(0, at + 1).reduce((a, b) => a + b) * sealed,
            );
            return {
                pieces: [0, ...ends].map((from, piece) => ({
                    url: `https://store/${objectId}/${piece}`,
                    from: String(from),
                    bytes: String((ends[piece] ?? object.length) - from),
                })),
            };
        },
    };
}
export type SignedFile = Awaited<ReturnType<typeof signedFile>>;
/* The same bytes but for one. */
export const withAChange = (bytes: Uint8Array, at: number) => {
    const out = bytes.slice();
    out[at]! ^= 1;
    return out;
};

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [USER, WS, FOLDER, FILE, VERSION] = [1, 2, 3, 4, 5].map(uuid) as [
    string,
    string,
    string,
    string,
    string,
];
/* The worker's session with a folder of one file open, whose versions `make` stores. */
export async function sessionOfFiles() {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: USER,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const grant = await createWorkspaceGrant(root, USER, WS, 1);
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends keyof CryptoRequests>(
        operation: K,
        input: CryptoRequests[K],
        hooks?: SessionHooks,
    ) =>
        session.handle(
            { id: ++id, operation, input } as Parameters<typeof session.handle>[0],
            hooks,
        ) as Promise<CryptoResults[K]>;
    const identity = await createIdentity(root, USER);
    const unlock = async () => {
        await call('restore', { deviceKey, bundle });
        await call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant });
        await call('identityOpen', { userId: USER, identity });
    };
    await unlock();
    const node = (which: string, kind: 'folder' | 'file', parentId: string) => ({
        id: which,
        kind,
        parentId,
        parentKeyEpoch: 1,
        keyEpoch: 1,
        metadata: { name: kind, mime: null, size: null, modified: null },
    });
    const { nodes } = await call('driveCreateNodes', {
        workspaceId: WS,
        nodes: [node(FOLDER, 'folder', WS), node(FILE, 'file', FOLDER)],
    });
    const keyOf = (at: number, nodeId: string, parentId: string, parentKey: Uint8Array) =>
        openNodeKey(decode(nodes[at]!.keyEnvelope, 72), parentKey, {
            workspaceId: WS,
            nodeId,
            parentId,
            parentKeyEpoch: 1,
            keyEpoch: 1,
        });
    const folderKey = await keyOf(0, FOLDER, WS, await openWorkspaceKey(root, USER, grant));
    const fileKey = await keyOf(1, FILE, FOLDER, folderKey);

    const make = (size: number, thumbnail?: Uint8Array, objectId = uuid(6)) =>
        signedFile(
            { workspaceId: WS, nodeId: FILE, versionId: VERSION, objectId },
            fileKey,
            Uint8Array.from({ length: size }, (_, at) => (at * 31) & 0xff),
            thumbnail,
        );
    const at = (file: SignedFile) => ({
        workspaceId: WS,
        nodeId: FILE,
        version: {
            id: VERSION,
            objectId: file.content.objectId,
            contentKeyEnvelope: file.envelope,
            contentSuite: 4,
            contentRoot: file.root,
            plaintextSize: null,
        },
        contentNonce: encode(file.content.contentNonce),
    });
    /* The file as its row names it, for a key change. */
    const row = { id: FILE, parentId: FOLDER, parentKeyEpoch: 1, keyEpoch: 1, metadataVersion: 1 };
    /* The session ended, and the same device and folder opened again in it. */
    const again = async () => {
        session.reset();
        await unlock();
        const folder = { ...row, ...nodes[0]!, id: FOLDER, parentId: WS };
        await call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [folder, { ...row, ...nodes[1]! }],
        });
    };
    return { call, again, make, at, row: { ...row, ...nodes[1]! }, userId: USER };
}
