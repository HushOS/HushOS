import type { HeldHalves } from '../drive/held-halves';
import { namedVersion, readRecordSignature, rowWriter } from '../drive/record-signature';
import { edHalf, isLonger, type ProofOf } from '../drive/row-verdict';
import {
    keptIntegrity,
    mixedIntegrity,
    recordOfRow,
    saysMore,
    type KeptOrigin,
    type OriginVerdicts,
    type SignedRecord,
} from '../drive/signed-records';
import { CryptoError } from '../primitives/errors';
import type { Writer } from '../primitives/signature-batch';
import { versionItHolds } from './kept-writer';
import type { RekeyedRecord } from '../primitives/signatures';
import { isClaimed, pairsIn, versionOnePair } from '../trust/writer-keys';
import {
    asRekeyer,
    groupVerdictOf,
    isInconclusive,
    orUntold,
    type GroupRekeyedVerdict,
    type GroupVerdictWithVia,
    type GroupWriterTrust,
    type Vouched,
} from './group-trust';

/*
 * A record a key change kept in a family folder, where its writer or whoever
 * made the change signed in version 2 (docs/identity-v3-design.md 4). Who wrote
 * it, who locked it again and whether both hold the same are joined in
 * drive/signed-records.ts alone. Here the row is read into what those take, and
 * each answer goes through what the family says of the person
 * (groupRekeyedIntegrityOf is the same for version 1).
 */
export const isKeptInVersion2 = ({ rekeySignature, origin }: RekeyedRecord) =>
    [rekeySignature, origin.signature].some((signature) => signature && isLonger(signature));

/* Somebody the row names: what the family says of them, and this person's own word where it says nothing. */
export type NamedPerson = { trust: GroupWriterTrust; personal: Vouched | null };
type Known = { rekeyer: Vouched | null; origin: Vouched | null };

export async function groupKeptIntegrity(
    given: RekeyedRecord,
    nodeKey: Uint8Array | null,
    rekeyerId: string | null,
    named: { rekeyer: NamedPerson; origin: NamedPerson },
    proofOf: ProofOf,
    halves?: HeldHalves,
): Promise<GroupRekeyedVerdict> {
    const [record, key, { origin: writer, rekeyer: by }] = structuredClone([
        given,
        nodeKey,
        named,
    ] as const);
    const whose = { origin: writer, rekeyer: { ...by, trust: asRekeyer(by.trust) } };
    const known = { rekeyer: keysHeld(whose.rekeyer), origin: keysHeld(whose.origin) };
    const { origin, rekeyer, bound } = await joined(record, key, rekeyerId, known, proofOf, halves)
        .catch((): OriginVerdicts => nothing('unchecked'))
        .finally(() => key?.fill(0));
    const said = async (
        side: 'rekeyer' | 'origin',
        verdict: OriginVerdicts['origin'],
        signed = true,
    ): Promise<GroupVerdictWithVia> => {
        if (verdict === 'by-link') return { integrity: 'unchecked', via: null };
        if (verdict === 'newer-app') return { integrity: verdict, via: null };
        const { trust } = whose[side];
        if (trust.trust === 'untold') return { integrity: 'untold', via: null };
        // Somebody the reader has keys for is no stranger: the pair the row names isn't here.
        const missing =
            (verdict === 'unknown-signer' && known[side]) ||
            (verdict === 'bad-signature' && isInconclusive(trust));
        const by = async () => (missing ? 'unchecked' : verdict);
        return orUntold(trust, await groupVerdictOf(trust, signed, by));
    };
    return {
        // What isn't bound to the present record says nothing of its writer, whoever they are.
        origin:
            bound === true
                ? await said('origin', origin)
                : { integrity: origin === 'by-link' ? 'unchecked' : origin, via: null },
        rekeyer: await said('rekeyer', rekeyer, !!record.rekeySignature),
        bound,
    };
}

/* What nobody's keys are asked about: a change of keys is no record a writer made, whoever signed it. */
function isKeyChange(signature: Uint8Array) {
    try {
        const by = readRecordSignature(signature);
        return by.is === 'v2' && by.form === 'rekeyed';
    } catch {
        return false;
    }
}
const nothing = (verdict: 'newer-app' | 'unchecked'): OriginVerdicts => ({
    origin: verdict,
    rekeyer: verdict,
    bound: null,
});
/* The keys known of them, each under its key version; null for somebody nothing is known of. */
export function keysHeld({ trust, personal }: NamedPerson): Vouched | null {
    if (trust.trust === 'outside') return personal;
    return trust.trust === 'roster' || trust.trust === 'former-member' ? trust : null;
}

