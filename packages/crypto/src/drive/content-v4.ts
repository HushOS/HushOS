import sodium from 'libsodium-wrappers';
import { CryptoError, UnknownSuiteError } from '../primitives/errors';
import { copyOf } from '../primitives/keys';
import { SIZES } from '../primitives/sizes';
import {
    CHUNK_SIZE,
    chunkCiphertextLength,
    chunkCount,
    chunkNonce,
    chunkPlaintextLength,
    CONTENT_SUITE,
    contentLength,
    id,
    KEY_BYTES,
    openEnvelopeBytes,
    seal,
    SIGNED_CONTENT_SUITE,
    THUMBNAIL_MAX_BYTES,
    thumbnailKey,
    trailerLength,
    type ContentKeyContext,
} from './drive';
import { CHUNK_HASH_BYTES, chunkHash, type CheckedHashes } from './content-root';

/*
 * Content suite 4 (docs/identity-v3-design.md 5 and 6): the layout and padding
 * of suite 3, for a file whose sealed bytes its writer signs (content-root.ts).
 * New in it: the version envelope holds the hash of the sealed thumbnail, so
 * that one can be checked by itself, and the size of a chunk, which each chunk
 * is bound to as well. 8 MiB is the only size anything here takes.
 *
 * What opens suites 1 to 3 (drive.ts) refuses it, as that would leave out the
 * check of the bytes. stored-content.ts opens a file of any suite.
 */
export { SIGNED_CONTENT_SUITE };

/* key || size (u64) || thumbnail length (u32) || sha256(sealed thumbnail) || chunk size (u32), big endian. */
const THUMBNAIL_AT = KEY_BYTES + 8;
const HASH_AT = THUMBNAIL_AT + 4;
const CHUNK_AT = HASH_AT + CHUNK_HASH_BYTES;
export const SIGNED_RECORD_BYTES = CHUNK_AT + 4;

export type SignedVersionRecord = {
    contentKey: Uint8Array;
    plaintextSize: number;
    thumbnailBytes: number;
    /* The hash of the thumbnail as it is stored; null for a file without one. */
    thumbnailHash: Uint8Array | null;
};
export type SignedVersionContext = Omit<ContentKeyContext, 'suite'>;

const encodeContext = (parts: unknown[]) => new TextEncoder().encode(JSON.stringify(parts));

/* The version envelope's associated data. What a key change compares and carries is sealed under it too. */
export function signedVersionContext(ctx: SignedVersionContext) {
    return encodeContext([
        'hushos/drive/content-key',
        SIGNED_CONTENT_SUITE,
        id(ctx.workspaceId, 'workspace id'),
        id(ctx.nodeId, 'node id'),
        id(ctx.versionId, 'version id'),
        id(ctx.objectId, 'object id'),
    ]);
}

/* What suite 4's chunks cover: suite 3's padding. */
export const signedContentLength = (plaintextSize: number, thumbnailBytes: number) =>
    contentLength(CONTENT_SUITE, plaintextSize, thumbnailBytes);

export async function sealSignedVersion(
    record: SignedVersionRecord,
    nodeKey: Uint8Array,
    ctx: SignedVersionContext,
) {
    const body = signedRecordBytes(record);
    try {
        return await seal(body, nodeKey, signedVersionContext(ctx));
    } finally {
        body.fill(0);
    }
}

/* What a version's envelope and a sent file's box (add-files.ts) hold of its bytes. */
export function signedRecordBytes(record: SignedVersionRecord) {
    if (record.contentKey.length !== KEY_BYTES) throw new CryptoError('Invalid content key.');
    signedContentLength(record.plaintextSize, record.thumbnailBytes);
    if (record.thumbnailHash?.length !== (record.thumbnailBytes ? CHUNK_HASH_BYTES : undefined))
        throw new CryptoError('Invalid thumbnail.');
    const body = new Uint8Array(SIGNED_RECORD_BYTES);
    const view = new DataView(body.buffer);
    body.set(record.contentKey);
    view.setBigUint64(KEY_BYTES, BigInt(record.plaintextSize));
    view.setUint32(THUMBNAIL_AT, record.thumbnailBytes);
    if (record.thumbnailHash) body.set(record.thumbnailHash, HASH_AT);
    view.setUint32(CHUNK_AT, CHUNK_SIZE);
    return body;
}

