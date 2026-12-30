import {
    CompleteMultipartUploadCommand,
    GetObjectCommand,
    NoSuchUpload,
    PutObjectCommand,
    S3ServiceException,
    UploadPartCommand,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { partLength } from '@hushos/crypto/drive';
import { CHUNK_SIZE, CHUNK_TAG_BYTES } from './protocol';
import type { ObjectStore } from './storage';

/*
 * One object copied to another store in parts, several at once, going on from the parts a copy that
 * was cut off left there. The unfinished upload at the target is the only record of how far it got. That
 * there may be a copy at all is on the object's row before the first byte (beginCopy).
 *
 * The parts are cut where the object's own were (the chunks it was uploaded in), and a store names a
 * part by the MD5 of its bytes and the whole by the MD5 of those. So what the target says it holds,
 * the parts taken over included, is compared with the source's own name for the object before the
 * copy is put together, without reading anything again. Where the source's name can't be made from
 * the parts (it was written another way, or its store names objects otherwise), the source is read a
 * second time and compared part by part instead.
 *
 * An object whose parts' hashes its writer signed (`hashes`) is held to those instead, each part before it is sent.
 */

/* How an object is uploaded, and so the size of every part but the last (partLength in packages/crypto). */
export const PART_SIZE = CHUNK_SIZE + CHUNK_TAG_BYTES;
/* Parts under way at once, each held in memory whole: about 32 MiB a copy. */
export const PARTS_AT_ONCE = 4;
/* S3's most, and R2's and Garage's. */
const MOST_PARTS = 10_000;
/* How often a copy asks whether it is still wanted. */
const ASK_EVERY_MS = 30_000;
/* A store that takes longer over one request is taken for gone; the copy then goes on in a later run. */
export const ANSWER_WITHIN_MS = 10 * 60_000;
/* What is still asked for once the worker was told to stop, of the 30 seconds it then has. */
const LAST_WORDS_MS = 10_000;

type Part = { partNumber: number; from: number; length: number };
/* `md5` in hex; `tag` is the store's own name for the part, given back to it as it came. */
type Held = { md5: string; tag: string };

export type CopyOutcome = {
    /*
     * `stopped`: the signal came first. What was sent stays there for the next run. `lost`: the source
     * holds no such object. `wrong-size`: it holds one of another size than was asked for, `size`. `unfit`: a part of it
     * isn't as `hashes` says, also when read once more. Nothing of it is left at the target.
     */
    status: 'copied' | 'stopped' | 'unwanted' | 'lost' | 'wrong-size' | 'unfit';
    size: number;
    /* How many parts it goes over in. In more than one, an upload may be left unfinished. */
    parts: number;
    /* The bytes sent, and those an earlier run had sent already. */
    sent: number;
    takenOver: number;
    /* Why what an earlier run had sent could not be gone on from, and was ended. */
    restarted?: string;
};

export type CopyOptions = {
    /* What the object's size must be, where it is known. */
    size?: bigint | null;
    signal?: AbortSignal;
    /* False once the object was deleted, or nothing may be written there: the copy ends, and its upload with it. */
    wanted?: () => Promise<boolean>;
    /*
     * The SHA-256 of each part the object was uploaded in, one after the other, already held to its writer's signature
     * (signedList). Each part is compared with it before it is sent, and nothing is read a second time to check it, but
     * for one part of one object, once: it may have been damaged on its way here.
     */
    hashes?: Uint8Array | null;
    partSize?: number;
    askEveryMs?: number;
    answerWithinMs?: number;
};

export const HASH_BYTES = 32;
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
/* `hash` against the list's of this part, counted from 1. */
export const isPart = (hashes: Uint8Array, part: number, hash: Uint8Array) =>
    Buffer.from(hash).equals(hashes.subarray((part - 1) * HASH_BYTES, part * HASH_BYTES));
const md5 = (bytes: Uint8Array | string) => createHash('md5').update(bytes);
const bare = (tag: string | undefined) => (tag ?? '').replaceAll('"', '').toLowerCase();
const isMd5 = (tag: string) => /^[0-9a-f]{32}$/.test(tag);

/* What S3 and those that follow it (R2, Garage) call an object put together from these parts. */
export function nameOfParts(md5s: string[]) {
    return `${md5(Buffer.from(md5s.join(''), 'hex')).digest('hex')}-${md5s.length}`;
}

/*
 * The parts to copy `size` bytes in. The source's name ends in how many it was uploaded in: the last
 * holds the thumbnail as well, so it may be longer than the others, and the size alone would give one
 * more. An object that wasn't uploaded in parts of `partSize` is cut by its size.
 */
export function planParts(size: number, name: string, partSize = PART_SIZE): Part[] {
    const uploadedIn = Number(/-(\d{1,5})$/.exec(name)?.[1] ?? 0);
    const last = size - (uploadedIn - 1) * partSize;
    const asUploaded = uploadedIn > 0 && last > 0 && last <= 2 * partSize;
    const each = asUploaded ? partSize : Math.max(partSize, Math.ceil(size / MOST_PARTS));
    const count = asUploaded ? uploadedIn : Math.max(1, Math.ceil(size / each));
    return Array.from({ length: count }, (_, index) => ({
        partNumber: index + 1,
        from: index * each,
        length: index === count - 1 ? size - index * each : each,
    }));
}

/* The parts of an object whose number is known, as each has a hash of its own. */
const partsOf = (size: number, count: number): Part[] =>
    Array.from({ length: count }, (_, index) => ({
        partNumber: index + 1,
        from: index * PART_SIZE,
        length: partLength(size, count, index + 1),
    }));

/* These bytes of an object, and an error where the store gives any other number of them. */
export async function readRange(
    { client, bucket }: ObjectStore,
    key: string,
    { from, length, whole = false }: { from: number; length: number; whole?: boolean },
    { signal, etag }: { signal: AbortSignal; etag?: string },
) {
    const { Body } = await client.send(
        new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            IfMatch: etag,
            ...(whole ? {} : { Range: `bytes=${from}-${from + length - 1}` }),
        }),
        { abortSignal: signal },
    );
    if (!Body) throw new Error('The source object has no body.');
    const bytes = await Body.transformToByteArray();
    if (bytes.byteLength !== length)
        throw new Error(`The source gave ${bytes.byteLength} bytes of ${length}.`);
    return bytes;
}