async function joined(
    record: RekeyedRecord,
    nodeKey: Uint8Array | null,
    rekeyerId: string | null,
    known: Known,
    proofOf: ProofOf,
    halves?: HeldHalves,
): Promise<OriginVerdicts> {
    const { envelope, rekeySignature } = record;
    const root = record.record === 'version' ? record.contentRoot : null;
    const signed = recordOfRow(record.record, record.statement, envelope, root);
    if (saysMore(signed)) return nothing('newer-app');
    const { signature, signerId } = record.origin;
    if (!signature) return nothing('unchecked');
    const pairsOf = (userId: string | null, by: Vouched | null) =>
        userId && by?.keys ? pairsIn(userId, by.keys, by.signer.seen) : null;
    // A signature that fails under a key version only the list gives says nothing of whoever it names.
    const held = (verdicts: OriginVerdicts, origin: number | null, rekeyer: number | null) => {
        const told = (side: 'origin' | 'rekeyer', version: number | null) => {
            const keys = known[side]?.keys;
            const wrong = verdicts[side] === 'bad-signature';
            return wrong && keys && isClaimed(keys, version) ? 'unchecked' : verdicts[side];
        };
        const { bound } = verdicts;
        // What was swapped is wrong whoever wrote it.
        return {
            bound,
            origin: bound ? told('origin', origin) : verdicts.origin,
            rekeyer: told('rekeyer', rekeyer),
        };
    };
    if (!rekeySignature || !isLonger(rekeySignature)) {
        const verdicts = await mixedIntegrity(
            {
                signed,
                keyEpoch: record.keyEpoch,
                signature: rekeySignature,
                origin: { ...record.origin, signature },
                proof: proofOf(edHalf(signature)),
            },
            nodeKey,
            { rekeyer: known.rekeyer?.signer ?? null, origin: pairsOf(signerId, known.origin) },
            halves,
        );
        return held(verdicts, isKeyChange(signature) ? null : namedVersion(signature), null);
    }
    let by, own;
    try {
        [by, own] = [readRecordSignature(rekeySignature), readRecordSignature(signature)];
    } catch (error) {
        if (error instanceof CryptoError)
            return { ...nothing('unchecked'), rekeyer: 'bad-signature' };
        throw error;
    }
    if (by.is === 'newer' || own.is === 'newer') return nothing('newer-app');
    // It names the kept record's writer by their key version, which has to be the one that record says.
    const version = by.is === 'v2' ? by.originVersion : null;
    if (by.is !== 'v2' || !version || (own.is === 'v2' && own.version !== version))
        return { ...nothing('unchecked'), rekeyer: 'bad-signature' };
    const rekeyer = rowWriter(by, rekeyerId);
    const writer: Writer | null =
        own.is === 'v2'
            ? rowWriter(own, signerId)
            : signerId
              ? { kind: 'account', userId: signerId, keyVersion: version }
              : null;
    // Whose record it is, is nowhere any more, and the change names them: neither can be checked.
    if (!signerId && !(own.is === 'v2' && own.writer === 'link'))
        return { ...nothing('unchecked'), origin: 'unknown-signer' };
    // Nor who locked it; or a change of keys is said to be somebody's work.
    if (!rekeyer || !writer || (own.is === 'v2' && own.form === 'rekeyed'))
        return nothing('unchecked');
    const origin: KeptOrigin = {
        writer,
        envelope: record.origin.envelope,
        signature: own.signature,
        keyEpoch: record.keyEpoch,
        keyEnvelope: record.origin.keyEnvelope,
        held: by.held,
    };
    const form = own.is === 'v2' ? (own.form as Exclude<typeof own.form, 'rekeyed'>) : null;
    const proofs = { rekeyer: proofOf(by.signature), origin: form && proofOf(own.signature) };
    const { keys, signer } = known.origin ?? {};
    const inVersion1 = () => (keys && signer ? versionOnePair(origin.writer, keys, signer) : null);
    const verdicts = await keptIntegrity(
        {
            signed,
            writer: rekeyer,
            signature: by.signature,
            origin,
            form,
            proofs:
                proofs.rekeyer === 'not asked' || proofs.origin === 'not asked'
                    ? 'not asked'
                    : { rekeyer: proofs.rekeyer, origin: proofs.origin },
        },
        nodeKey,
        {
            rekeyer: pairsOf(rekeyerId, known.rekeyer),
            origin: form ? pairsOf(signerId, known.origin) : inVersion1(),
        },
        halves,
    );
    // Whoever locked it again couldn't tell under which of their keys it is: that it is under another one says nothing
    // against them, as it says nothing for them.
    if (verdicts.origin === 'bad-signature' && verdicts.bound && !by.held && !form && known.origin)
        if (
            keys &&
            (await versionItHolds(atOrigin(signed, record), own.signature, known.origin, keys))
        )
            return held({ ...verdicts, origin: 'unchecked' }, version, by.version);
    return held(verdicts, version, by.version);
}
const atOrigin = (signed: SignedRecord, record: RekeyedRecord): SignedRecord => ({
    ...signed,
    envelope: record.origin.envelope,
});