export async function openSignedVersion(
    envelope: Uint8Array,
    nodeKey: Uint8Array,
    ctx: SignedVersionContext,
): Promise<SignedVersionRecord> {
    if (envelope.length !== SIZES.versionEnvelopeV4)
        throw new CryptoError('This encrypted envelope is damaged.');
    const body = await openEnvelopeBytes(envelope, nodeKey, signedVersionContext(ctx));
    try {
        return readSignedRecord(body);
    } finally {
        body.fill(0);
    }
}

export function readSignedRecord(body: Uint8Array): SignedVersionRecord {
    if (body.length !== SIGNED_RECORD_BYTES) throw new CryptoError('Invalid version envelope.');
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const size = view.getBigUint64(KEY_BYTES);
    const thumbnailBytes = view.getUint32(THUMBNAIL_AT);
    const thumbnailHash = body.slice(HASH_AT, CHUNK_AT);
    if (view.getUint32(CHUNK_AT) !== CHUNK_SIZE) throw new UnknownSuiteError();
    if (
        size > BigInt(Number.MAX_SAFE_INTEGER) ||
        thumbnailBytes > THUMBNAIL_MAX_BYTES ||
        (thumbnailBytes === 0 && thumbnailHash.some((byte) => byte !== 0))
    )
        throw new CryptoError('Invalid version envelope.');
    return {
        contentKey: body.slice(0, KEY_BYTES),
        plaintextSize: Number(size),
        thumbnailBytes,
        thumbnailHash: thumbnailBytes ? thumbnailHash : null,
    };
}

export type SignedChunkContext = {
    workspaceId: string;
    objectId: string;
    index: number;
    chunkCount: number;
    plaintextSize: number;
    thumbnailBytes: number;
};

/* What the chunks cover, once the context agrees with itself, and the chunk's associated data. */
function chunkLayout(ctx: SignedChunkContext) {
    const length = signedContentLength(ctx.plaintextSize, ctx.thumbnailBytes);
    if (ctx.chunkCount !== chunkCount(length)) throw new CryptoError('Invalid chunk.');
    return {
        plain: chunkPlaintextLength(length, ctx.index),
        sealed: chunkCiphertextLength(length, ctx.index),
        aad: encodeContext([
            'hushos/drive/content',
            SIGNED_CONTENT_SUITE,
            id(ctx.workspaceId, 'workspace id'),
            id(ctx.objectId, 'object id'),
            ctx.index,
            ctx.chunkCount,
            ctx.plaintextSize,
            CHUNK_SIZE,
        ]),
    };
}

export async function encryptSignedChunk(
    plaintext: Uint8Array,
    contentKey: Uint8Array,
    contentNonce: Uint8Array,
    ctx: SignedChunkContext,
) {
    await sodium.ready;
    const { plain, aad } = chunkLayout(ctx);
    if (plaintext.length !== plain) throw new CryptoError('Invalid chunk.');
    return new Uint8Array(
        sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
            plaintext,
            aad,
            null,
            chunkNonce(contentNonce, ctx.index),
            contentKey,
        ),
    );
}

/* These aren't the bytes the file's writer stored: what the list says, whatever a key makes of them. */
export class ChangedChunkError extends CryptoError {}

/*
 * A chunk opened, once it is the one its writer stored: a part that isn't in
 * the checked list, whoever sealed it, is refused before it is decrypted. The
 * last one may come with the thumbnail behind it.
 *
 * The hash is awaited, and a caller may fill its buffer with the next part
 * meanwhile, so it is a copy that is hashed and opened. A caller that is done
 * with the part hands it over instead (`handOver`): the buffer moves here, and
 * 8 MB aren't held twice.
 */
