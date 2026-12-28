import { createHash } from 'node:crypto';
import type { SignedAs, SignedRecord } from '@hushos/crypto/signed-records';
import * as batches from '@hushos/crypto/signature-batch';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    resetDatabase,
} from '../test/helpers';
import { halvesOver, keysOf, onSigningVersion3, penV2, signRecord } from '../test/writing';
import { RequestHalves, wholeSignature, type RowOrigin } from './record-signatures';

/*
 * What the server asks of a record signed in version 2 before it stores it: both halves, by the account that
 * writes, with the keys it has now, over the record as it will stand. Each record here is signed with real keys.
 */
vi.mock('@hushos/crypto/signature-batch', async (original) => {
    const real = await original<typeof batches>();
    return { ...real, verifyBatchRoot: vi.fn(real.verifyBatchRoot) };
});
const checked = vi.mocked(batches.verifyBatchRoot);

let maya: string;
let sam: string;
beforeAll(async () => {
    await resetDatabase();
    [maya, sam] = [(await createTestAccount()).userId, (await createTestAccount()).userId];
    for (const userId of [maya, sam]) {
        await createTestIdentity(userId);
        await onSigningVersion3(userId);
    }
});
afterAll(closeDatabase);

const named = (envelope = 1): SignedRecord => ({
    record: 'metadata',
    statement: {
        workspaceId: '11111111-1111-4111-8111-111111111111',
        nodeId: '22222222-2222-4222-8222-222222222222',
        kind: 'file',
        metadataVersion: 4,
    },
    envelope: new Uint8Array(100).fill(envelope),
});
const name = named();
const writer = (userId: string, keyVersion = 2) =>
    ({ kind: 'account', userId, keyVersion }) as const;
const as = (form: 'written' | 'saved' | 'resealed', keyVersion = 2): SignedAs => ({
    form,
    writer: writer(maya, keyVersion),
});
type Head = Parameters<typeof signRecord>[3];
/* `record` as Maya's app sends it, in a batch between two others. */
async function sent(record: SignedRecord, signedAs: SignedAs, head: Head = {}) {
    const mine = await signRecord(maya, record, signedAs, head);
    const others = [await signRecord(maya, named(7), as('written')), mine];
    others.push(await signRecord(maya, named(8), as('written')));
    return {
        signature: mine.signature,
        halves: await halvesOver(maya, signedAs.writer, others),
    };
}
const formOf = async (
    record: SignedRecord,
    { signature, halves }: { signature: Buffer; halves: RequestHalves },
    by = keysOf(maya),
    origin: RowOrigin | null = null,
) => (await wholeSignature(record, signature, by, halves, origin))?.form ?? null;

describe('a record signed in version 2', () => {
    test.each(['written', 'saved', 'resealed'] as const)(
        'is taken in the form its writer signed: %s',
        async (form) => {
            expect(await formOf(name, await sent(name, as(form)))).toBe(form);
        },
    );

    test('is refused in another form than the one signed', async () => {
        expect(
            await formOf(name, await sent(name, as('resealed'), { form: 'written' })),
        ).toBeNull();
    });

    test('is refused without its lattice half, or with another record’s', async () => {
        const mine = await sent(name, as('written'));
        const none = { ...mine, halves: new RequestHalves() };
        expect(await formOf(name, none)).toBeNull();
        const { halves } = await sent(named(9), as('written'));
        expect(await formOf(name, { ...mine, halves })).toBeNull();
    });

    test('is refused over anything but the record as it is stored', async () => {
        expect(await formOf(named(9), await sent(name, as('written')))).toBeNull();
    });

    test('is refused under keys the account no longer has, or never had', async () => {
        const old = await sent(name, as('written', 1));
        expect(await formOf(name, old)).toBeNull();
        const mine = await sent(name, as('written'));
        const by = keysOf(maya);
        for (const other of [
            { ...by, signingPublicKey: keysOf(sam).signingPublicKey },
            { ...by, mlDsaPublicKey: keysOf(sam).mlDsaPublicKey },
            keysOf(sam),
        ])
            expect(await formOf(name, mine, other)).toBeNull();
        expect(await formOf(name, mine, by)).toBe('written');
    });

    test('is refused where the head names somebody else or another key version than was signed', async () => {
        expect(await formOf(name, await sent(name, as('written'), { version: 3 }))).toBeNull();
        // At the version the head says, too.
        const says = await sent(name, as('written'), { version: 3 });
        expect(await formOf(name, says, keysOf(maya, 3))).toBeNull();
    });

    test('is taken from a link under its own keys, and never as an account’s', async () => {
        const link = {
            kind: 'link',
            linkId: '33333333-3333-4333-8333-333333333333',
            generation: 2,
        } as const;
        const by = { ...keysOf(maya), writer: link };
        const mine = await signRecord(maya, name, { form: 'written', writer: link });
        const halves = await halvesOver(maya, link, [mine]);
        const from = { signature: mine.signature, halves };
        expect(mine.signature).toHaveLength(92);
        expect((await wholeSignature(name, mine.signature, by, halves))?.form).toBe('written');
        expect(await formOf(name, from)).toBeNull();
        const other = { ...by, writer: { ...link, generation: 3 } };
        expect(await wholeSignature(name, mine.signature, other, halves)).toBeNull();
    });
});

