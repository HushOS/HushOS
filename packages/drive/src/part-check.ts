import { S3ServiceException } from '@aws-sdk/client-s3';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PartCheck } from '@hushos/db/schema';
import type { PartHeader } from './api';
import { isNotAllowed, within } from './copy-object';
import type { ObjectStore } from './storage';

/*
 * How the store is made to refuse a part of a signed upload whose bytes aren't the ones its app gave the hash of: by
 * a header with that hash that is signed into the part's address. Stores differ in which one they compare with the
 * bytes, and some take a header they never look at, so each form is tried at the store before it is relied on.
 */
export type StoreForm = Exclude<PartCheck, 'off'>;
/* In the order they are tried: by the hash that is written down first, and MD5, which the app has to send as well, last. */
const FORMS: readonly StoreForm[] = ['sha256-checksum', 'sha256-payload', 'md5'];

type Hashes = { hash: Buffer; md5?: Buffer };
/* What the PUT of a part has to say. Without its MD5 where that is needed, null. */
export function partHeaders(check: PartCheck, { hash, md5 }: Hashes): PartHeader[] | null {
    switch (check) {
        case 'sha256-checksum':
            return [{ name: 'x-amz-checksum-sha256', value: hash.toString('base64') }];
        case 'sha256-payload':
            return [{ name: 'x-amz-content-sha256', value: hash.toString('hex') }];
        case 'md5':
            return md5 ? [{ name: 'content-md5', value: md5.toString('base64') }] : null;
        case 'off':
            return [];
    }
}
/*
 * What an upload has to be opened with for its parts to come in this form. AWS wants the algorithm of its checksums
 * named then, the same for every part, and each of them again at the end (`checksum` of the parts it lists).
 */
export const openedFor = (check: PartCheck) => ({ sha256: check === 'sha256-checksum' });

/* The trials' own objects: outside `ws/`, so in nobody's storage and no report, and each under a name of its own. */
export const TRIAL_PREFIX = 'part-check/';
/* A store that takes longer over a request of a few bytes counts as one that wasn't reached. */
const ANSWER_WITHIN_MS = 5_000;
const LENGTH = 1024;

/* The store gave no answer, or one that says nothing about the form: it is asked again later. `code`: for the log. */
export class Unanswered extends Error {
    override name = 'Unanswered';
    constructor(
        readonly code: string,
        readonly form: PartCheck,
        options?: ErrorOptions,
    ) {
        super(`The store gave no answer (${code}).`, options);
    }
}
/*
 * `refused`: 400, as a store answers bytes that aren't what a header says, and also a header it doesn't take.
 * `no`: any other refusal. Both are answers about this request; what says that the store is busy or broken is none.
 */
type Answer = 'taken' | 'refused' | 'no';
function answerOf(form: PartCheck, status: number, code: string | undefined): Answer {
    if (status >= 200 && status < 300) return 'taken';
    // AWS says with a 400 that the bytes didn't arrive in time.
    if (status === 400 && code !== 'RequestTimeout') return 'refused';
    if (status === 501 || (status >= 300 && status < 500 && ![400, 408, 429].includes(status)))
        return 'no';
    throw new Unanswered(`status-${status}`, form);
}

/*
 * One part sent and finished in one form, at the address where this process reaches the store, as an app's upload is:
 * whether the store holds the parts to it. `off` is the same without a header, and says that the store takes parts at
 * all just now, without which a refusal below would mean nothing.
 */
async function holds(store: ObjectStore, check: PartCheck, stop: AbortSignal): Promise<boolean> {
    const key = `${TRIAL_PREFIX}${randomUUID()}`;
    const [right, wrong] = [randomBytes(LENGTH), randomBytes(LENGTH)];
    const headersFor = (bytes: Buffer) =>
        partHeaders(check, {
            hash: createHash('sha256').update(bytes).digest(),
            md5: createHash('md5').update(bytes).digest(),
        })!;
    const ask = <T>(request: (signal: AbortSignal) => Promise<T>) =>
        within(ANSWER_WITHIN_MS, stop, request).catch((error: unknown) => {
            if (error instanceof Unanswered) throw error;
            if (!(error instanceof S3ServiceException))
                throw new Unanswered('unreached', check, { cause: error });
            // Thrown on as the store's own no, unless it isn't one.
            answerOf(check, error.$metadata.httpStatusCode ?? 0, error.name);
            throw error;
        });
    let uploadId: string | undefined;
    try {
        uploadId = await ask((signal) => store.createMultipart(key, signal, openedFor(check)));
        const headers = headersFor(right);
        const options = { headers, internal: true };
        const url = await store.presignPart(key, uploadId, 1, LENGTH, 300, options);
        const put = (body: Buffer, said: PartHeader[] = headers) =>
            ask(async (signal) => {
                const reply = await fetch(url, {
                    method: 'PUT',
                    body: new Uint8Array(body),
                    headers: Object.fromEntries(said.map(({ name, value }) => [name, value])),
                    redirect: 'manual',
                    signal,
                });
                const code = /<Code>([^<]*)/.exec(await reply.text())?.[1];
                return answerOf(check, reply.status, code);
            });
        if (check === 'off') {
            if ((await put(right)) !== 'taken') throw new Unanswered('part-refused', check);
        } else {
            // The very same request each time but for the bytes, so that a refusal can only be about them.
            const first = await put(wrong);
            if ((await put(right)) !== 'taken') return false;
            const second = await put(wrong);
            // Once is enough to say that it doesn't look at every part.
            if (first === 'taken' || second === 'taken') return false;
            // Something else came between. The same no both times is how this store answers, and where that is what an
            // app takes for an address that ran out, the form is no use either.
            if (second !== first) throw new Unanswered('unsteady', check);
            if (second !== 'refused') return false;
            // Nor may the address be good for other bytes: without the header, or with their own hash in it.
            if ((await put(wrong, [])) === 'taken') return false;
            if ((await put(wrong, headersFor(wrong))) === 'taken') return false;
            // Garage finishes no upload with a part whose last try it refused.
            if ((await put(right)) !== 'taken') return false;
        }
        const id = uploadId;
        const parts = await ask((signal) => store.listParts(key, id, signal));
        if (parts?.length !== 1 || parts[0]!.size !== LENGTH) return false;
        const whole = await ask((signal) => store.completeMultipart(key, id, parts, signal));
        return whole?.size === LENGTH;
    } catch (error) {
        if (!(error instanceof S3ServiceException)) throw error;
        // Without a form, what the store says is why nothing can be sent to it: no such bucket, no right to.
        if (check === 'off') throw new Unanswered(error.name, check);
        return false;
    } finally {
        // Not given up with the rest. What is left all the same goes with the sweep.
        const clear = (request: (signal: AbortSignal) => Promise<unknown>) =>
            within(ANSWER_WITHIN_MS, undefined, request).catch(() => {});
        if (uploadId) await clear((signal) => store.abortMultipart(key, uploadId!, signal));
        await clear((signal) => store.delete(key, signal));
    }
}

