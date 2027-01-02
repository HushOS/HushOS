import {
    DriveApiError,
    passing,
    type DriveApi,
    type HashedPart,
    type PartHeader,
    type UploadState,
} from './api';
import { MAX_PART_URLS_PER_REQUEST } from './protocol';

/*
 * The addresses of an upload in suite 4. A part's is asked for with the hash of its sealed bytes, and the request that
 * brings the last of the hashes brings the version's signature over all of them, so the store never holds every part of
 * a file that nobody has signed. One request at a time: the parts sealed meanwhile go together in the next, and only
 * answers say what the server has written down.
 */
export type PartAddress = { url: string; expiresAt: number; headers?: PartHeader[] };
type Input = Parameters<DriveApi['uploadParts']>[2];
type Answer = Awaited<ReturnType<DriveApi['uploadParts']>>;
/* The hash of each part an upload's state lists (UploadState), by its number. */
export function partsHashed(runs: NonNullable<UploadState['hashes']>) {
    const hashes = new Map<number, string>();
    for (const { from, hashes: run } of runs) {
        const bytes = atob(run.replaceAll('-', '+').replaceAll('_', '/'));
        for (let at = 0; (at + 1) * HASH_BYTES <= bytes.length; at++) {
            const hash = btoa(bytes.slice(at * HASH_BYTES, (at + 1) * HASH_BYTES));
            const text = hash.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
            hashes.set(from + at, text);
        }
    }
    return hashes;
}
const HASH_BYTES = 32;

/*
 * What a refusal asks of an upload in suite 4, null where it is like any other's.
 * - `anew`: nothing of it goes on, and it begins again under a new key, once its cancel was heard;
 * - `md5`: the store has come to check parts by theirs too, so they are sealed again and asked for with it;
 * - `state`: the server has more or less of it than this device thought, and says what.
 */
export function refusalAsks(error: unknown): 'anew' | 'md5' | 'state' | null {
    if (!(error instanceof DriveApiError)) return null;
    switch (error.code) {
        // Another content under its key, sent parts that are lost, or its time over.
        case 'hash-changed':
        case 'start-over':
        case 'expired':
            return 'anew';
        case 'needs-md5':
            return 'md5';
        case 'signature-due':
        case 'parts-due':
            return 'state';
        // Finishing, or over. What moved on beside it (`conflicted`) is waited out or attached, as ever.
        case 'conflict':
            return (error.data as { conflicted?: unknown } | undefined)?.conflicted
                ? null
                : 'state';
        default:
            return null;
    }
}
export type SignedParts = ReturnType<typeof createSignedParts>;

export function createSignedParts(upload: {
    chunkCount: number;
    /* The store checks its parts by their MD5 as well. */
    md5: boolean;
    /* What the server has: whose hashes it wrote down, and whether it is signed. */
    known: Iterable<number>;
    signed: boolean;
    sign: () => Promise<string>;
    ask: (input: Input) => Promise<Answer>;
}) {
    const known = new Set(upload.known);
    let { md5, signed } = upload;
    /* Sent with a request nobody answered, maybe: they go again with the next. */
    const unheard = new Map<number, HashedPart>();
    type Waiting = {
        part: HashedPart;
        answer: Promise<PartAddress>;
        resolve: (address: PartAddress) => void;
        reject: (error: unknown) => void;
    };
    const waiting = new Map<number, Waiting>();
    let asking = false;

    async function askNow(batch: Waiting[]) {
        for (const { part } of batch) unheard.set(part.partNumber, part);
        const own = batch.map(({ part }) => part);
        const others = Array.from(unheard.values()).filter((part) => !own.includes(part));
        const parts = [...own, ...others].slice(0, MAX_PART_URLS_PER_REQUEST);
        const all = new Set([...known, ...parts.map((part) => part.partNumber)]);
        const due = !signed && all.size === upload.chunkCount;
        const answer = await upload
            .ask({ parts, ...(due && { versionSignature: await upload.sign() }) })
            .catch((error: unknown) => {
                // Refused is heard, and nothing of it was written down.
                if (error instanceof DriveApiError && !passing(error)) unheard.clear();
                throw error;
            });
        for (const { partNumber } of parts) {
            known.add(partNumber);
            unheard.delete(partNumber);
        }
        signed = answer.signed;
        const expiresAt = new Date(answer.urlExpiresAt).getTime();
        const addresses = new Map(answer.parts.map((part) => [part.partNumber, part]));
        for (const { part, resolve, reject } of batch) {
            const given = addresses.get(part.partNumber);
            if (given) resolve({ url: given.url, expiresAt, headers: given.headers ?? [] });
            else reject(new Error('No upload URL for this part.'));
        }
    }
    async function askAll() {
        if (asking) return;
        asking = true;
        while (waiting.size) {
            const batch = Array.from(waiting.values()).slice(0, MAX_PART_URLS_PER_REQUEST);
            for (const { part } of batch) waiting.delete(part.partNumber);
            await askNow(batch).catch((error: unknown) => {
                for (const { reject } of batch) reject(error);
            });
        }
        asking = false;
    }
    return {
        md5: () => md5,
        /* The server has its signature: it makes a file of it once every part is there, whoever is here. */
        signed: () => signed,
        /* From now on, as the server asked. */
        withMd5: () => void (md5 = true),
        address(part: HashedPart) {
            const already = waiting.get(part.partNumber);
            if (already) return already.answer;
            const own = { part } as Waiting;
            own.answer = new Promise((resolve, reject) => Object.assign(own, { resolve, reject }));
            waiting.set(part.partNumber, own);
            void askAll();
            return own.answer;
        },
    };
}
