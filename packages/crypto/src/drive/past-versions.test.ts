import sodium from 'libsodium-wrappers';
import { beforeEach, expect, test } from 'vitest';
import { openVersionUnder } from '../groups/rotation-records';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import type { DriveSignedVersion } from '../session';
import { sealVersion } from './drive';
import { historyKeyId, sealHistoryEntry, signHistoryList, type ListSigner } from './history';
import { underPastKey, type PastKey } from './past-versions';
import { digestOf, lineOf, listOf } from './ring';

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
