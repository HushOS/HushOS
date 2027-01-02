import sodium from 'libsodium-wrappers';
import { describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity, type IdentityEnvelopeV2 } from './account/identity';
import {
    openIdentityV3,
    publicIdentityV3,
    upgradeToV3,
    type AnyIdentityEnvelope,
} from './account/identity-v3';
import { halfId } from './drive/half-id';
import { createOwnSignatures, type RequestHalves } from './drive/own-signatures';
import { createWorkspaceGrant } from './drive/workspace';
import { decode, encode } from './primitives/keys';
import { verifyBatch } from './primitives/signature-batch';
import { signStatement, type SignatureForm } from './primitives/signatures';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from './session';

/*
 * What an account signs, and the lattice halves that go along as the request leaves (drive/own-signatures.ts), on a
 * device of its own: everything is read back by another device of the same account, as the server would serve it.
 */
const OWNER = 'a1a1a1a1-0000-4000-8000-000000000001';
const WS = 'c3c3c3c3-0000-4000-8000-000000000003';
const nodeId = (at: number) => `d4d4d4d4-0000-4000-8000-${String(at).padStart(12, '0')}`;

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;
class TooOld extends Error {
    constructor(readonly signatures: string[]) {
        super('Too old.');
    }
}
type Record = { id: string; metadataEnvelope: string; metadataSignature: string };

async function account() {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const old = (await createIdentity(root, OWNER)) as IdentityEnvelopeV2;
    const { identity: now } = await upgradeToV3(root, OWNER, old);
    const grant = await createWorkspaceGrant(root, OWNER, WS, 1);
    /* A device with the drive open, on the keys before the upgrade or after it. */
    const device = async (version: 2 | 3) => {
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(root, deviceKey, {
            userId: OWNER,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: 'device',
        });
        const session = createCryptoSession();
        let id = 0;
        const call: Call = (operation, input) =>
            session.handle({ id: ++id, operation, input } as Parameters<
                typeof session.handle
            >[0]) as Promise<never>;
        const openAs = (identity: AnyIdentityEnvelope, history: AnyIdentityEnvelope[]) =>
            call('identityOpen', { userId: OWNER, identity, history, refresh: true });
        const upgraded = () => openAs(now, [old]);
        const unlock = async (as: 2 | 3) => {
            await call('restore', { deviceKey, bundle });
            await (as === 3 ? upgraded() : openAs(old, []));
            await call('driveOpenWorkspace', { userId: OWNER, workspaceId: WS, grant });
        };
        await unlock(version);
        /* Folders `from` up to `to`, sealed and signed as the page asks for them. */
        const folders = async (from: number, to: number, signAs?: SignatureForm) => {
            const { nodes } = await call('driveCreateNodes', {
                workspaceId: WS,
                nodes: Array.from({ length: to - from }, (_, at) => ({
                    id: nodeId(from + at),
                    kind: 'folder' as const,
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: { name: 'Project', mime: null, size: null, modified: null },
                    ...(signAs ? { signAs } : {}),
                })),
            });
            return nodes as Record[];
        };
        /* These as one request takes them: signed as the account signs now. */
        const sent = async (records: Record[]) => {
            const signed = await call('driveSignatures', {
                signatures: records.map((each) => each.metadataSignature),
            });
            if (signed.tooOld) throw new TooOld(signed.tooOld);
            const { signatures, halves } = signed;
            return {
                halves,
                records: records.map((each, at) => ({
                    ...each,
                    metadataSignature: signatures[at]!,
                })),
            };
        };
        return { call, upgraded, unlock, lock: () => session.reset(), folders, sent };
    };
    /* What another of the account's devices says of them, with these halves: a new one, which knows of none before. */
    const read = async (records: Record[], halves: RequestHalves | null) => {
        const reader = await device(3);
        const { nodes } = await reader.call('driveVerify', {
            workspaceId: WS,
            signers: {},
            nodes: records.map((each) => ({
                id: each.id,
                kind: 'folder' as const,
                metadataVersion: 1,
                metadataEnvelope: each.metadataEnvelope,
                metadataSigner: OWNER,
                metadataSignature: each.metadataSignature,
                versions: [],
            })),
            ...(halves ? { halves } : {}),
        });
        return nodes.map((node) => node.metadata);
    };
    return { device, read };
}
const size = (record: Record) => decode(record.metadataSignature).length;
const all = (count: number, verdict: string) => Array.from({ length: count }, () => verdict);

