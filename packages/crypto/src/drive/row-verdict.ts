import { CryptoError } from '../primitives/errors';
import { copyOf, decode } from '../primitives/keys';
import { proofCopy, sameWriter, type BatchProof } from '../primitives/signature-batch';
import type { Integrity } from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import { SIGNED_CONTENT_SUITE } from './content-v4';
import { halfIdOf, isHalfOver, isPlace } from './half-id';
import type { HeldHalves } from './held-halves';
import { readRecordSignature, rowWriter } from './record-signature';
import {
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

/*
 * Whether a row's signature, as it is served, is more than version 1's, which is Ed25519 alone. One cut short is
 * no longer than that, and is read as version 1, where it can't hold.
 */
export const isLonger = (signature: Uint8Array) => signature.length > SIZES.writerSignature[1];

/* A row's signature where it is more than that; null for one in version 1, none, or one that isn't readable. */
export function longerSignature(signature: string | null) {
    const bytes = signature ? bytesOf(signature) : null;
    return bytes && isLonger(bytes) ? bytes : null;
}

/* The lattice half that goes with the 64 bytes of an Ed25519 one; null where it isn't here. */
export type ProofOf = (signature: Uint8Array) => BatchProof | null;
export { edHalf } from './half-id';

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
        proof: BatchProof | null;
    },
    known: { writer: TrustedWriter | null } | null,
    held?: HeldHalves,
): Promise<RowVerdict> {
    const { signed, signerId } = row;
    const [signature, proof] = [copyOf(row.signature), row.proof && proofCopy(row.proof)];
    try {
        const by = readRecordSignature(signature);
        if (by.is === 'v1') throw new CryptoError('Invalid signature.');
        // A file in suite 4 says what its bytes are, and no row brings that yet.
        if (
            by.is === 'newer' ||
            (signed.record === 'version' && signed.statement.contentSuite >= SIGNED_CONTENT_SUITE)
        )
            return 'newer-app';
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
        return told(
            await wholeIntegrity(
                signed,
                { form: by.form, writer },
                by.signature,
                proof,
                trusted,
                held,
            ),
        );
    } catch (error) {
        if (!(error instanceof CryptoError)) return 'unchecked';
        return known ? 'bad-signature' : 'unknown-signer';
    }
}
const told = (verdict: SignedVerdict): RowVerdict =>
    verdict === 'rekeyed' || verdict === 'by-link' ? 'unchecked' : verdict;