/*
 * The parts at the target that can be gone on from: in the plan, of the plan's size, and named by
 * their MD5. Null when the upload has a part the plan doesn't, so is no copy of this object. Whether
 * the bytes are right is asked once all are there (`proven`).
 */
export function partsToTakeOver(
    plan: Part[],
    listed: { partNumber: number; etag: string; size: number }[],
) {
    const held = new Map<number, Held>();
    for (const { partNumber, etag, size } of listed) {
        const part = plan[partNumber - 1];
        if (!part) return null;
        if (part.length === size && isMd5(bare(etag)))
            held.set(partNumber, { md5: bare(etag), tag: etag });
    }
    return held;
}

/* `work` over `items`, a few at a time. The first failure starts no more, and is thrown once those under way ended. */
async function together<T>(items: T[], work: (item: T) => Promise<void>) {
    const queue = items.values();
    let failed: { error: unknown } | undefined;
    const lane = async () => {
        for (const item of queue) {
            if (failed) return;
            try {
                await work(item);
            } catch (error) {
                failed ??= { error };
            }
        }
    };
    await Promise.all(Array.from({ length: PARTS_AT_ONCE }, lane));
    if (failed) throw failed.error;
}

/* The credentials or the store don't allow it: listing unfinished uploads needs a right that copying doesn't. */
export function isNotAllowed(error: unknown) {
    const status = error instanceof S3ServiceException && error.$metadata.httpStatusCode;
    return status === 403 || status === 405 || status === 501;
}

class Unwanted extends Error {}
class Unfit extends Error {}
/* The upload can't be finished: it is ended, and the next run begins anew instead of failing the same way. */
class Spoiled extends Error {
    constructor(what: string, cause: unknown) {
        super(`${what}, so its upload was ended and the next run begins anew: ${String(cause)}`, {
            cause,
        });
    }
}

/*
 * A store's answer that it won't, and not that it is busy or that bytes were damaged on the way.
 * A fault of its own (500) counts only `withFaults`. No answer at all never does.
 */
const PASSING = [
    'BadDigest',
    'IncompleteBody',
    'OperationAborted',
    'RequestTimeout',
    'RequestTimeTooSkewed',
];
function refused(error: unknown, withFaults = false) {
    const status = error instanceof S3ServiceException && error.$metadata.httpStatusCode;
    if (!status || [408, 429, 503].includes(status)) return false;
    if (PASSING.includes((error as Error).name)) return false;
    const fault = (status >= 500 && status !== 501) || (error as Error).name === 'InternalError';
    return withFaults || !fault;
}
/* Rights or a quota: a new upload would be refused as well, so the one there is kept. */
const denied = (error: unknown) =>
    error instanceof S3ServiceException && [401, 403].includes(error.$metadata.httpStatusCode ?? 0);

