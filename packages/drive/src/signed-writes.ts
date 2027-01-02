import type { CryptoResults } from '@hushos/crypto';
import { halfId } from '@hushos/crypto/half-id';
import { KEYS_MOVED } from '@hushos/crypto/protocol';
import type { DriveApi, SignatureHalves, Unanswered } from './api';
import { signaturesOf } from './rotation-parts';
import { grantRefused, markUnsent, sendAsGiven, type Sending } from './write-gate';

/*
 * The one place where a request's records get their lattice halves (docs/identity-v3-design.md 4), a step of the write
 * gate: the worker signs each record as it is sealed, and once the request is admitted it makes one batch of exactly
 * the records in it. That comes before whatever the caller does first, which is left undone where it fails. In version
 * 1 there is nothing to add, and a request goes as it came, unread by the worker.
 *
 * The account may have moved to version 3 keys on another device meanwhile, which the server says of a signature made
 * before (`identity: 'upgraded'`). That is heard here as well: the identity is read again, and the same records go once
 * more, signed by the keys there are now. Nothing of a refused one was written, so where the second may not leave any
 * more (`check`), the refusal stands. Any other refusal is the caller's.
 */
export type OwnSignatures = {
    /*
     * Signatures this session made, in their order, as the account signs now, with what goes along (`driveSignatures`).
     * Or which of them it can't send any more.
     */
    asNow(signatures: string[]): Promise<CryptoResults['driveSignatures']>;
    /*
     * The halves of one request of a key change, by its signatures of version 2 (`driveRotateHalves`). Null where they
     * can't be made any more: its items have to be locked again.
     */
    ofKeyChange(signatures: string[]): Promise<SignatureHalves | null>;
    /* This account's identity read again, and opened if it is another one by now. */
    renew(): Promise<unknown>;
    /* These didn't land, and whoever sent them may send the same again much later (`driveSignaturesKeep`). */
    keep(signatures: string[]): Promise<unknown>;
};

/* What a key change locked again is signed by keys this account has replaced since: nothing left, and it is made again. */
export class KeysMovedError extends Error {
    constructor() {
        super(KEYS_MOVED);
        this.name = 'KeysMovedError';
    }
}
/* These records were signed too long ago to be sent as they are: nothing left. They have to be made again. */
export class SignedTooLongAgo extends Error {
    constructor(readonly signatures: readonly string[]) {
        super('This is too old to send. Start it again.');
        this.name = 'SignedTooLongAgo';
    }
}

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
 * nobody sends through here, and a key change's, whose records aren't all the account's own writing: that one gets its
 * halves here as well, but is never signed again on its way, since its envelopes are sealed for one change (`changed`).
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
    uploadParts: 'whole',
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

