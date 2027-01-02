import { createHash, randomBytes, randomUUID } from 'node:crypto';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, test } from 'vitest';
import { encode } from '../primitives/keys';
import { mlDsa87Keypair } from '../primitives/pq-v3';
import { signBatch, type BatchProof, type Writer } from '../primitives/signature-batch';
import { signStatement } from '../primitives/signatures';
import { packRecordSignature } from './record-signature';
import { edHalf, proofsIn, versionTwoIntegrity, type ServedHalves } from './row-verdict';
import {
    recordStatement,
    type RecordForm,
    type SignedAs,
    type SignedRecord,
    type TrustedWriter,
} from './signed-records';

const [USER, WS, NODE, LINK] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const name = (envelope = randomBytes(80)): SignedRecord => ({
    record: 'metadata',
    statement: { workspaceId: WS, nodeId: NODE, kind: 'file', metadataVersion: 1 },
    envelope,
});
const file = (contentSuite = 3): SignedRecord => ({
    record: 'version',
    statement: {
        workspaceId: WS,
        nodeId: NODE,
        versionId: randomUUID(),
        objectId: randomUUID(),
        contentSuite,
    },
    envelope: randomBytes(100),
    bytes: 'unread',
});

type Pair = {
    ed: { publicKey: Uint8Array; privateKey: Uint8Array };
    ml: ReturnType<typeof mlDsa87Keypair>;
};
let [present, earlier]: Pair[] = [];
let known: { writer: TrustedWriter };
const account = (keyVersion: number): Writer => ({ kind: 'account', userId: USER, keyVersion });
const keysOf = ({ ed, ml }: Pair, keyVersion: number) => ({
    writer: account(keyVersion),
    signingPublicKey: ed.publicKey,
    mlDsaPublicKey: ml.publicKey,
});

beforeAll(async () => {
    await sodium.ready;
    const pair = (): Pair => ({
        ed: sodium.crypto_sign_keypair(),
        ml: mlDsa87Keypair(randomBytes(32)),
    });
    [present, earlier] = [pair(), pair()];
    known = { writer: { current: keysOf(present, 3), retired: [keysOf(earlier, 2)] } };
});

/* `record` as a row has it, signed by `by` as whoever `writer` names. */
async function row(
    record: SignedRecord,
    { by = present!, writer = account(3), form = 'written' as Exclude<RecordForm, 'rekeyed'> } = {},
) {
    const as: SignedAs = { form, writer };
    const message = await recordStatement(record, as);
    const { signature, places } = await signBatch([message], writer, by.ml.secretKey);
    return {
        signed: record,
        signerId: writer.kind === 'account' ? writer.userId : null,
        signature: packRecordSignature({
            form,
            writer: writer.kind,
            version: writer.kind === 'account' ? writer.keyVersion : writer.generation,
            linkId: writer.kind === 'link' ? writer.linkId : null,
            originVersion: null,
            held: false,
            signature: await signStatement(message, by.ed.privateKey),
        }),
        proof: { ...places[0]!, signature } as BatchProof | null,
    };
}