/*
 * One request, given up when `signal` comes or after `ms`: a copy that waited on a silent store would
 * hold the lock that keeps every other worker out. The request is told as well, and must heed it, or
 * it stays open and may still do its work once the lock is somebody else's.
 */
export async function within<T>(
    ms: number,
    signal: AbortSignal | undefined,
    request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const over = new AbortController();
    const late = setTimeout(() => over.abort(new Error('The store took too long.')), ms);
    const stop = () => over.abort(signal!.reason);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    try {
        over.signal.throwIfAborted();
        // Listened for before the request is begun, which may be when it comes.
        const givenUp = new Promise<never>((_, reject) =>
            over.signal.addEventListener('abort', () => reject(over.signal.reason as Error)),
        );
        return await Promise.race([givenUp, request(over.signal)]);
    } finally {
        // What still held on to this would hold on to the part it carried.
        clearTimeout(late);
        signal?.removeEventListener('abort', stop);
    }
}

export async function copyObject(
    source: ObjectStore,
    target: ObjectStore,
    key: string,
    options: CopyOptions = {},
): Promise<CopyOutcome> {
    const { signal, wanted = async () => true, askEveryMs = ASK_EVERY_MS } = options;
    const ask = <T>(request: (signal: AbortSignal) => Promise<T>) =>
        within(options.answerWithinMs ?? ANSWER_WITHIN_MS, signal, request);
    const { hashes } = options;
    const outcome: Omit<CopyOutcome, 'status'> = {
        size: 0,
        parts: 0,
        sent: 0,
        takenOver: 0,
    };
    if (signal?.aborted) return { status: 'stopped', ...outcome };
    const from = await ask((abort) => source.head(key, abort));
    if (!from) {
        await endUploads(target, key, signal);
        return { status: 'lost', ...outcome };
    }
    const { size } = from;
    outcome.size = size;
    // A cut-off or replaced object must not become the copy that is kept.
    if (options.size != null && BigInt(size) !== options.size) {
        await endUploads(target, key, signal);
        return { status: 'wrong-size', ...outcome };
    }
    const name = bare(from.etag);
    const plan = hashes
        ? partsOf(size, hashes.length / HASH_BYTES)
        : planParts(size, name, options.partSize);
    outcome.parts = plan.length;

    /* An object doesn't change under its key; `IfMatch` makes the source hold to that for every part. */
    const readOnce = (part: Part) =>
        ask((abort) =>
            readRange(
                source,
                key,
                { ...part, whole: plan.length === 1 },
                { signal: abort, etag: from.etag },
            ),
        );
    let lookedTwice = false;
    async function read(part: Part) {
        const bytes = await readOnce(part);
        const fits = (read: Uint8Array) => !hashes || isPart(hashes, part.partNumber, sha256(read));
        if (fits(bytes)) return bytes;
        if (lookedTwice) throw new Unfit();
        lookedTwice = true;
        const second = await readOnce(part);
        if (!fits(second)) throw new Unfit();
        return second;
    }
    const proven = (md5s: string[]) =>
        name === nameOfParts(md5s) || (md5s.length === 1 && name === md5s[0]);

    try {
        signal?.throwIfAborted();
        if (plan.length === 1) {
            const bytes = await read(plan[0]!);
            const digest = md5(bytes).digest('hex');
            if (!hashes && !proven([digest]) && md5(await read(plan[0]!)).digest('hex') !== digest)
                throw new Error('The source gave other bytes the second time.');
            if (!(await wanted())) throw new Unwanted();
            const put = new PutObjectCommand({
                Bucket: target.bucket,
                Key: key,
                Body: bytes,
                ContentLength: bytes.byteLength,
                ContentMD5: Buffer.from(digest, 'hex').toString('base64'),
            });
            await ask((abortSignal) => target.client.send(put, { abortSignal }));
            outcome.sent = size;
            return { status: 'copied', ...outcome };
        }

        // Put together by a run that ended before it could say so. With `hashes` it is made anew all the same: what a store
        // calls it says nothing of the bytes it has by now.
        const there = await ask((abort) => target.head(key, abort)).catch((error: unknown) => {
            // What AWS says of an object that isn't there, to credentials that may not list.
            if (isNotAllowed(error)) return null;
            throw error;
        });
        if (!hashes && there?.size === size && there.etag && bare(there.etag) === name)
            return { status: 'copied', ...outcome };

        const found = await findUpload(target, key, plan, ask);
        const uploadId =
            found?.uploadId ?? (await ask((abort) => target.createMultipart(key, abort)));
        const held = found?.held ?? new Map<number, Held>();
        outcome.restarted = found?.restarted;
        // Those the upload holds anything of, right or not: sending one again replaces it.
        const sentBefore = new Set(found?.listed);
        const earlier = new Set(held.keys());
        for (const partNumber of earlier) outcome.takenOver += plan[partNumber - 1]!.length;

        let asked = performance.now();
        /* Sends the parts whose bytes the target doesn't hold already, and gives back which. */
        const send = async (parts: Part[], compare: boolean) => {
            const changed: Part[] = [];
            await together(parts, async (part) => {
                signal?.throwIfAborted();
                if (performance.now() - asked >= askEveryMs) {
                    asked = performance.now();
                    if (!(await wanted())) throw new Unwanted();
                }
                const bytes = await read(part);
                const digest = md5(bytes).digest('hex');
                if (compare && held.get(part.partNumber)?.md5 === digest) return;
                const put = new UploadPartCommand({
                    Bucket: target.bucket,
                    Key: key,
                    UploadId: uploadId,
                    PartNumber: part.partNumber,
                    Body: bytes,
                    ContentLength: bytes.byteLength,
                    // The store refuses a part that didn't arrive as it was sent.
                    ContentMD5: Buffer.from(digest, 'hex').toString('base64'),
                });
                const again = sentBefore.has(part.partNumber);
                sentBefore.add(part.partNumber);
                const { ETag } = await ask((abortSignal) =>
                    target.client.send(put, { abortSignal }),
                ).catch((error: unknown) => {
                    // Not every store says that a part can be replaced; one that is wrong must be.
                    if (again && refused(error, true))
                        throw new Spoiled('The store did not replace a part', error);
                    if (!again && refused(error) && !denied(error))
                        throw new Spoiled('The store did not take a part', error);
                    throw error;
                });
                if (!ETag) throw new Error('The store returned no part tag.');
                held.set(part.partNumber, { md5: digest, tag: ETag });
                outcome.sent += bytes.byteLength;
                changed.push(part);
            });
            return changed;
        };

        try {
            await send(
                plan.filter((part) => !held.has(part.partNumber)),
                false,
            );
            const md5s = () => plan.map((part) => held.get(part.partNumber)!.md5);
            // Each part sent in this run was compared. Those from an earlier one were as well, as none begins without the
            // list, and the source's name for the object says that they are these. Where it can't, they are read here for
            // the first time.
            if (hashes && !proven(md5s()))
                await send(
                    plan.filter((part) => earlier.has(part.partNumber)),
                    true,
                );
            let doubtful = hashes ? [] : plan;
            for (let pass = 0; !proven(md5s()) && doubtful.length; pass++) {
                if (pass === 3)
                    throw new Spoiled(
                        'The parts do not add up',
                        'the source gave other bytes each time',
                    );
                doubtful = await send(doubtful, true);
            }
            if (!(await wanted())) throw new Unwanted();
            signal?.throwIfAborted();
            const tags = plan.map((part) => ({
                PartNumber: part.partNumber,
                ETag: held.get(part.partNumber)!.tag,
            }));
            const ended = await ask((abort) =>
                putTogether(target, key, uploadId, tags, abort),
            ).catch((error: unknown) => {
                // With nothing sent in this run, an earlier one had got as far, and no further.
                if (refused(error, !outcome.sent) && !denied(error))
                    throw new Spoiled('The store did not put the parts together', error);
                throw error;
            });
            // The copy is there: a worker told to stop now still finds out, so that it can say so.
            const made = await within(LAST_WORDS_MS, undefined, (abort) => target.head(key, abort));
            if (made?.size !== size)
                throw new Error(`The copy holds ${made?.size ?? 'no'} bytes of ${size}.`);
            // Somebody else ended the upload: then only the name says that this is the object.
            if (!ended && bare(made.etag) !== nameOfParts(md5s()))
                throw new Error('The upload ended before the copy was put together.');
        } catch (error) {
            // Kept for the next run, unless there is nothing to go on to or no way to find it again.
            const end = (abort: AbortSignal) => target.abortMultipart(key, uploadId, abort);
            // Nobody finds this one again, so it is ended also by a worker that was told to stop.
            if (found === null) await quietly(end, undefined, LAST_WORDS_MS);
            else if ([Unwanted, Unfit, Spoiled].some((kind) => error instanceof kind))
                await quietly(end, signal);
            throw error;
        }
        return { status: 'copied', ...outcome };
    } catch (error) {
        if (error instanceof Unwanted) return { status: 'unwanted', ...outcome };
        if (error instanceof Unfit) return { status: 'unfit', ...outcome };
        if (signal?.aborted) return { status: 'stopped', ...outcome };
        throw error;
    }
}