export function signing(signer: () => OwnSignatures | null): Sending {
    /* A key change's request, with the halves of what it is signed with, made right before it goes. */
    const changed: Sending = async (_, given, send, leaving) => {
        const signatures = (given.at(-1) as unknown[]).flatMap(signaturesOf);
        const own = signer();
        let halves: SignatureHalves | null = null;
        if (signatures.length) {
            if (!own) throw markUnsent(new Error('Open your identity first.'));
            halves = await own.ofKeyChange(signatures).catch((error: unknown) => {
                throw markUnsent(error);
            });
            if (!halves) throw markUnsent(new KeysMovedError());
        }
        if (leaving.run) await leaving.run();
        leaving.check();
        return send(...given, ...(halves ? [halves] : []));
    };
    return async (method, given, send, leaving) => {
        if (method === 'rotateNodes') return changed(method, given, send, leaving);
        const answers = (WRITES as Partial<Record<string, 'whole' | 'each'>>)[method];
        if (!answers) return sendAsGiven(method, given, send, leaving);
        const own = signer();
        let first: Signed = { args: given, halves: null };
        if (signaturesIn(given).some((signature) => halfId(signature) !== null)) {
            // Locked meanwhile, say: a caller who counts what may have landed hears that this never left.
            if (!own) throw markUnsent(new Error('Open your identity first.'));
            first = await signedAnew(given, own).catch((error: unknown) => {
                throw markUnsent(error);
            });
        }
        // Left out entirely where there are none: such a request is the one it always was.
        const sendSigned = ({ args, halves }: Signed, handedOver: unknown[]) =>
            send(...(halves ? [...args, halves] : args)).catch((error: unknown) => {
                own?.keep(signaturesIn([handedOver, args])).catch(() => {});
                throw error;
            });
        /* The same by the keys there are now, on its way: null where it isn't, and the refusal stands. */
        const again = async (of: (args: unknown[]) => unknown[] = (args) => args) => {
            try {
                await own!.renew();
                const next = await signedAnew(of(first.args), own!);
                // The same keys: refused for these, it would be again.
                if (!next.moved) return null;
                leaving.check();
                return { answer: sendSigned(next, of(given)) };
            } catch {
                return null;
            }
        };
        if (leaving.run) await leaving.run();
        leaving.check();
        let answer: unknown;
        try {
            answer = await sendSigned(first, given);
        } catch (error) {
            // An upload in the form before version 3 keys: it isn't sealed for the new ones, so it has to
            // be made again. What comes after it goes by them.
            if (own && byEarlierKeys(error) && !isUpgraded(error))
                try {
                    await own.renew();
                } catch {
                    // The refusal says more.
                }
            const next = own && isUpgraded(error) ? await again() : null;
            if (!next) throw error;
            return next.answer;
        }
        if (!own || answers === 'whole') return answer;
        const { results } = answer as { results: { id: string }[] };
        const items = given.at(-1) as unknown[];
        const due = results.flatMap((result, at) => (isUpgraded(result) ? [at] : []));
        if (!due.length || results.length !== items.length) return answer;
        const next = await again((args) => [
            ...args.slice(0, -1),
            due.map((at) => (args.at(-1) as unknown[])[at]),
        ]);
        if (!next) return answer;
        // The others landed, or were refused for what is theirs: their answers stand.
        const all: unknown[] = [...results];
        try {
            const later = (await next.answer) as { results: unknown[] };
            for (const [index, at] of due.entries()) all[at] = later.results[index] ?? all[at];
        } catch (error) {
            // With none beside them this is the whole request's answer.
            if (due.length === items.length) throw error;
            // Refused for certain, these are as the first answer has them. Otherwise they may have landed.
            if (!grantRefused(error))
                for (const at of due)
                    all[at] = {
                        id: results[at]!.id,
                        status: 'unanswered',
                        error,
                    } satisfies Unanswered;
        }
        return { ...(answer as object), results: all };
    };
}
type Signed = { args: unknown[]; halves: SignatureHalves | null };
async function signedAnew(args: unknown[], own: OwnSignatures) {
    const old = signaturesIn(args);
    const signed = await own.asNow(old);
    if (signed.tooOld) throw new SignedTooLongAgo(signed.tooOld);
    const { signatures, halves } = signed;
    const now = new Map(old.map((signature, at) => [signature, signatures[at]!]));
    return { args: withSignatures(args, now) as unknown[], halves, moved: !same(old, now) };
}
/*
 * The signature a new item has now, of the one it was handed over with and the one the server says it took. It may have
 * been signed again on its way, by version 3 keys or by later ones, and is in version 2 then: whether that one holds is
 * the reader's to check.
 */
export const signatureTaken = (sent: string, served: string | null | undefined) =>
    served && halfId(served) !== null ? served : sent;

/* A refusal, or an item's, that says the account has moved to version 3 keys since this was signed. */
export function isUpgraded(refused: unknown) {
    if (!refused || typeof refused !== 'object') return false;
    return (refused as { code?: unknown }).code === 'bad-signature' && byEarlierKeys(refused);
}
/* Any refusal that says so, of a record or of a whole form of writing. */
const byEarlierKeys = (refused: unknown) =>
    (refused as { data?: { identity?: unknown } | null } | null)?.data?.identity === 'upgraded';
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
