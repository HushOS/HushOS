import type { CryptoResults } from '@hushos/crypto';
import { halfId } from '@hushos/crypto/half-id';
import type { DriveApi, DriveApiError, SignatureHalves } from './api';
import { markUnsent } from './write-gate';

/*
 * The one place where a request's records get their lattice halves (docs/identity-v3-design.md 4). It stands between
 * the write gate and the server: the worker signs each record as it is sealed, and as the request leaves it makes one
 * batch of exactly the records in it. In version 1 there is nothing to add, and a request goes as it came, unread by
 * the worker.
 *
 * The account may have moved to version 3 keys on another device meanwhile, which the server says of a signature made
 * before (`identity: 'upgraded'`). That is heard here as well: the identity is read again, and the same records go once
 * more, signed by the keys there are now. Nothing of a refused one was written. Any other refusal is the caller's.
 */
export type OwnSignatures = {
    /* Signatures this session made, in their order, as the account signs now, with what goes along (`driveSignatures`). */
    asNow(signatures: string[]): Promise<CryptoResults['driveSignatures']>;
    /* This account's identity read again, and opened if it is another one by now. */
    renew(): Promise<unknown>;
};

/* Whether what is sent has a record's signature anywhere in it. */
type Signs<T> = T extends AbortSignal
    ? false
    : T extends readonly (infer Each)[]
      ? Signs<Each>
      : T extends object
        ? Extract<keyof T, Signature> extends never
            ? { [Name in keyof T]: Signs<T[Name]> }[keyof T]
            : true
        : false;
type Signature = 'metadataSignature' | 'versionSignature';
/*
 * Every write that brings records, which a new one joins before this compiles. Left out are a phone's batches, which
 * nobody sends through here, and a key change's, whose records aren't all the account's own writing.
 */
type Write = {
    [Method in keyof DriveApi]: true extends Signs<Parameters<DriveApi[Method]>> ? Method : never;
}[keyof DriveApi];
type Elsewhere = 'beginUploads' | 'completeUploads' | 'attachUploads' | 'rotateNodes';
/* Whether one is taken or refused whole, or answers for each item of its last argument, in their order. */
const WRITES: Record<Exclude<Write, Elsewhere>, 'whole' | 'each'> = {
    createRoot: 'whole',
    createFolders: 'whole',
    rename: 'whole',
    beginUpload: 'whole',
    completeUpload: 'whole',
    attachUpload: 'whole',
    copy: 'whole',
    restoreVersions: 'each',
    takeIn: 'each',
};
const SIGNATURES: ReadonlySet<string> = new Set<Signature>([
    'metadataSignature',
    'versionSignature',
]);

export function signedWrites(api: DriveApi, signer: () => OwnSignatures | null): DriveApi {
    const signed: Record<string, unknown> = {};
    for (const [method, answers] of Object.entries(WRITES)) {
        const send = (args: unknown[], halves: SignatureHalves | null) =>
            Reflect.apply(
                api[method as keyof DriveApi] as (...args: unknown[]) => Promise<unknown>,
                api,
                // Left out entirely where there are none: such a request is the one it always was.
                halves ? [...args, halves] : args,
            );
        const signedAnew = async (args: unknown[], own: OwnSignatures) => {
            const old = signaturesIn(args);
            const { signatures, halves } = await own.asNow(old);
            const now = new Map(old.map((signature, at) => [signature, signatures[at]!]));
            return { args: withSignatures(args, now) as unknown[], halves, moved: !same(old, now) };
        };
        signed[method] = async (...given: unknown[]) => {
            const own = signer();
            let args = given;
            let halves: SignatureHalves | null = null;
            if (signaturesIn(given).some((signature) => halfId(signature) !== null)) {
                // Locked meanwhile, say: a caller who counts what may have landed hears that this never left.
                if (!own) throw markUnsent(new Error('Open your identity first.'));
                ({ args, halves } = await signedAnew(given, own).catch((error: unknown) => {
                    throw markUnsent(error);
                }));
            }
            /* The same by the keys there are now; null where they are the same, or can't be had: the refusal stands. */
            const again = async (some: unknown[]) => {
                try {
                    await own!.renew();
                    const next = await signedAnew(some, own!);
                    return next.moved ? next : null;
                } catch {
                    return null;
                }
            };
            let answer: unknown;
            try {
                answer = await send(args, halves);
            } catch (error) {
                const next = own && isUpgraded(error) ? await again(args) : null;
                if (!next) throw error;
                return send(next.args, next.halves);
            }
            if (!own || answers === 'whole') return answer;
            const { results } = answer as { results: unknown[] };
            const items = args.at(-1) as unknown[];
            const due = results.flatMap((result, at) => (isUpgraded(result) ? [at] : []));
            if (!due.length || results.length !== items.length) return answer;
            const next = await again([...args.slice(0, -1), due.map((at) => items[at])]);
            if (!next) return answer;
            const later = (await send(next.args, next.halves)) as { results: unknown[] };
            // The others landed, or were refused for what is theirs: their answers stand.
            const all = [...results];
            for (const [index, at] of due.entries()) all[at] = later.results[index] ?? all[at];
            return { ...(answer as object), results: all };
        };
    }
    return new Proxy(api, {
        get: (target, method, receiver) =>
            (typeof method === 'string' && signed[method]) || Reflect.get(target, method, receiver),
    });
}

/* A refusal, or an item's, that says the account has moved to version 3 keys since this was signed. */
function isUpgraded(refused: unknown) {
    if (!refused || typeof refused !== 'object') return false;
    const { code, data } = refused as Partial<Pick<DriveApiError, 'code' | 'data'>>;
    const identity = (data as { identity?: unknown } | null | undefined)?.identity;
    return code === 'bad-signature' && identity === 'upgraded';
}
const same = (old: readonly string[], now: ReadonlyMap<string, string>) =>
    old.every((signature) => now.get(signature) === signature);

/* Every record's signature in a request, each once. */
function signaturesIn(value: unknown): string[] {
    const found = new Set<string>();
    eachSignature(value, (signature) => void found.add(signature));
    return [...found];
}
/* The same request with these in place of those: what the caller holds stays as it is. */
const withSignatures = (value: unknown, now: ReadonlyMap<string, string>) =>
    eachSignature(value, (signature) => now.get(signature));
function eachSignature(value: unknown, of: (signature: string) => string | void): unknown {
    if (Array.isArray(value)) return value.map((each) => eachSignature(each, of));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value).map(([name, each]) => [
            name,
            SIGNATURES.has(name) && typeof each === 'string'
                ? (of(each) ?? each)
                : eachSignature(each, of),
        ]),
    );
}