/* False when the store no longer knows the upload: it was put together, or ended, by somebody else. */
async function putTogether(
    target: ObjectStore,
    key: string,
    uploadId: string,
    Parts: { PartNumber: number; ETag: string }[],
    abortSignal: AbortSignal,
) {
    try {
        await target.client.send(
            new CompleteMultipartUploadCommand({
                Bucket: target.bucket,
                Key: key,
                UploadId: uploadId,
                MultipartUpload: { Parts },
            }),
            { abortSignal },
        );
        return true;
    } catch (error) {
        if (error instanceof NoSuchUpload) return false;
        throw error;
    }
}

/*
 * The unfinished upload of this object with the most to go on from, if any, once every other one is
 * ended: there is never a second beside the one that is sent to. `restarted` says why nothing of what
 * was there could be used. Null when the store doesn't say what is there.
 */
async function findUpload(
    target: ObjectStore,
    key: string,
    plan: Part[],
    ask: <T>(request: (signal: AbortSignal) => Promise<T>) => Promise<T>,
) {
    type Found = { uploadId: string; held: Map<number, Held>; listed: number[] };
    const there: Found[] = [];
    const others: string[] = [];
    let unusable: string | undefined;
    try {
        for (const { uploadId } of await ask((abort) => uploadsOf(target, key, abort))) {
            const parts = (await ask((abort) => target.listParts(key, uploadId, abort))) ?? [];
            const held = partsToTakeOver(plan, parts);
            if (held && (held.size || !parts.length))
                there.push({ uploadId, held, listed: parts.map((part) => part.partNumber) });
            else {
                others.push(uploadId);
                unusable = !held
                    ? 'An unfinished upload held parts that this object does not have.'
                    : parts.some((part) => isMd5(bare(part.etag)))
                      ? 'No part of an unfinished upload had the right size.'
                      : 'The store does not name parts by their MD5, so what it held could not be checked.';
            }
        }
    } catch (error) {
        if (isNotAllowed(error)) return null;
        throw error;
    }
    const [best, ...less] = there.sort((a, b) => b.held.size - a.held.size);
    for (const uploadId of [...others, ...less.map((one) => one.uploadId)])
        await ask((abort) => target.abortMultipart(key, uploadId, abort));
    return { ...best, restarted: best?.held.size ? undefined : unusable };
}

