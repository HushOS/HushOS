import sodium from 'libsodium-wrappers';
import { beforeEach, describe, expect, test } from 'vitest';
import { openVersionUnder } from '../groups/rotation-records';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { mlDsa87Keypair } from '../primitives/pq-v3';
import { signBatch, type BatchProof } from '../primitives/signature-batch';
import type { DriveSignedVersion } from '../session';
import { sealVersion } from './drive';
import type { PersonKeys } from '../trust/writer-keys';
import { createHeldHalves } from './held-halves';
import { historyKeyId, sealHistoryEntry, signHistoryList, type ListSigner } from './history';
import { listsInVersion2 } from './list-signers';
import { underPastKey, type PastKey } from './past-versions';
import { packRecordSignature } from './record-signature';
import { digestOf, lineOf, lineOn, listOf } from './ring';
import { sealVersionRecord } from './stored-content';
import { edAlone, type ProofOf } from './row-verdict';

/* A file at epoch 2 with a past key from epoch 1, closed by the owner over one version. */
const at = {
    workspaceId: '0b0e7a52-6a6d-4a5b-8a43-0d1f3f0f7c11',
    nodeId: '5a5b1f0e-3f0c-4f0e-9d0b-6a1f7f0b2c22',
};
const OWNER = '11111111-1111-4111-8111-111111111111';
const WRITER = '22222222-2222-4222-8222-222222222222';
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

let present: Uint8Array;
let old: Uint8Array;
let owner: { publicKey: Uint8Array; privateKey: Uint8Array };
let version: DriveSignedVersion & { pastKey: PastKey };
let contentKey: Uint8Array;
let signers: ListSigner;

async function under(key: Uint8Array, n: number) {
    const [id, objectId] = [1, 2].map(
        (part) => `aaaaaaaa-0000-4000-8000-${String(n * 10 + part).padStart(12, '0')}`,
    );
    const ctx = { ...at, versionId: id!, objectId: objectId!, suite: 3 };
    const record = { contentKey, plaintextSize: 5, thumbnailBytes: 0 };
    return {
        id: id!,
        objectId: objectId!,
        contentSuite: 3,
        plaintextSize: null,
        contentKeyEnvelope: encode(await sealVersion(record, key, ctx)),
        signer: WRITER,
        signature: encode(random(64)),
    };
}
async function closed(
    over: Awaited<ReturnType<typeof under>>[],
    signingKey = owner.privateKey,
): Promise<{ row: PastKey; digest: Uint8Array }> {
    const keyId = await historyKeyId(old);
    const listed = listOf(
        new Uint8Array(0),
        (await Promise.all(over.map(lineOf))).map((line) => line!),
    );
    const { signature, statementDigest } = await signHistoryList(
        {
            version: 1,
            ...at,
            closes: { key: keyId },
            signer: { userId: OWNER, keyVersion: 1 },
        },
        over.length,
        await digestOf(listed),
        signingKey,
    );
    const row = {
        keyId: encode(keyId),
        keyEnvelope: await entry(statementDigest),
        keyEpoch: 2,
        ofEpoch: 1,
        listed: encode(listed),
        signerId: OWNER,
        signerKeyVersion: 1,
        signature: encode(signature),
    };
    return { row, digest: statementDigest };
}
async function entry(list: Uint8Array | null) {
    const ctx = { ...at, keyId: await historyKeyId(old), keyEpoch: 2 };
    return encode(
        await sealHistoryEntry(ctx, present, { key: old, list, upgrade: null, reserved: null }),
    );
}
beforeEach(async () => {
    await sodium.ready;
    owner = sodium.crypto_sign_keypair();
    [present, old, contentKey] = [random(32), random(32), random(32)];
    signers = { keys: [random(32), owner.publicKey], linksLoaded: true };
    const record = await under(old, 1);
    version = { ...record, pastKey: (await closed([record])).row };
});
const listed = async (signerOf: () => ListSigner = () => signers) =>
    (await underPastKey(at, present, version, signerOf))?.listed;
const opens = async () => {
    const opened = await openVersionUnder(present, at.workspaceId, at.nodeId, {
        ...version,
        plaintextSize: null,
    });
    expect(encode(opened.contentKey)).toBe(encode(contentKey));
};

