import { CryptoError } from './errors';
import { copyOf, decode, encode } from './keys';
import { mlDsa87Sign, mlDsa87Verify } from './pq-v3';
import { count, statement, text } from './signatures';
import { IDENTITY_V3_SIGNATURE_CONTEXT } from './signatures-v3';

/*
 * One ML-DSA-87 signature over up to 256 records written together
 * (docs/identity-v3-design.md 4, "The form"):
 *
 *   leaf_i = sha256(0x00 || u16be(i) || sha256(statement_i))
 *   node   = sha256(0x01 || left || right), an odd one out goes up as it is
 *   signed = ["hushos/drive/sig/batch", 1, writer, count, root]
 *
 * A record keeps the count, its place and its path. Those fix how long the
 * path is and on which side each step goes, so a record has one proof only.
 */

/* Who signs a record: an account by its key version, or a link by its generation. The kinds are a closed list. */
export type Writer =
    | { kind: 'account'; userId: string; keyVersion: number }
    | { kind: 'link'; linkId: string; generation: number };

/* What a link signs in, whatever it signs (drive/link-writer.ts). */
export const LINK_WRITER_SIGNATURE_CONTEXT = 'hushos/drive/link-writer/v1';
/* What the kind signs its lattice half under, so that one kind's signature is never another's, under the same keys too. */
const CONTEXTS: Record<Writer['kind'], string> = {
    account: IDENTITY_V3_SIGNATURE_CONTEXT,
    link: LINK_WRITER_SIGNATURE_CONTEXT,
};
export const BATCH_MAX = 256;
const HASH = 32;

/* The writer as every statement names it. */
export function writerParts(writer: Writer) {
    if (writer.kind === 'account')
        return ['account', text(writer.userId, 'user id'), count(writer.keyVersion, 'key version')];
    if (writer.kind === 'link')
        return ['link', text(writer.linkId, 'link id'), count(writer.generation, 'generation')];
    throw new CryptoError('Invalid writer.');
}

/*
 * A writer as it is served: the text its statement holds, to the byte, so that
 * no two languages read one differently (`3.0` is a number to some and no
 * version to others). A kind this app doesn't know is null, and is never tried
 * as a person: HushOS has to be updated to say who it is. Anything else that
 * isn't a writer is refused.
 */
export function readWriter(served: string): Writer | null {
    let value: unknown;
    try {
        value = JSON.parse(served);
    } catch {
        throw new CryptoError('Invalid writer.');
    }
    if (!Array.isArray(value) || typeof value[0] !== 'string')
        throw new CryptoError('Invalid writer.');
    const [kind, id, version] = value as [string, unknown, unknown];
    if (!Object.hasOwn(CONTEXTS, kind)) return null;
    if (typeof id !== 'string' || typeof version !== 'number')
        throw new CryptoError('Invalid writer.');
    const writer: Writer =
        kind === 'account'
            ? { kind, userId: id, keyVersion: version }
            : { kind: 'link', linkId: id, generation: version };
    if (JSON.stringify(writerParts(writer)) !== served) throw new CryptoError('Invalid writer.');
    return writer;
}

/* Whether both name the same one. A writer that can't be named at all, a version of 0 say, is nobody's. */
export function sameWriter(one: Writer, other: Writer) {
    try {
        return JSON.stringify(writerParts(one)) === JSON.stringify(writerParts(other));
    } catch {
        return false;
    }
}

async function sha256(...parts: Uint8Array[]) {
    const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
    let at = 0;
    for (const part of parts) {
        whole.set(part, at);
        at += part.length;
    }
    return new Uint8Array(await crypto.subtle.digest('SHA-256', whole));
}
async function leaf(index: number, message: Uint8Array) {
    return sha256(Uint8Array.of(0, index >> 8, index & 0xff), await sha256(message));
}
const node = (left: Uint8Array, right: Uint8Array) => sha256(Uint8Array.of(1), left, right);

/* A record's place in a batch, and the hashes from its leaf up to the root, 32 bytes each. */
export type BatchPlace = { count: number; index: number; path: Uint8Array };