describe('a row signed in version 2', () => {
    test('says who wrote it once both halves hold, and in which way', async () => {
        for (const record of [name(), file()])
            expect(await versionTwoIntegrity(await row(record), known)).toBe('verified');
        for (const [form, verdict] of [
            ['saved', 'saved-from-link'],
            ['resealed', 'resealed'],
        ] as const)
            expect(await versionTwoIntegrity(await row(name(), { form }), known)).toBe(verdict);
        const seen = { writer: { ...known.writer, seen: true } };
        expect(await versionTwoIntegrity(await row(name()), seen)).toBe('seen');
        const old = await row(name(), { by: earlier!, writer: account(2) });
        expect(await versionTwoIntegrity(old, known)).toBe('retired-key');
        // The server names people in either case.
        const one = await row(name());
        expect(await versionTwoIntegrity({ ...one, signerId: USER.toUpperCase() }, known)).toBe(
            'verified',
        );
    });

    test('is wrong where either half is, and neither found out nor anybody’s fault without one', async () => {
        const [one, other] = [await row(name()), await row(name())];
        expect(await versionTwoIntegrity({ ...one, proof: other.proof }, known)).toBe(
            'bad-signature',
        );
        expect(await versionTwoIntegrity({ ...one, signature: other.signature }, known)).toBe(
            'bad-signature',
        );
        expect(await versionTwoIntegrity({ ...one, proof: null }, known)).toBe('unchecked');
        // The half that is here is wrong: nothing the server leaves out makes that less so.
        expect(
            await versionTwoIntegrity({ ...one, signature: other.signature, proof: null }, known),
        ).toBe('bad-signature');
        expect(await versionTwoIntegrity({ ...one, signed: name() }, known)).toBe('bad-signature');
    });

    test('is good by the halves as they are served, whatever else of them can’t be read', async () => {
        // Two records of one batch, and one in a batch of its own.
        const [first, second] = [name(), name()];
        const messages = await Promise.all(
            [first, second].map((one) =>
                recordStatement(one, { form: 'written', writer: account(3) }),
            ),
        );
        const batch = await signBatch(messages, account(3), present!.ml.secretKey);
        const alone = await row(name());
        const pair = await Promise.all([first, second].map((one) => row(one)));
        const rows = [...pair, alone];
        const idOf = ({ signature }: { signature: Uint8Array }) =>
            createHash('sha256').update(edHalf(signature)).digest('base64url');
        const place = (at: { index: number; path: Uint8Array }) => ({
            index: at.index,
            path: at.path.length ? encode(at.path) : '',
        });
        const halves: ServedHalves = {
            batches: [
                { count: 2, signature: encode(batch.signature) },
                { count: 1, signature: encode(alone.proof!.signature) },
            ],
            records: [
                { id: idOf(pair[0]!), batch: 0, ...place(batch.places[0]!) },
                { id: idOf(pair[1]!), batch: 0, ...place(batch.places[1]!) },
                { id: idOf(alone), batch: 1, ...place(alone.proof!) },
            ],
        };
        const read = async (served: ServedHalves | null) => {
            const proofOf = proofsIn(served);
            const verdicts = [];
            for (const one of rows)
                verdicts.push(
                    await versionTwoIntegrity(
                        { ...one, proof: proofOf(edHalf(one.signature)) },
                        known,
                    ),
                );
            return verdicts;
        };
        expect(await read(halves)).toEqual(['verified', 'verified', 'verified']);
        expect(await read(null)).toEqual(['unchecked', 'unchecked', 'unchecked']);
        const [one, two, three] = halves.records;
        // What the server garbled or left out is nobody's fault, and takes nothing from the rest.
        const broken = { ...one!, path: '%' };
        expect(await read({ ...halves, records: [broken, { ...two!, batch: 7 }, three!] })).toEqual(
            ['unchecked', 'unchecked', 'verified'],
        );
        // Another record's place under the same signature is no place of this one.
        const swapped = { ...one!, index: two!.index, path: two!.path };
        expect(await read({ ...halves, records: [swapped, two!, three!] })).toEqual([
            'bad-signature',
            'verified',
            'verified',
        ]);
    });

    test('is checked with the pair it names alone', async () => {
        // The present keys, in the name of the earlier ones, and the other way round.
        for (const [by, version] of [
            [present!, 2],
            [earlier!, 3],
        ] as const)
            expect(
                await versionTwoIntegrity(
                    await row(name(), { by, writer: account(version) }),
                    known,
                ),
            ).toBe('bad-signature');
    });

    test('is unchecked where the pair it names isn’t here, and unknown only by somebody unknown', async () => {
        const one = await row(name());
        expect(await versionTwoIntegrity(one, { writer: null })).toBe('unchecked');
        const later = await row(name(), { writer: account(4) });
        expect(await versionTwoIntegrity(later, known)).toBe('unchecked');
        expect(await versionTwoIntegrity(one, null)).toBe('unknown-signer');
        // Whose account is gone, and a link, whose keys nobody serves.
        expect(await versionTwoIntegrity({ ...one, signerId: null }, known)).toBe('unknown-signer');
        const link: Writer = { kind: 'link', linkId: LINK, generation: 1 };
        const sent = { ...(await row(name(), { writer: link })), signerId: USER };
        expect(await versionTwoIntegrity(sent, known)).toBe('unknown-signer');
    });

    test('of a later app’s making blames nobody, whoever it names', async () => {
        const one = await row(name());
        const at = (place: number, value: number) => {
            const signature = Uint8Array.from(one.signature);
            signature[place] = value;
            return signature;
        };
        for (const signature of [at(0, 3), at(1, 9), at(2, 9)])
            for (const who of [known, null])
                expect(await versionTwoIntegrity({ ...one, signature }, who)).toBe('newer-app');
        // A file whose signature covers its bytes, and a row that doesn’t bring their root.
        expect(await versionTwoIntegrity({ ...one, signed: file(4) }, known)).toBe('newer-app');
        // Cut short, it is nobody's word, and no later app's.
        const short = one.signature.slice(0, 70);
        expect(await versionTwoIntegrity({ ...one, signature: short }, known)).toBe(
            'bad-signature',
        );
        expect(await versionTwoIntegrity({ ...one, signature: short }, null)).toBe(
            'unknown-signer',
        );
    });

    test('that was locked again doesn’t say who wrote it, however good its own signature is', async () => {
        const record = name();
        const as: SignedAs = {
            form: 'rekeyed',
            writer: account(3),
            origin: {
                writer: account(2),
                envelope: randomBytes(80),
                signature: randomBytes(64),
                keyEpoch: 2,
                keyEnvelope: randomBytes(72),
                held: true,
            },
        };
        const message = await recordStatement(record, as);
        const batch = await signBatch([message], as.writer, present!.ml.secretKey);
        const signature = packRecordSignature({
            form: 'rekeyed',
            writer: 'account',
            version: 3,
            linkId: null,
            originVersion: 2,
            held: true,
            signature: await signStatement(message, present!.ed.privateKey),
        });
        const proof = { ...batch.places[0]!, signature: batch.signature };
        expect(
            await versionTwoIntegrity({ signed: record, signerId: USER, signature, proof }, known),
        ).toBe('unchecked');
    });
});