/* A page has at most a thousand. What is behind this many, sweepCopies ends. */
const PAGES_OF_UPLOADS = 20;
async function uploadsOf(target: ObjectStore, key: string, signal: AbortSignal) {
    const found: { key: string; uploadId: string }[] = [];
    let marker: Awaited<ReturnType<ObjectStore['listUploads']>>['next'];
    for (let page = 0; page < PAGES_OF_UPLOADS; page++) {
        // By prefix: keys all have one length, so nothing but this object's own comes first.
        const { uploads, next } = await target.listUploads(key, marker, signal);
        found.push(...uploads.filter((upload) => upload.key === key));
        marker = next;
        if (!marker) break;
    }
    return found;
}

/*
 * Ends what is left unfinished of an object that needs it no more, such as the upload of an older
 * worker beside this one. Called once the copy is written down, never before: it may be cut short, and
 * what it misses sweepCopies ends.
 */
export const endUploads = (target: ObjectStore, key: string, signal?: AbortSignal) =>
    quietly(async (abort) => {
        for (const { uploadId } of await uploadsOf(target, key, abort))
            await target.abortMultipart(key, uploadId, abort);
    }, signal);

/* Tidying up, which nothing waits long for or fails by. */
async function quietly(
    tidy: (signal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
    ms = 60_000,
) {
    await within(ms, signal, tidy).catch(() => undefined);
}