/*
 * The first of the forms, or the one that was set, that the store holds parts to; `none` where it holds them to none.
 * `Unanswered` as soon as one request of it goes without an answer: never a weaker form for that.
 */
export async function tryForms(
    store: ObjectStore,
    set: StoreForm | 'auto',
    stop: AbortSignal,
): Promise<StoreForm | 'none' | Unanswered> {
    try {
        if (!(await holds(store, 'off', stop))) return new Unanswered('not-finished', 'off');
        for (const form of set === 'auto' ? FORMS : [set])
            if (await holds(store, form, stop)) return form;
        return 'none';
    } catch (error) {
        if (error instanceof Unanswered) return error;
        throw error;
    }
}

/*
 * Whether browsers may send a part with this form's header to the store, as it answers one that asks first (CORS), at
 * the address that browsers use. Null where that wasn't reached from here, which needn't mean anything.
 */
export async function browsersMaySend(
    store: ObjectStore,
    form: StoreForm,
    origin: string,
    stop: AbortSignal,
): Promise<boolean | null> {
    const [{ name }] = partHeaders(form, { hash: randomBytes(32), md5: randomBytes(16) }) as [
        PartHeader,
    ];
    const url = await store.presignPart(`${TRIAL_PREFIX}browser`, 'none', 1, LENGTH, 60);
    try {
        const reply = await within(ANSWER_WITHIN_MS, stop, (signal) =>
            fetch(url, {
                method: 'OPTIONS',
                headers: {
                    origin,
                    'access-control-request-method': 'PUT',
                    'access-control-request-headers': name,
                },
                signal,
            }),
        );
        if (reply.status >= 500) return null;
        // A star is good for all: no cookie goes with a part.
        const allows = (what: 'origin' | 'methods' | 'headers', wanted: string) =>
            (reply.headers.get(`access-control-allow-${what}`) ?? '')
                .split(',')
                .map((one) => one.trim().toLowerCase())
                .some((one) => one === '*' || one === wanted.toLowerCase());
        return (
            reply.ok &&
            allows('origin', origin) &&
            allows('methods', 'PUT') &&
            allows('headers', name)
        );
    } catch {
        return null;
    }
}

/* Longer than any trial takes, those of another process included. */
const LEFT_AFTER_MS = 3600_000;
/*
 * What trials left at the store as their process ended: open uploads, objects, and objects that a store which keeps
 * versions only hid. A page of each a run, as there are never many.
 */
export async function sweepTrials({ primary }: { primary: ObjectStore }, now = new Date()) {
    const counts = { ended: 0, deleted: 0, failed: 0 };
    const left = (since: Date | null) =>
        since !== null && now.getTime() - since.getTime() > LEFT_AFTER_MS;
    const each = async (what: 'ended' | 'deleted', work: () => Promise<unknown>) => {
        try {
            await work();
            counts[what]++;
        } catch {
            counts.failed++;
        }
    };
    // Uploads work also where unfinished ones may not be listed (sweepCopies): the objects are looked at all the same.
    const { uploads } = await primary.listUploads(TRIAL_PREFIX).catch((error: unknown) => {
        if (isNotAllowed(error)) return { uploads: [] };
        throw error;
    });
    for (const { key, uploadId, begunAt } of uploads)
        if (left(begunAt)) await each('ended', () => primary.abortMultipart(key, uploadId));
    const { objects } = await primary.list(TRIAL_PREFIX, null);
    const found = await primary.listHidden(TRIAL_PREFIX, null);
    const hidden = typeof found === 'string' ? [] : found.hidden;
    for (const { key, modifiedAt } of [...objects, ...hidden])
        if (left(modifiedAt)) await each('deleted', () => primary.delete(key));
    return counts;
}