export async function decryptSignedChunk(
    fetched: Uint8Array,
    hashes: CheckedHashes,
    contentKey: Uint8Array,
    contentNonce: Uint8Array,
    ctx: SignedChunkContext,
    { handOver = false }: { handOver?: boolean } = {},
) {
    const ciphertext = handOver ? movedFrom(fetched) : copyOf(fetched);
    if (!(await hashes.holds(ctx.index, ciphertext)))
        throw new ChangedChunkError('This file could not be decrypted. It may be damaged.');
    await sodium.ready;
    return unlistedChunk(ciphertext, contentKey, contentNonce, ctx);
}
/* The same bytes, no longer the caller's. */
export function movedFrom(bytes: Uint8Array) {
    const { buffer, byteLength } = bytes;
    // A view of something larger, or of memory that can't move.
    if (!(buffer instanceof ArrayBuffer) || byteLength !== buffer.byteLength) return copyOf(bytes);
    return structuredClone(bytes, { transfer: [buffer] });
}

/*
 * A chunk opened without the list, once libsodium is there: whether a record's key opens it is all it says, for
 * stored-file.ts, which shows none of it. Of what the file is worth it says nothing.
 */
export function unlistedChunk(
    ciphertext: Uint8Array,
    contentKey: Uint8Array,
    contentNonce: Uint8Array,
    ctx: SignedChunkContext,
) {
    try {
        const { sealed, aad } = chunkLayout(ctx);
        const last = ctx.index === ctx.chunkCount - 1;
        if (last ? ciphertext.length < sealed : ciphertext.length !== sealed)
            throw new CryptoError('Invalid chunk.');
        return new Uint8Array(
            sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
                null,
                ciphertext.subarray(0, sealed),
                aad,
                chunkNonce(contentNonce, ctx.index),
                contentKey,
            ),
        );
    } catch {
        throw new CryptoError('This file could not be decrypted. It may be damaged.');
    }
}

export type SignedThumbnailContext = {
    workspaceId: string;
    objectId: string;
    plaintextSize: number;
};

function thumbnailSeal(contentNonce: Uint8Array, ctx: SignedThumbnailContext, bytes: number) {
    return {
        aad: encodeContext([
            'hushos/drive/thumbnail',
            SIGNED_CONTENT_SUITE,
            id(ctx.workspaceId, 'workspace id'),
            id(ctx.objectId, 'object id'),
            bytes,
        ]),
        // One after the last chunk's.
        nonce: chunkNonce(contentNonce, chunkCount(signedContentLength(ctx.plaintextSize, bytes))),
    };
}

/* The trailer, and its hash for the version envelope. */
export async function encryptSignedThumbnail(
    webp: Uint8Array,
    contentKey: Uint8Array,
    contentNonce: Uint8Array,
    ctx: SignedThumbnailContext,
) {
    await sodium.ready;
    if (webp.length < 1) throw new CryptoError('Invalid thumbnail size.');
    const { aad, nonce } = thumbnailSeal(contentNonce, ctx, webp.length);
    const key = await thumbnailKey(contentKey);
    try {
        const sealed = new Uint8Array(
            sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(webp, aad, null, nonce, key),
        );
        return { sealed, hash: await chunkHash(sealed) };
    } finally {
        key.fill(0);
    }
}

/*
 * The thumbnail at the end of `fetched`, held to the hash in the version's
 * envelope before it is opened: whoever has the file's key could seal another.
 * A copy, as in decryptSignedChunk.
 */
export async function decryptSignedThumbnail(
    fetched: Uint8Array,
    version: SignedVersionRecord,
    contentNonce: Uint8Array,
    ctx: Omit<SignedThumbnailContext, 'plaintextSize'>,
) {
    const damaged = new CryptoError('This thumbnail could not be decrypted. It may be damaged.');
    const length = trailerLength(version.thumbnailBytes);
    if (!version.thumbnailHash || length === 0 || fetched.length < length) throw damaged;
    const sealed = copyOf(fetched.subarray(fetched.length - length));
    await sodium.ready;
    const found = await chunkHash(sealed);
    if (!found.every((byte, at) => byte === version.thumbnailHash![at])) throw damaged;
    const { aad, nonce } = thumbnailSeal(
        contentNonce,
        { ...ctx, plaintextSize: version.plaintextSize },
        version.thumbnailBytes,
    );
    const key = await thumbnailKey(version.contentKey);
    try {
        return new Uint8Array(
            sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sealed, aad, nonce, key),
        );
    } catch {
        throw damaged;
    } finally {
        key.fill(0);
    }
}
