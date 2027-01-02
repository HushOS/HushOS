import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, test } from 'vitest';
import { packRecordSignature } from '../drive/record-signature';
import { recordStatement, type SignedRecord } from '../drive/signed-records';
import { encode } from '../primitives/keys';
import { metadataStatement, signStatement } from '../primitives/signatures';
import type { IdentityKeys } from '../trust/writer-keys';
import type { Vouched } from './group-trust';
import { keptWriter } from './kept-writer';

/*
 * Whom a key change says wrote a record it locks again. Said wrongly, a reader calls a good signature somebody's wrong
 * one; and `held` is this device's word to everybody who can't check for themselves, so it may be said of nothing else.
 */
const WRITER = 'a1a1a1a1-0000-4000-8000-000000000001';
type Pair = { publicKey: Uint8Array; privateKey: Uint8Array };
let present: Pair;
let before: Pair;
let other: Pair;
beforeAll(async () => {
    await sodium.ready;
    present = sodium.crypto_sign_keypair();
    before = sodium.crypto_sign_keypair();
    other = sodium.crypto_sign_keypair();
});
const statement = {
    workspaceId: 'c3c3c3c3-0000-4000-8000-000000000003',
    nodeId: 'd4d4d4d4-0000-4000-8000-000000000004',
    kind: 'folder' as const,
    metadataVersion: 1,
};
const record = (): SignedRecord => ({
    record: 'metadata',
    statement: { ...statement },
    envelope: new Uint8Array(80).fill(7),
});
const inVersion1 = async (by: Pair) =>
    signStatement(await metadataStatement(statement, record().envelope), by.privateKey);
const inVersion2 = async (by: Pair, keyVersion: number) => {
    const writer = { kind: 'account' as const, userId: WRITER, keyVersion };
    const message = await recordStatement(record(), { form: 'written', writer });
    return packRecordSignature({
        form: 'written',
        writer: 'account',
        version: keyVersion,
        linkId: null,
        originVersion: null,
        held: false,
        signature: await signStatement(message, by.privateKey),
    });
};
const keys = (keyVersion: number, by: Pair, more: Partial<IdentityKeys> = {}): IdentityKeys => ({
    keyVersion,
    signingPublicKey: encode(by.publicKey),
    mlDsaPublicKey: null,
    ...more,
});
/* Keys 4 now, as keys 3 before the upgrade, which has the same Ed25519 key; keys 1 before they started over. */
const known = (more: { one?: Partial<IdentityKeys>; never?: Pair } = {}): Vouched => ({
    signer: {
        current: present.publicKey,
        retired: [before.publicKey],
        onlyVersion2: more.never ? [more.never.publicKey] : [],
    },
    keys: { current: keys(4, present), retired: [keys(3, present), keys(1, before, more.one)] },
});
const said = async (signature: Uint8Array, of: Vouched | null | 'no answer' = known()) => {
    const kept = await keptWriter(record(), { signerId: WRITER, signature }, async () => {
        if (of === 'no answer') throw new Error('Offline.');
        return of;
    });
    if (kept)
        expect(kept.writer).toEqual({ kind: 'account', userId: WRITER, keyVersion: kept.version });
    return kept && [kept.version, kept.held];
};

describe('a record in version 1', () => {
    test('is under the key version it holds under, the present one first', async () => {
        expect(await said(await inVersion1(present))).toEqual([4, true]);
        expect(await said(await inVersion1(before))).toEqual([1, true]);
    });

    test('is under the newest of the replaced ones that have its key, in whichever order they come', async () => {
        const one = { signer: { current: other.publicKey, retired: [before.publicKey] } };
        const [now, two, three] = [keys(4, other), keys(2, before), keys(3, before)];
        for (const retired of [
            [keys(1, present), two, three],
            [three, two, keys(1, present)],
        ])
            expect(
                await said(await inVersion1(before), { ...one, keys: { current: now, retired } }),
            ).toEqual([3, true]);
    });

    test('that isn’t good by keys known here goes along, and nobody vouches for it', async () => {
        const signature = await inVersion1(before);
        expect(await said(await inVersion1(other))).toEqual([4, false]);
        expect(await said(signature, known({ one: { claimed: true } }))).toEqual([1, false]);
        // Those keys never signed version 1.
        expect(await said(signature, known({ never: before }))).toEqual([4, false]);
        for (const nobody of [null, 'no answer'] as const)
            expect(await said(signature, nobody)).toEqual([1, false]);
    });
});

describe('a record in version 2', () => {
    test('is under the version it names, whether that can be told or not', async () => {
        expect(await said(await inVersion2(present, 4))).toEqual([4, true]);
        expect(await said(await inVersion2(before, 1))).toEqual([1, true]);
        expect(await said(await inVersion2(other, 4))).toEqual([4, false]);
        expect(await said(await inVersion2(present, 9))).toEqual([9, false]);
        expect(await said(await inVersion2(before, 1), known({ one: { claimed: true } }))).toEqual([
            1,
            false,
        ]);
        expect(await said(await inVersion2(present, 4), 'no answer')).toEqual([4, false]);
    });

    test('of a later form, or already one of a key change, names nobody', async () => {
        const signature = await inVersion2(present, 4);
        const [later, again] = [signature.slice(), signature.slice()];
        later[0] = 3;
        again[1] = 4;
        new DataView(again.buffer).setUint32(8, 1);
        expect(await said(later)).toBeNull();
        expect(await said(again)).toBeNull();
    });
});

test('a link is named by its own signature, and by nothing where that isn’t one', async () => {
    const linkId = 'e5e5e5e5-0000-4000-8000-000000000005';
    const signature = packRecordSignature({
        form: 'written',
        writer: 'link',
        version: 2,
        linkId,
        originVersion: null,
        held: false,
        signature: new Uint8Array(64).fill(5),
    });
    const nobody = async () => {
        throw new Error('No account is asked about.');
    };
    const named = (by: Uint8Array) =>
        keptWriter(record(), { signerId: null, signature: by }, nobody);
    // Its keys aren't known here, so nobody is told that it is good.
    expect(await named(signature)).toEqual({
        writer: { kind: 'link', linkId, generation: 2 },
        version: 2,
        held: false,
    });
    expect(await named(await inVersion1(present))).toBeNull();
    expect(await named(await inVersion2(present, 4))).toBeNull();
});

test('it is told of the record as it was handed over', async () => {
    const [given, signature] = [record(), await inVersion2(present, 4)];
    const telling = keptWriter(given, { signerId: WRITER, signature }, async () => known());
    given.envelope.fill(0);
    signature.fill(0);
    expect(await telling).toMatchObject({ version: 4, held: true });
});