test('one request’s batch is checked once, and covers nothing that isn’t in it', async () => {
    const records = [named(1), named(2), named(3)];
    const signed = [];
    for (const record of records) signed.push(await signRecord(maya, record, as('written')));
    const halves = await halvesOver(maya, writer(maya), signed);
    checked.mockClear();
    for (const [at, record] of records.entries())
        expect(await formOf(record, { signature: signed[at]!.signature, halves })).toBe('written');
    expect(checked).toHaveBeenCalledTimes(1);
    const outside = await signRecord(maya, named(4), as('written'));
    expect(await formOf(named(4), { signature: outside.signature, halves })).toBeNull();
    // Nor one the request says has a place in it, once the batch was found good for the others.
    const { statement, envelope } = named(1) as Extract<SignedRecord, { record: 'metadata' }>;
    const pen = penV2(maya);
    const [inside, claimed] = [Buffer.from(envelope), Buffer.alloc(100, 5)];
    const first = await pen.name(statement, inside);
    await pen.name(statement, Buffer.alloc(100, 6));
    const all = await pen.sent();
    const second = await pen.name(statement, claimed);
    const id = createHash('sha256').update(pen.signed[2]!.ed25519).digest();
    all.records.push({ ...all.records[1]!, id });
    const withClaim = new RequestHalves(all);
    expect(await formOf(named(1), { signature: first, halves: withClaim })).toBe('written');
    expect(await formOf(named(5), { signature: second, halves: withClaim })).toBeNull();
    // Found good under Maya's keys, it is still not good under another one.
    const other = { ...keysOf(maya), mlDsaPublicKey: keysOf(sam).mlDsaPublicKey };
    expect(await formOf(named(1), { signature: signed[0]!.signature, halves }, other)).toBeNull();
});

test('a batch whose signature is wrong is checked once, and a place that isn’t in one spoils it for nobody', async () => {
    const records = [named(1), named(2), named(3)];
    const pen = penV2(maya);
    const signatures = [];
    for (const { statement, envelope } of records as Extract<
        SignedRecord,
        { record: 'metadata' }
    >[])
        signatures.push(await pen.name(statement, Buffer.from(envelope)));
    const all = await pen.sent();
    const broken = { ...all.batches[0]!, signature: Buffer.from(all.batches[0]!.signature) };
    broken.signature[9]! ^= 1;
    const wrong = new RequestHalves({ ...all, batches: [broken] });
    checked.mockClear();
    for (const [at, record] of records.entries())
        expect(await formOf(record, { signature: signatures[at]!, halves: wrong })).toBeNull();
    expect(checked).toHaveBeenCalledTimes(1);
    // The first asked about has another one's place, which leads to another root: that says nothing of the rest.
    const [first, ...rest] = all.records;
    const swapped = { ...all, records: [{ ...rest[0]!, id: first!.id }, ...rest] };
    const halves = new RequestHalves(swapped);
    expect(await formOf(records[0]!, { signature: signatures[0]!, halves })).toBeNull();
    expect(await formOf(records[2]!, { signature: signatures[2]!, halves })).toBe('written');
});

describe('a record locked again in a key change', () => {
    /* Sam's record in version 1, kept as Maya changes the file's key. */
    const origin = (): RowOrigin => ({
        signature: new Uint8Array(64).fill(8),
        signerId: sam,
        envelope: new Uint8Array(100).fill(2),
        keyEpoch: 5,
        keyEnvelope: new Uint8Array(72).fill(3),
    });
    const rekeyed = (kept = origin(), version = 1, signature = kept.signature): SignedAs => ({
        form: 'rekeyed',
        writer: writer(maya),
        origin: {
            writer: writer(sam, version),
            envelope: kept.envelope,
            signature,
            keyEpoch: kept.keyEpoch,
            keyEnvelope: kept.keyEnvelope,
            held: true,
        },
    });

    test('is taken over exactly the record the row kept', async () => {
        const mine = await sent(name, rekeyed());
        expect(await formOf(name, mine, keysOf(maya), origin())).toBe('rekeyed');
        expect(await formOf(name, mine)).toBeNull();
        for (const changed of [
            { signature: new Uint8Array(64).fill(9) },
            { signerId: maya },
            { signerId: null },
            { envelope: new Uint8Array(100).fill(9) },
            { keyEpoch: 6 },
            { keyEnvelope: new Uint8Array(72).fill(9) },
        ])
            expect(
                await formOf(name, mine, keysOf(maya), { ...origin(), ...changed }),
                Object.keys(changed)[0],
            ).toBeNull();
    });

    test('is refused where the head says more of the origin than was signed', async () => {
        for (const head of [{ held: false }, { originVersion: 2 }])
            expect(
                await formOf(name, await sent(name, rekeyed(), head), keysOf(maya), origin()),
            ).toBeNull();
    });

    test('names the version the kept signature itself says, where it says one', async () => {
        const own = await signRecord(sam, named(2), { form: 'written', writer: writer(sam, 3) });
        const kept = { ...origin(), signature: own.signature };
        const right = await sent(name, rekeyed(kept, 3, own.ed25519));
        expect(await formOf(name, right, keysOf(maya), kept)).toBe('rekeyed');
        // Signed over the right version, with another one in front of it for whoever reads the row.
        const wrong = await sent(name, rekeyed(kept, 3, own.ed25519), { originVersion: 1 });
        expect(await formOf(name, wrong, keysOf(maya), kept)).toBeNull();
    });
});