describe('on version 3 keys', () => {
    test('a request of 300 records goes in two batches, and every one of them holds', async () => {
        const me = await account();
        const device = await me.device(3);
        const made = await device.folders(0, 300);
        expect(new Set(made.map(size))).toEqual(new Set([76]));
        const { records, halves } = await device.sent(made);
        expect(records).toEqual(made);
        expect(halves!.batches.map((batch) => batch.count)).toEqual([256, 44]);
        expect(await me.read(records, halves)).toEqual(all(300, 'verified'));
        expect(await me.read(records.slice(0, 1), null)).toEqual(['unchecked']);
    });

    test('two requests at the same time each get the halves of their own records alone', async () => {
        const me = await account();
        const device = await me.device(3);
        const [one, other] = await Promise.all([device.folders(0, 2), device.folders(2, 5)]);
        const [first, second] = await Promise.all([device.sent(one), device.sent(other)]);
        expect([first, second].map(({ halves }) => halves!.records.length)).toEqual([2, 3]);
        expect(await me.read(one, first.halves)).toEqual(all(2, 'verified'));
        expect(await me.read(other, second.halves)).toEqual(all(3, 'verified'));
        expect(await me.read(one, second.halves)).toEqual(all(2, 'unchecked'));
    });

    test('a request whose answer was lost goes again with the same signatures', async () => {
        const me = await account();
        const device = await me.device(3);
        const made = await device.folders(0, 2);
        const [first, again] = [await device.sent(made), await device.sent(made)];
        expect(again.records).toEqual(first.records);
        expect(await me.read(again.records, again.halves)).toEqual(all(2, 'verified'));
    });
});

describe('an account that moves to version 3 keys between the signing and the sending', () => {
    test('signs the same records by the new ones', async () => {
        const me = await account();
        const device = await me.device(2);
        const made = await device.folders(0, 2);
        expect(made.map(size)).toEqual([64, 64]);
        expect(await device.sent(made)).toEqual({ records: made, halves: null });
        await device.upgraded();
        const { records, halves } = await device.sent(made);
        expect(records.map(size)).toEqual([76, 76]);
        expect(records.map((each) => each.metadataEnvelope)).toEqual(
            made.map((each) => each.metadataEnvelope),
        );
        expect(await me.read(records, halves)).toEqual(all(2, 'verified'));
    });

    test('vouches for no more than it did before', async () => {
        const me = await account();
        for (const [from, form, verdict] of [
            [0, 'saved', 'saved-from-link'],
            [1, 'resealed', 'resealed'],
        ] as const) {
            const device = await me.device(2);
            const made = await device.folders(from, from + 1, form);
            await device.upgraded();
            const { records, halves } = await device.sent(made);
            expect(await me.read(records, halves)).toEqual([verdict]);
        }
    });
});

test('only what this session signed is given a half', async () => {
    const me = await account();
    const [device, other] = [await me.device(3), await me.device(3)];
    const [mine] = await device.folders(0, 1);
    const [elsewhere] = await other.folders(1, 2);
    const changed = decode(mine!.metadataSignature);
    changed[75]! ^= 1;
    for (const signature of [elsewhere!.metadataSignature, encode(changed), ''])
        await expect(
            device.sent([mine!, { ...mine!, metadataSignature: signature }]),
        ).rejects.toMatchObject({ signatures: [signature] });
    // A lock leaves what was signed behind, and until the keys are open again nothing is signed.
    device.lock();
    await expect(device.sent([mine!])).rejects.toThrow();
    await device.unlock(3);
    await expect(device.sent([mine!])).rejects.toMatchObject({
        signatures: [mine!.metadataSignature],
    });
});

test('a record is signed as it was handed over, by the keys there were, whatever becomes of both', async () => {
    await sodium.ready;
    const pair = sodium.crypto_sign_keypair().privateKey;
    const signer = () => ({
        userId: OWNER,
        keyVersion: 2,
        signingKey: pair.slice(),
        mlDsa: null,
    });
    const record = () => ({
        record: 'metadata' as const,
        statement: {
            workspaceId: WS,
            nodeId: nodeId(1),
            kind: 'folder' as const,
            metadataVersion: 1,
        },
        envelope: new Uint8Array(80).fill(7),
    });
    const own = createOwnSignatures();
    const [by, given] = [signer(), record()];
    const signing = own.sign(by, given);
    by.signingKey.fill(0);
    given.envelope.fill(0);
    given.statement.metadataVersion = 2;
    const signature = await signing;
    // Made again by the next keys, which are the same pair here, it is over the same record still.
    const again = await own.asNow({ ...signer(), keyVersion: 3 }, [signature]);
    expect(again).toMatchObject({ signatures: [signature] });
    expect(signature).toBe(await own.sign(signer(), record()));
});

