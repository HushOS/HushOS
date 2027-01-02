import { CryptoError } from '../primitives/errors';
import { copyOf, decode } from '../primitives/keys';
import { proofCopy, sameWriter, type BatchProof } from '../primitives/signature-batch';
import { isLonger, type Integrity } from '../primitives/signatures';
import { halfIdOf, isHalfOver, isPlace } from './half-id';
import type { HeldHalves } from './held-halves';
import { readRecordSignature, rowWriter } from './record-signature';
import {
    recordIntegrity,
    saysMore,
    wholeIntegrity,
    type SignedRecord,
    type SignedVerdict,
    type TrustedWriter,
} from './signed-records';

/*
 * What a page is told of who wrote a record: the verdicts of version 1, and `newer-app` for one signed in a way
 * that came after this app. `by-link` and `rekeyed` (SignedVerdict) stay here: they are no answer to who wrote it.
 */
export type RowVerdict = Integrity | 'newer-app';

/* A row's signature where it is more than that; null for one in version 1, none, or one that isn't readable. */
export function longerSignature(signature: string | null) {
    const bytes = signature ? bytesOf(signature) : null;
    return bytes && isLonger(bytes) ? bytes : null;
}

/* The lattice half that goes with the 64 bytes of an Ed25519 one; null where it isn't here, `not asked` for `edAlone`. */
export type ProofOf = (signature: Uint8Array) => BatchProof | null | 'not asked';
/*
 * For what the Ed25519 half says alone, which is never who wrote a record: only whether its lattice half is the one
 * thing that is missing where it reads `unchecked`.
 */
export const edAlone: ProofOf = () => 'not asked';
/*
 * Whether a verdict by `signatures` leaves open only what the server may still bring, which the core calls `Unasked`:
 * `alone` is the same one by `edAlone`.
 */
export async function leavesOpen(
    integrity: string,
    signatures: (string | null | undefined)[],
    alone: () => Promise<string>,
) {
    if (integrity !== 'unchecked' || !signatures.some((one) => longerSignature(one ?? null)))
        return false;
    return (await alone()) !== 'unchecked';
}
export { edHalf } from './half-id';
export { isLonger } from '../primitives/signatures';

/*
 * The lattice halves as the server hands them out (POST /drive/workspaces/:id/signature-halves). `id` is the SHA-256
 * of the record's Ed25519 half, `batch` its batch's place in `batches`.
 */
export type ServedHalves = {
    batches: readonly { count: number; signature: string }[];
    records: readonly { id: string; batch: number; index: number; path: string }[];
};
/*
 * Those halves by the signature each goes with: the one place where what is served becomes a proof. One that can't be
 * one by its form is as one that isn't here, for it was garbled on its way and says nothing of the writer.
 */
export function proofsIn(halves: ServedHalves | null | undefined): ProofOf {
    const proofs = new Map<string, BatchProof>();
    const batches = (halves?.batches ?? []).map((batch) =>
        isHalfOver(batch) ? { count: batch.count, signature: decode(batch.signature) } : null,
    );
    for (const { id, batch, index, path } of halves?.records ?? []) {
        const over = batches[batch];
        if (over && isPlace(over.count, index, path))
            // A batch of one record has no path.
            proofs.set(id, { ...over, index, path: path ? decode(path) : new Uint8Array() });
    }
    return (signature) => proofs.get(halfIdOf(signature)) ?? null;
}
function bytesOf(value: string) {
    try {
        return decode(value);
    } catch {
        return null;
    }
}

/*
 * Who wrote a row signed in version 2, by both halves. `known`: what this person trusts for the account the row
 * names, null for nobody they know. `writer` null: they know the account, and its pair of keys isn't here.
 *
 * What can't be told is `unchecked`, and accuses nobody: a half that isn't here (`proof` null), and a pair that
 * isn't, since the account may have changed its keys and this device not heard of it. A record locked again is
 * too: its signer's word is for the locking, and who wrote it is keptIntegrity's to say.
 *
 * `held`: the halves that were good before in this session, which take the place of one that isn't here.
 */
export async function versionTwoIntegrity(
    row: {
        signed: SignedRecord;
        signerId: string | null;
        /* As the row has it (record-signature.ts). */
        signature: Uint8Array;
        proof: ReturnType<ProofOf>;
    },
    known: { writer: TrustedWriter | null } | null,
    held?: HeldHalves,
): Promise<RowVerdict> {
    const { signed, signerId } = row;
    const signature = copyOf(row.signature);
    const proof = row.proof && row.proof !== 'not asked' ? proofCopy(row.proof) : row.proof;
    try {
        const by = readRecordSignature(signature);
        if (by.is === 'v1') throw new CryptoError('Invalid signature.');
        if (by.is === 'newer' || saysMore(signed)) return 'newer-app';
        if (by.form === 'rekeyed') return 'unchecked';
        const writer = rowWriter(by, signerId);
        // Nobody serves a link's keys, so its word can't be told from anybody else's.
        if (!writer || writer.kind === 'link' || !known) return 'unknown-signer';
        const trusted = known.writer;
        if (
            !trusted ||
            ![trusted.current, ...trusted.retired].some((keys) => sameWriter(writer, keys.writer))
        )
            return 'unchecked';
        const as = { form: by.form, writer };
        return told(
            proof === 'not asked'
                ? await recordIntegrity(signed, as, by.signature, trusted)
                : await wholeIntegrity(signed, as, by.signature, proof, trusted, held),
        );
    } catch (error) {
        if (!(error instanceof CryptoError)) return 'unchecked';
        return known ? 'bad-signature' : 'unknown-signer';
    }
}
const told = (verdict: SignedVerdict): RowVerdict =>
    verdict === 'rekeyed' || verdict === 'by-link' ? 'unchecked' : verdict;
