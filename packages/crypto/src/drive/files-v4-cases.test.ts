import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode } from '../primitives/keys';
import { readWriter, type BatchProof, type Writer } from '../primitives/signature-batch';
import { checkedHashes } from './content-root';
import { decryptSignedChunk } from './content-v4';
import {
    keptIntegrity,
    recordIntegrity,
    wholeIntegrity,
    type KeptForm,
    type OriginVerdicts,
    type RekeyedRow,
    type SignedAs,
    type SignedRecord,
    type SignedVerdict,
    type TrustedWriter,
} from './signed-records';

/*
 * The cases both languages are held to (scripts/files-v4-cases.ts writes them, with every answer stated by
 * hand; `crates/hushos-core/tests/files_v4_cases.rs` reads the same file). An answer that differs between the
 * two would blame a writer on one device and clear them on another.
 */
/* As the file has it: bytes as base64url, a lattice signature by its place in the list of them. */
type Json<T> = T extends Uint8Array
    ? string
    : T extends BatchProof
      ? { signature: number; count: number; index: number; path: string }
      : T extends object
        ? { [Key in keyof T]: Json<T[Key]> }
        : T;
type Trust = { current: string; retired: string[]; seen: boolean } | null;
const cases = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/files-v4-cases.json', import.meta.url),
        'utf8',
    ),
) as {
    keys: Record<string, { writer: Writer; signingPublicKey: string; mlDsaPublicKey: string }>;
    writers: { served: string; is: Writer | null | 'refused' }[];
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
const named = <T extends { name: string }>(list: T[]) =>
    list.map((one) => [one.name, one] as const);

const keysOf = (name: string) => {
    const { writer, signingPublicKey, mlDsaPublicKey } = cases.keys[name]!;
    return {
        writer,
        signingPublicKey: decode(signingPublicKey),
        mlDsaPublicKey: decode(mlDsaPublicKey),
    };
};
const trusted = (trust: Trust): TrustedWriter | null =>
    trust && {
        current: keysOf(trust.current),
        retired: trust.retired.map(keysOf),
        seen: trust.seen,
    };
const bytes = (value: string | null) => (value === null ? null : decode(value));
const recordOf = (signed: Json<SignedRecord>) =>
    ({ ...signed, envelope: decode(signed.envelope) }) as SignedRecord;
const originOf = (origin: Json<RekeyedRow>['origin']) => ({
    ...origin,
    envelope: decode(origin.envelope),
    signature: decode(origin.signature),
    keyEnvelope: decode(origin.keyEnvelope),
});
const asOf = (as: Json<SignedAs>) =>
    (as.form === 'rekeyed' ? { ...as, origin: originOf(as.origin) } : as) as SignedAs;
const proofOf = (proof: Json<BatchProof> | null): BatchProof | null =>
    proof && {
        ...proof,
        signature: decode(cases.latticeSignatures[proof.signature]!),
        path: proof.path ? decode(proof.path) : new Uint8Array(0),
    };

test.each(named(cases.records))('a record: %s', async (_, at) => {
    const [signed, as, signature] = [recordOf(at.signed), asOf(at.as), bytes(at.signature)];
    const by = trusted(at.trusted);
    expect(await recordIntegrity(signed, as, signature, by)).toBe(at.listed);
    expect(await wholeIntegrity(signed, as, signature, proofOf(at.proof), by)).toBe(at.whole);
});

test.each(named(cases.kept))('locked again: %s', async (_, { row, nodeKey, trust, expected }) => {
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
    expect(await keptIntegrity(served, bytes(nodeKey), by)).toEqual(expected);
});

/* One read off the wire is opened first and checked after: both have to be about the same bytes. */
test('a record locked again is judged as it was when it was asked about', async () => {
    const { row, nodeKey, trust } = cases.kept.find((at) => at.name === 'a name, listed')!;
    const signed = {
        ...recordOf(row.signed),
        envelope: Buffer.from(row.signed.envelope, 'base64url'),
    };
    const origin = {
        ...originOf(row.origin),
        envelope: Buffer.from(row.origin.envelope, 'base64url'),
        keyEnvelope: Buffer.from(row.origin.keyEnvelope, 'base64url'),
    };
    const served = { ...row, signed, signature: bytes(row.signature), origin } as RekeyedRow;
    const by = { rekeyer: trusted(trust!.rekeyer), origin: trusted(trust!.origin) };
    const asked = keptIntegrity(served, bytes(nodeKey), by);
    for (const buffer of [signed.envelope, origin.envelope, origin.keyEnvelope]) buffer.fill(0);
    expect(await asked).toEqual({ origin: 'verified', rekeyer: 'verified', bound: true });
});

test.each(cases.writers.map((one) => [one.served, one.is] as const))(
    'a writer served as %s',
    (served, is) => {
        if (is === 'refused') expect(() => readWriter(served)).toThrow('Invalid');
        else expect(readWriter(served)).toEqual(is);
    },
);

test.each(named(cases.chunk.parts))('a chunk: %s', async (_, { part, hashes, opens }) => {
    const { contentKey, plaintext, workspaceId, root } = cases.chunk;
    const object = {
        ...cases.chunk.object,
        contentNonce: decode(cases.chunk.object.contentNonce),
    };
    const content = decode(plaintext);
    const open = async () => {
        const list = await checkedHashes(object, decode(hashes), root);
        const chunk = await decryptSignedChunk(
            decode(part),
            list,
            decode(contentKey),
            object.contentNonce,
            {
                workspaceId,
                objectId: object.objectId,
                index: 0,
                chunkCount: 1,
                plaintextSize: content.length,
                thumbnailBytes: 0,
            },
        );
        return chunk.subarray(0, content.length);
    };
    if (opens) expect(await open()).toEqual(content);
    else await expect(open()).rejects.toThrow('may be damaged');
});