test('a version under a past key opens through its entry, and is on the list by any key the owner has had', async () => {
    await opens();
    const found = (await underPastKey(at, present, version, () => signers))!;
    expect([encode(found.key!), found.epoch, found.listed]).toEqual([encode(old), 1, 'listed']);
});

test('one under the present key needs no list, whatever key it is served with', async () => {
    const { pastKey } = version;
    version = { ...(await under(present, 1)), pastKey };
    await opens();
    expect(await underPastKey(at, present, version, () => null)).toBeNull();
});

test('one put under the key later is not on its list, though it opens', async () => {
    const { pastKey } = version;
    version = { ...(await under(old, 2)), pastKey };
    await opens();
    expect(await listed()).toBe('unlisted');
    // Nor on another one that the owner signed for the same key: the entry names the first.
    const { row } = await closed([version as never]);
    version.pastKey = { ...row, keyEnvelope: pastKey.keyEnvelope };
    expect(await listed()).toBe('unlisted');
});

test('a version of the list with another writer, signature or record isn’t the one listed', async () => {
    const was = version;
    for (const change of [
        { signer: OWNER },
        { signature: encode(random(64)) },
        { contentKeyEnvelope: (await under(old, 1)).contentKeyEnvelope },
    ]) {
        version = { ...was, ...change };
        expect(await listed()).toBe('unlisted');
    }
});

test('a list by somebody who may not close a key here, or none, confirms nothing', async () => {
    expect(await listed(() => null)).toBe('unlisted');
    const { row } = await closed([version as never], sodium.crypto_sign_keypair().privateKey);
    const good = version.pastKey;
    version.pastKey = row;
    expect(await listed()).toBe('unlisted');
    version.pastKey = { ...good, keyEnvelope: await entry(null) };
    expect(await listed()).toBe('unlisted');
});

test('whose signature it is can’t always be told: then nothing is said against the version', async () => {
    expect(await listed(() => 'unchecked')).toBe('unchecked');
    expect(await listed(() => ({ keys: [random(32)], linksLoaded: false }))).toBe('unchecked');
});

test('without the file’s key nothing is said of what the version is under', async () => {
    expect((await underPastKey(at, null, version, () => signers))?.listed).toBe('unchecked');
});

test('without the past key it doesn’t open, and nothing is confirmed', async () => {
    const good = version.pastKey;
    for (const keyEnvelope of [null, encode(random(136))]) {
        version.pastKey = { ...good, keyEnvelope };
        // As for any item that doesn't open, not as a fault of the app's.
        await expect(opens()).rejects.toThrow(CryptoError);
        const found = (await underPastKey(at, present, version, () => signers))!;
        expect([found.key, found.listed]).toEqual([null, 'unchecked']);
    }
    // Nor one that is under a third key.
    version = { ...(await under(random(32), 3)), pastKey: good };
    expect((await underPastKey(at, present, version, () => signers))!.key).toBeNull();
    expect(decode(good.keyId)).toHaveLength(16);
});

