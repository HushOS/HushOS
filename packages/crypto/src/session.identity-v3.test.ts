import { describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import {
    createIdentity,
    publicIdentity,
    type IdentityEnvelope,
    type IdentityEnvelopeV2,
} from './account/identity';
import {
    openIdentityV3,
    publicIdentityV3,
    upgradeToV3,
    verifyReplacementLink,
    type AnyIdentityEnvelope,
    type IdentityEnvelopeV3,
} from './account/identity-v3';
import { createWorkspaceGrant } from './drive/workspace';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from './session';

/*
 * An account whose own identity is on version 3, on a device that did not make
 * the upgrade: it reads the identity as the server keeps it, with the version 2
 * one in its history. What it must still do is everything it did before.
 */

const OWNER = 'a1a1a1a1-0000-4000-8000-000000000001';
const GUEST = 'b2b2b2b2-0000-4000-8000-000000000002';
const WS = 'c3c3c3c3-0000-4000-8000-000000000003';
const FOLDER = 'd4d4d4d4-0000-4000-8000-000000000004';
const at = { workspaceId: WS, nodeId: FOLDER, keyEpoch: 1 };

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;

async function unlocked(userId: string, root: Uint8Array<ArrayBuffer>): Promise<Call> {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId,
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
    await call('restore', { deviceKey, bundle });
    return call;
}

async function account(userId: string) {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const old = (await createIdentity(root, userId)) as IdentityEnvelopeV2;
    const { identity: now, link } = await upgradeToV3(root, userId, old);
    const open = async (identity: AnyIdentityEnvelope, history: AnyIdentityEnvelope[] = []) => {
        const call = await unlocked(userId, root);
        const opened = await call('identityOpen', { userId, identity, history });
        return Object.assign(call, { opened });
    };
    return { userId, root, old, now, link, open };
}

/* `who`'s device with a folder of theirs open. */
async function withFolder(who: Awaited<ReturnType<typeof account>>, call: Call) {
    const grant = await createWorkspaceGrant(who.root, who.userId, WS, 1);
    await call('driveOpenWorkspace', { userId: who.userId, workspaceId: WS, grant });
    await call('driveCreateNodes', {
        workspaceId: WS,
        nodes: [
            {
                id: FOLDER,
                kind: 'folder',
                parentId: WS,
                parentKeyEpoch: 1,
                keyEpoch: 1,
                metadata: { name: 'Project', mime: null, size: null, modified: null },
            },
        ],
    });
}

const share = (
    call: Call,
    to: { encryptionPublicKey: string; kemPublicKey: string; keyVersion: number },
) =>
    call('driveSealShare', {
        ...at,
        granterUserId: OWNER,
        granteeUserId: GUEST,
        granteePublicKey: to.encryptionPublicKey,
        granteeKemPublicKey: to.kemPublicKey,
        granteeKeyVersion: to.keyVersion,
    });

const take = (
    call: Call,
    shareEnvelope: string,
    from: { signingPublicKey: string; mlDsaPublicKey: string; keyVersion: number },
) =>
    call('driveOpenShare', {
        ...at,
        granterUserId: OWNER,
        granteeUserId: GUEST,
        granterKeyVersion: from.keyVersion,
        granterSigningPublicKey: from.signingPublicKey,
        granterMlDsaPublicKey: from.mlDsaPublicKey,
        shareEnvelope,
    });

const flipped = (value: string) => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);

