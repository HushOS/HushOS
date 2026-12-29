import { readFileSync } from 'node:fs';
import { decode } from '../primitives/keys';
import type { BatchProof, Writer } from '../primitives/signature-batch';
import type {
    KeptForm,
    MixedRow,
    OriginVerdicts,
    RekeyedRow,
    SignedAs,
    SignedRecord,
    SignedVerdict,
    TrustedWriter,
} from './signed-records';

/* The shared cases of files-v4-cases.test.ts, as the functions take them. */

/* As the file has it: bytes as base64url, a lattice signature by its place in the list of them. */
type Json<T> = T extends Uint8Array
    ? string
    : T extends BatchProof
      ? { signature: number; count: number; index: number; path: string }
      : T extends object
        ? { [Key in keyof T]: Json<T[Key]> }
        : T;
type Trust = {
    current: string;
    retired: string[];
    seen: boolean;
    onlyVersion2: string[];
} | null;
export const cases = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/files-v4-cases.json', import.meta.url),
        'utf8',
    ),
) as {
    keys: Record<string, { writer: Writer; signingPublicKey: string; mlDsaPublicKey: string }>;
    records: {
        name: string;
        signed: Json<SignedRecord>;
        as: Json<SignedAs>;
        signature: string | null;
        proof: Json<BatchProof> | null;
        trusted: Trust;
        listed: SignedVerdict;
        whole: SignedVerdict;
    }[];
    kept: {
        name: string;
        row: Json<RekeyedRow> & { form: KeptForm };
        nodeKey: string | null;
        trust: { rekeyer: Trust; origin: Trust } | null;
        expected: OriginVerdicts;
    }[];
    mixed: {
        name: string;
        row: Json<MixedRow>;
        nodeKey: string | null;
        trust: { rekeyer: Trust; origin: Trust } | null;
        expected: OriginVerdicts;
    }[];
    chunk: {
        contentKey: string;
        object: { objectId: string; contentNonce: string; objectBytes: number };
        plaintext: string;
        workspaceId: string;
        root: string;
        parts: { name: string; part: string; hashes: string; opens: boolean }[];
    };
    latticeSignatures: string[];
};
export const named = <T extends { name: string }>(list: T[]) =>
    list.map((one) => [one.name, one] as const);

const keysOf = (name: string) => {
    const { writer, signingPublicKey, mlDsaPublicKey } = cases.keys[name]!;
    return {
        writer,
        signingPublicKey: decode(signingPublicKey),
        mlDsaPublicKey: decode(mlDsaPublicKey),
    };
};
export const trusted = (trust: Trust): TrustedWriter | null =>
    trust && {
        current: keysOf(trust.current),
        retired: trust.retired.map(keysOf),
        seen: trust.seen,
        onlyVersion2: trust.onlyVersion2.map((name) => keysOf(name).signingPublicKey),
    };
export const bytes = (value: string | null) => (value === null ? null : decode(value));
export const recordOf = (signed: Json<SignedRecord>) =>
    ({ ...signed, envelope: decode(signed.envelope) }) as SignedRecord;
const originOf = (origin: Json<RekeyedRow>['origin']) => ({
    ...origin,
    envelope: decode(origin.envelope),
    signature: decode(origin.signature),
    keyEnvelope: decode(origin.keyEnvelope),
});
export const asOf = (as: Json<SignedAs>) =>
    (as.form === 'rekeyed' ? { ...as, origin: originOf(as.origin) } : as) as SignedAs;
export const proofOf = (proof: Json<BatchProof> | null): BatchProof | null =>
    proof && {
        ...proof,
        signature: decode(cases.latticeSignatures[proof.signature]!),
        path: proof.path ? decode(proof.path) : new Uint8Array(0),
    };
export const keptOf = ({ row, nodeKey, trust }: (typeof cases)['kept'][number]) => {
    const served: RekeyedRow = {
        ...row,
        signed: recordOf(row.signed),
        signature: bytes(row.signature),
        origin: originOf(row.origin),
        proofs:
            row.proofs === 'not asked'
                ? row.proofs
                : {
                      rekeyer: proofOf(row.proofs.rekeyer),
                      origin: proofOf(row.proofs.origin),
                  },
    };
    const by = trust && { rekeyer: trusted(trust.rekeyer), origin: trusted(trust.origin) };
    return [served, bytes(nodeKey), by] as const;
};
/* Whoever locked it is a member on version 2: a reader goes by their Ed25519 keys, whichever version those had. */
export const mixedOf = ({ row, nodeKey, trust }: (typeof cases)['mixed'][number]) => {
    const served: MixedRow = {
        ...row,
        signed: recordOf(row.signed),
        signature: bytes(row.signature),
        origin: {
            ...row.origin,
            envelope: decode(row.origin.envelope),
            signature: decode(row.origin.signature),
            keyEnvelope: decode(row.origin.keyEnvelope),
        },
        proof: row.proof === 'not asked' ? row.proof : proofOf(row.proof),
    };
    const rekeyer = trust && trusted(trust.rekeyer);
    const by = trust && {
        rekeyer: rekeyer && {
            current: rekeyer.current.signingPublicKey,
            retired: rekeyer.retired.map((keys) => keys.signingPublicKey),
            seen: rekeyer.seen,
        },
        origin: trusted(trust.origin),
    };
    return [served, bytes(nodeKey), by] as const;
};