/* The same list as an account on version 3 keys closes a key with it: one signature of version 2, and a lattice half. */
describe('a list of version 2', () => {
    const larger = mlDsa87Keypair(new Uint8Array(32).fill(5));
    let half: BatchProof;
    const person = (keyVersion = 2): PersonKeys => ({
        current: {
            keyVersion,
            signingPublicKey: encode(owner.publicKey),
            mlDsaPublicKey: encode(larger.publicKey),
        },
        retired: [],
    });
    const by =
        (proofOf: ProofOf, keys = person(), held?: Parameters<typeof listsInVersion2>[2]) =>
        (): ListSigner => ({
            // A list of version 2 is never held to these.
            keys: [owner.publicKey],
            linksLoaded: true,
            inVersion2: listsInVersion2(keys, proofOf, held),
        });
    async function closedInVersion2(
        { as = 2, over = version }: { as?: number; over?: typeof version } = {},
        signingKey = owner.privateKey,
    ) {
        const keyId = await historyKeyId(old);
        const listed = listOf(new Uint8Array(0), [
            (await lineOn({ ...over, plaintextSize: null }, 2))!,
        ]);
        const signer = { userId: OWNER, keyVersion: as };
        const { signature, statement, statementDigest } = await signHistoryList(
            { version: 2, ...at, closes: { key: keyId }, signer },
            1,
            await digestOf(listed),
            signingKey,
        );
        const batch = await signBatch(
            [random(40), statement],
            { kind: 'account', ...signer },
            larger.secretKey,
        );
        half = { ...batch.places[1]!, signature: batch.signature };
        const row = packRecordSignature({
            form: 'written',
            writer: 'account',
            version: as,
            linkId: null,
            originVersion: null,
            held: false,
            signature,
        });
        version.pastKey = {
            keyId: encode(keyId),
            keyEnvelope: await entry(statementDigest),
            keyEpoch: 2,
            ofEpoch: 1,
            listed: encode(listed),
            signerId: OWNER,
            signerKeyVersion: as,
            signature: encode(row),
        };
    }
    const found = async (signerOf: () => ListSigner) => {
        const under = (await underPastKey(at, present, version, signerOf, by(edAlone)))!;
        return [under.listed, under.waits === true];
    };
    beforeEach(() => closedInVersion2());

    test('has its version on it with the half that goes with it', async () => {
        expect(await found(by(() => half))).toEqual(['listed', false]);
    });

    test('waits for a half that isn’t here, and says nothing meanwhile', async () => {
        expect(await found(by(() => null))).toEqual(['unchecked', true]);
        // Once one was good in this session, it is.
        const held = createHeldHalves();
        await found(by(() => half, person(), held));
        expect(await found(by(() => null, person(), held))).toEqual(['listed', false]);
    });

    test('with another’s half, or signed by another’s key, is nobody’s', async () => {
        const good = half;
        expect(await found(by(() => ({ ...good, signature: random(4627) })))).toEqual([
            'unlisted',
            false,
        ]);
        await closedInVersion2({}, sodium.crypto_sign_keypair().privateKey);
        expect(await found(by(() => half))).toEqual(['unlisted', false]);
        expect(await found(by(() => null))).toEqual(['unlisted', false]);
    });

    test('doesn’t have one that was put under the key later, or another’s record of it', async () => {
        const { pastKey } = version;
        for (const change of [await under(old, 2), { signature: encode(random(64)) }]) {
            version = { ...version, ...change, pastKey };
            expect(await found(by(() => half))).toEqual(['unlisted', false]);
        }
    });

    test('has a file in suite 4 on it with the stored bytes its row names, and says nothing where the row names none', async () => {
        const ctx = { ...at, versionId: version.id, objectId: version.objectId };
        const record = { suite: 4, contentKey, plaintextSize: 5, thumbnailBytes: 0 };
        const sealed = await sealVersionRecord({ ...record, thumbnailHash: null }, old, ctx);
        const contentRoot = encode(random(32));
        const row = { contentSuite: 4, contentKeyEnvelope: encode(sealed), contentRoot };
        version = { ...version, ...row };
        await closedInVersion2();
        const signed = version;
        expect(await found(by(() => half))).toEqual(['listed', false]);
        version = { ...signed, contentRoot: encode(random(32)) };
        expect(await found(by(() => half))).toEqual(['unlisted', false]);
        const { contentRoot: _, ...bare } = signed;
        version = bare as typeof version;
        expect(await found(by(() => half))).toEqual(['unchecked', false]);
    });

    test('by keys of theirs that aren’t here, or that others alone say are theirs, isn’t told', async () => {
        expect(await found(by(() => half, person(3)))).toEqual(['unchecked', true]);
        expect(await listed(() => ({ keys: [owner.publicKey], linksLoaded: true }))).toBe(
            'unchecked',
        );
        const { current } = person();
        const without = { current: { ...current, mlDsaPublicKey: null }, retired: [] };
        expect((await found(by(() => half, without)))[0]).toBe('unchecked');
        const others = encode(sodium.crypto_sign_keypair().publicKey);
        const claimed = { ...current, signingPublicKey: others, claimed: true };
        expect((await found(by(() => half, { current: claimed, retired: [] })))[0]).toBe(
            'unchecked',
        );
        // Said of their own keys it is wrong.
        const own = { ...current, signingPublicKey: others };
        expect((await found(by(() => half, { current: own, retired: [] })))[0]).toBe('unlisted');
    });

    test('a row that names another key version than the signature does is nobody’s', async () => {
        version.pastKey.signerKeyVersion = 1;
        expect(await found(by(() => half))).toEqual(['unlisted', false]);
    });
});