describe('an account’s own version 3 identity', () => {
    test('opens as served, with the keys it replaced still opening what was sealed to them', async () => {
        const [owner, guest] = await Promise.all([account(OWNER), account(GUEST)]);
        const theirs = await owner.open(owner.now, [owner.old]);
        expect(theirs.opened).toEqual({
            keyVersion: 2,
            identityVersion: 3,
            encryptionPublicKey: owner.now.encryptionPublicKey,
            signingPublicKey: owner.old.signingPublicKey,
            mlDsaPublicKey: owner.now.mlDsa.publicKey,
            kemPublicKey: owner.now.kem.publicKey,
            history: [
                {
                    keyVersion: 1,
                    encryptionPublicKey: owner.old.encryptionPublicKey,
                    signingPublicKey: owner.old.signingPublicKey,
                },
            ],
        });
        await withFolder(owner, theirs);
        const from = publicIdentityV3(owner.now);
        // What the owner's new keys sign opens for somebody on either version.
        const toOld = await share(theirs, publicIdentity(guest.old));
        const toNow = await share(theirs, publicIdentityV3(guest.now));
        await take(await guest.open(guest.old), toOld.shareEnvelope, from);
        await take(await guest.open(guest.now, [guest.old]), toNow.shareEnvelope, from);
        // Sealed to the guest's keys from before their upgrade: their history opens it.
        await take(await guest.open(guest.now, [guest.old]), toOld.shareEnvelope, from);
        await expect(
            take(await guest.open(guest.now), toOld.shareEnvelope, from),
        ).rejects.toThrow();
        // And so do version 3 keys the guest has replaced since.
        const later = await (
            await guest.open(guest.now)
        )('identitySucceed', { userId: GUEST, identity: guest.now });
        await take(await guest.open(later.identity, [guest.now]), toNow.shareEnvelope, from);
    });

    test('is not used once a public key or its statement is another', async () => {
        const { open, now, old } = await account(OWNER);
        const other = await account(OWNER);
        const changed: Partial<IdentityEnvelopeV3>[] = [
            { keysSignature: flipped(now.keysSignature) },
            { encryptionPublicKey: other.now.encryptionPublicKey },
            { signingPublicKey: other.now.signingPublicKey },
            { kem: { ...now.kem, publicKey: other.now.kem.publicKey } },
            { mlDsa: { ...now.mlDsa, publicKey: other.now.mlDsa.publicKey } },
        ];
        for (const change of changed)
            await expect(open({ ...now, ...change }, [old])).rejects.toThrow();
        // A version 2 one neither.
        await open(old);
        await expect(open({ ...old, keysSignature: flipped(old.keysSignature) })).rejects.toThrow(
            'Your identity keys do not match.',
        );
        // Nor as one of the earlier ones.
        const next = await (
            await open(now, [old])
        )('identitySucceed', { userId: OWNER, identity: now });
        await open(next.identity, [old, now]);
        for (const change of changed)
            await expect(open(next.identity, [old, { ...now, ...change }])).rejects.toThrow();
    });

    test('never goes back to the version 2 one on a device that opened it', async () => {
        const { open, now, old } = await account(OWNER);
        const call = await open(now, [old]);
        await expect(
            call('identityOpen', { userId: OWNER, identity: old, refresh: true }),
        ).rejects.toThrow('The server sent older sharing keys');
        // Nor to version 2 keys at the same or a later key version.
        const root = crypto.getRandomValues(new Uint8Array(32));
        const later = await createIdentity(root, OWNER, 5);
        await expect(
            call('identityOpen', { userId: OWNER, identity: later, refresh: true }),
        ).rejects.toThrow('The server sent older sharing keys');
    });

    test('is replaced by a version 3 one, under a link contacts follow', async () => {
        const { open, root, now, old } = await account(OWNER);
        const call = await open(now, [old]);
        const { identity, signature } = await call('identitySucceed', {
            userId: OWNER,
            identity: now,
        });
        if (identity.version !== 3) throw new Error('Expected a version 3 identity.');
        await openIdentityV3(root, OWNER, identity);
        expect(identity.signingPublicKey).not.toBe(now.signingPublicKey);
        const link = {
            oldKeyVersion: 2,
            newKeyVersion: 3,
            oldEncryptionPublicKey: now.encryptionPublicKey,
            oldSigningPublicKey: now.signingPublicKey,
            oldMlDsaPublicKey: now.mlDsa.publicKey,
            newEncryptionPublicKey: identity.encryptionPublicKey,
            newSigningPublicKey: identity.signingPublicKey,
            newMlDsaPublicKey: identity.mlDsa.publicKey,
            newKemPublicKey: identity.kem.publicKey,
            signature,
        };
        const signer = {
            signingPublicKey: now.signingPublicKey,
            mlDsaPublicKey: now.mlDsa.publicKey,
        };
        expect(await verifyReplacementLink(OWNER, link, signer)).toBe(true);
        // The version 2 one is not the identity this device has open any more.
        await expect(
            call('identitySucceed', { userId: OWNER, identity: old as IdentityEnvelope }),
        ).rejects.toThrow();
    });
});