function checkCount(value: number) {
    if (!Number.isSafeInteger(value) || value < 1 || value > BATCH_MAX)
        throw new CryptoError('Invalid batch.');
    return value;
}

/* The root over `messages`, and the path of each. */
export async function batchTree(messages: readonly Uint8Array[]) {
    const size = checkCount(messages.length);
    const paths: Uint8Array[][] = messages.map(() => []);
    let row = await Promise.all(messages.map((message, index) => leaf(index, message)));
    for (let width = 1; row.length > 1; width *= 2) {
        for (const [index, path] of paths.entries()) {
            const beside = row[Math.floor(index / width) ^ 1];
            if (beside) path.push(beside);
        }
        const above: Uint8Array<ArrayBuffer>[] = [];
        for (let at = 0; at < row.length; at += 2)
            above.push(row[at + 1] ? await node(row[at]!, row[at + 1]!) : row[at]!);
        row = above;
    }
    return {
        root: row[0]!,
        places: paths.map((path, index): BatchPlace => {
            const joined = new Uint8Array(path.length * HASH);
            for (const [step, hash] of path.entries()) joined.set(hash, step * HASH);
            return { count: size, index, path: joined };
        }),
    };
}

/* The root a record's place leads to; null for a place no batch has, or a path of another length. */
export async function batchRoot(message: Uint8Array, place: BatchPlace) {
    const { count: size, index: first } = place;
    if (!Number.isSafeInteger(size) || size < 1 || size > BATCH_MAX) return null;
    if (!Number.isSafeInteger(first) || first < 0 || first >= size) return null;
    const path = copyOf(place.path);
    let hash = await leaf(first, message);
    let at = 0;
    for (let index = first, width = size; width > 1; index >>= 1, width = (width + 1) >> 1) {
        // The odd one out has nobody beside it, and goes up as it is.
        if ((index ^ 1) >= width) continue;
        const beside = path.subarray(at, at + HASH);
        if (beside.length !== HASH) return null;
        at += HASH;
        hash = index & 1 ? await node(beside, hash) : await node(hash, beside);
    }
    return at === path.length ? hash : null;
}

export function batchStatement(writer: Writer, size: number, root: Uint8Array) {
    if (root.length !== HASH) throw new CryptoError('Invalid batch.');
    return statement([
        'hushos/drive/sig/batch',
        1,
        writerParts(writer),
        checkCount(size),
        encode(root),
    ]);
}

/* The writer's lattice half over all of `messages`, and each one's place under it. */
export async function signBatch(
    messages: readonly Uint8Array[],
    writer: Writer,
    mlDsaSecretKey: Uint8Array,
) {
    const [by, size, own] = [{ ...writer }, messages.length, copyOf(mlDsaSecretKey)];
    try {
        const { root, places } = await batchTree(messages);
        const signature = mlDsa87Sign(batchStatement(by, size, root), own, CONTEXTS[by.kind]);
        return { signature, places };
    } finally {
        own.fill(0);
    }
}

/* A record's lattice half as it is served: the batch's signature and the record's place under it. */
export type BatchProof = BatchPlace & { signature: Uint8Array };
export const proofCopy = (proof: BatchProof): BatchProof => ({
    count: proof.count,
    index: proof.index,
    path: copyOf(proof.path),
    signature: copyOf(proof.signature),
});

/* Whether `writer`'s signature over the batch covers `message` at the place the proof names. */
export async function verifyBatch(
    message: Uint8Array,
    proof: BatchProof,
    writer: Writer,
    mlDsaPublicKey: Uint8Array,
) {
    const [given, by, key] = [proofCopy(proof), { ...writer }, copyOf(mlDsaPublicKey)];
    const root = await batchRoot(message, given);
    if (!root) return false;
    return mlDsa87Verify(
        given.signature,
        batchStatement(by, given.count, root),
        key,
        CONTEXTS[by.kind],
    );
}

/* A digest as a statement holds it: 32 bytes, canonical base64url. */
export function digestText(value: string) {
    decode(value, HASH);
    return value;
}