test('what was signed longest ago is let go first, and what failed isn’t for anything that lands', async () => {
    await sodium.ready;
    const own = createOwnSignatures(undefined, { made: 2, failed: 2 });
    const by = {
        userId: OWNER,
        keyVersion: 2,
        signingKey: sodium.crypto_sign_keypair().privateKey,
        mlDsa: null,
    };
    const signed = (metadataVersion: number) =>
        own.sign(by, {
            record: 'metadata',
            statement: { workspaceId: WS, nodeId: nodeId(1), kind: 'folder', metadataVersion },
            envelope: new Uint8Array(80),
        });
    const here = (signature: string) =>
        own.asNow(by, [signature]).then((now) => !now.tooOld && now.signatures[0] === signature);
    const [one, two] = [await signed(1), await signed(2)];
    await signed(1);
    const three = await signed(3);
    expect([await here(one), await here(two), await here(three)]).toEqual([true, false, true]);

    own.keep([one]);
    const many = [];
    for (let at = 4; at < 10; at++) many.push(await signed(at));
    expect(await here(one)).toBe(true);
    // Those that fail make room among themselves, the one that failed last staying.
    own.keep(many.slice(-2));
    own.keep([many.at(-1)!]);
    expect([await here(one), await here(many.at(-1)!)]).toEqual([false, true]);
});

describe('what a key change signs in version 2', () => {
    /* `many` lists of one item, as `by` signs them. */
    async function changed(many: number) {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const old = (await createIdentity(root, OWNER)) as IdentityEnvelopeV2;
        const { identity } = await upgradeToV3(root, OWNER, old);
        const opened = await openIdentityV3(root, OWNER, identity);
        const by = {
            userId: OWNER,
            keyVersion: identity.keyVersion,
            signingKey: opened.signingKey,
            mlDsa: {
                secretKey: opened.mlDsaSecretKey,
                publicKey: publicIdentityV3(identity).mlDsaPublicKey,
            },
        };
        const own = createOwnSignatures();
        const signed = await Promise.all(
            Array.from({ length: many }, async (_, at) => {
                const message = new TextEncoder().encode(`What was locked again, ${at}`);
                const keys = own.changingKeys(by, nodeId(at % 2))!;
                const signature = await signStatement(message, by.signingKey);
                return { message, signature: keys.kept(signature, message, { form: 'written' }) };
            }),
        );
        return { own, by, signed, signatures: signed.map(({ signature }) => signature) };
    }

    test('goes with a batch for every 256 of a request, and each of them holds', async () => {
        const { own, by, signed, signatures } = await changed(257);
        const { batches, records } = (await own.ofKeyChange(by, signatures))!;
        expect(batches.map(({ count }) => count)).toEqual([256, 1]);
        const writer = { kind: 'account' as const, userId: OWNER, keyVersion: by.keyVersion };
        for (const at of [0, 255, 256]) {
            const { batch, index, path, id } = records[at]!;
            expect(id).toBe(halfId(signatures[at]!));
            const proof = {
                count: batches[batch]!.count,
                signature: decode(batches[batch]!.signature),
                index,
                path: path ? decode(path) : new Uint8Array(),
            };
            const key = decode(by.mlDsa.publicKey);
            expect(await verifyBatch(signed[at]!.message, proof, writer, key)).toBe(true);
        }
    });

    test('has no halves once its item is through, nor by keys that came since, nor where one isn’t of it', async () => {
        const { own, by, signatures } = await changed(2);
        expect(
            await own.ofKeyChange({ ...by, keyVersion: by.keyVersion + 1 }, signatures),
        ).toBeNull();
        expect(await own.ofKeyChange({ ...by, mlDsa: null }, signatures)).toBeNull();
        expect(await own.ofKeyChange(by, [...signatures, 'AAAA'])).toBeNull();
        own.keysChanged([nodeId(1)]);
        expect(await own.ofKeyChange(by, signatures)).toBeNull();
        expect(await own.ofKeyChange(by, signatures.slice(0, 1))).not.toBeNull();
    });
});
