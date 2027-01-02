import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createIdentity, rewrapIdentity, type IdentityEnvelopeV2 } from '@hushos/crypto/identity';
import {
    createIdentityV3,
    replaceIdentityV3,
    rewrapIdentityV3,
    upgradeToV3,
} from '@hushos/crypto/identity-v3';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { registration } from '../test/accounts';
import { closeDatabase, createTestAccount, resetDatabase } from '../test/helpers';
import * as auth from './auth';
import { db } from './client';
import {
    accountIdentities,
    accountIdentityHistory,
    accountKeys,
    accountRecoveryKeys,
    opaqueCredentials,
} from './schema';

/*
 * An account's way to version 3 keys as the repository stores it
 * (docs/identity-v3-design.md 2), with what the web's own code makes: the
 * identities, the upgrade's link and a replacement's are real, and so is every
 * refusal.
 */
beforeEach(resetDatabase);
afterAll(closeDatabase);

const raw = (value: string) => Buffer.from(value, 'base64url');
const flipped = (bytes: Buffer, at: number) => {
    const next = Buffer.from(bytes);
    next[at]! ^= 1;
    return next;
};
function row<V extends 2 | 3>(envelope: { version: V } & Omit<IdentityEnvelopeV2, 'version'>) {
    return {
        version: envelope.version,
        keyVersion: envelope.keyVersion,
        wrappingSalt: raw(envelope.wrappingSalt),
        encryptionPublicKey: raw(envelope.encryptionPublicKey),
        encryptionPrivateKeyNonce: raw(envelope.encryptionPrivateKeyNonce),
        encryptedEncryptionPrivateKey: raw(envelope.encryptedEncryptionPrivateKey),
        signingPublicKey: raw(envelope.signingPublicKey),
        signingSeedNonce: raw(envelope.signingSeedNonce),
        encryptedSigningSeed: raw(envelope.encryptedSigningSeed),
        kemPublicKey: raw(envelope.kem.publicKey),
        kemSeedNonce: raw(envelope.kem.seedNonce),
        encryptedKemSeed: raw(envelope.kem.encryptedSeed),
        mlDsaPublicKey: raw(envelope.mlDsa.publicKey),
        mlDsaSeedNonce: raw(envelope.mlDsa.seedNonce),
        encryptedMlDsaSeed: raw(envelope.mlDsa.encryptedSeed),
        keysSignature: raw(envelope.keysSignature),
    };
}

/* A signed-in account on version 2 keys, and what its next unlock would send. */
async function account() {
    const user = { id: (await createTestAccount()).userId };
    await db.insert(opaqueCredentials).values({
        userId: user.id,
        registrationRecord: 'record',
        profileVersion: 1,
        serverSetupId: 'primary',
    });
    const sessionTokenHash = createHash('sha256').update(randomUUID()).digest();
    await auth.createSession({
        userId: user.id,
        credentialVersion: 1,
        tokenHash: sessionTokenHash,
        previousTokenHash: null,
        expiresAt: new Date(Date.now() + 3_600_000),
    });
    const root = crypto.getRandomValues(new Uint8Array(32));
    const old = await createIdentity(root, user.id);
    await db.delete(accountIdentities).where(eq(accountIdentities.userId, user.id));
    await db.insert(accountIdentities).values({ ...row(old), userId: user.id });
    const as = { userId: user.id, credentialVersion: 1, sessionTokenHash, accountKeyVersion: 1 };
    const device = async () => {
        const { identity, link } = await upgradeToV3(root, user.id, old);
        return { identity: row(identity), signature: raw(link.signature), envelope: identity };
    };
    return { user, root, old, as, device, made: await device() };
}
const stored = async (userId: string) => (await auth.getIdentity(userId))!;

describe('the upgrade to version 3', () => {
    test('stores the larger keys, and keeps the old identity with the link that names them', async () => {
        const { user, old, as, made } = await account();
        expect(await auth.identityKeysHold(user.id, made.identity)).toBe(true);
        const result = await auth.upgradeToV3({ ...as, ...made });
        expect(result.status).toBe('ok');
        expect(await stored(user.id)).toMatchObject({ ...made.identity, kemSignature: null });
        const history = await auth.listIdentityHistory(user.id);
        expect(history).toHaveLength(1);
        // Whole and still sealed: what was sealed to it opens with nothing else.
        expect(history[0]).toMatchObject({
            ...row(old),
            replacedByKeyVersion: 2,
            newMlDsaPublicKey: made.identity.mlDsaPublicKey,
            newKemPublicKey: made.identity.kemPublicKey,
            successionSignature: made.signature,
            successionConsent: null,
        });
        expect(await auth.upgradeLinkOf(user.id, 2)).toMatchObject({
            oldKeyVersion: 1,
            newKeyVersion: 2,
            signature: made.signature,
        });
    });

    test('gives a second device the first one’s copy, and changes nothing', async () => {
        const { user, as, made, device } = await account();
        await auth.upgradeToV3({ ...as, ...made });
        const second = await device();
        // The same keys under other nonces: storing them would leave the first device's copy nowhere.
        expect(second.identity.mlDsaPublicKey).toEqual(made.identity.mlDsaPublicKey);
        expect(second.identity.encryptedMlDsaSeed).not.toEqual(made.identity.encryptedMlDsaSeed);
        const result = await auth.upgradeToV3({ ...as, ...second });
        expect(result).toMatchObject({
            status: 'ok',
            current: { encryptedMlDsaSeed: made.identity.encryptedMlDsaSeed },
        });
        expect(await stored(user.id)).toMatchObject(made.identity);
        expect(await auth.listIdentityHistory(user.id)).toHaveLength(1);
    });

    test('never says done to keys that aren’t the ones stored', async () => {
        const { user, as, made } = await account();
        await auth.upgradeToV3({ ...as, ...made });
        // Each on its own, at the version that is stored: a device told "done" would go on using it.
        for (const other of [
            { mlDsaPublicKey: randomBytes(2592) },
            { kemPublicKey: randomBytes(1568) },
            { encryptionPublicKey: randomBytes(32) },
            { signingPublicKey: randomBytes(32) },
            { keyVersion: 3 },
        ])
            expect(
                await auth.upgradeToV3({
                    ...as,
                    signature: made.signature,
                    identity: { ...made.identity, ...other },
                }),
            ).toEqual({ status: 'stale' });
        expect(await stored(user.id)).toMatchObject(made.identity);
    });

    test('lets one of two devices in when both ask at once', async () => {
        const { user, as, made, device } = await account();
        const second = await device();
        const results = await Promise.all([
            auth.upgradeToV3({ ...as, ...made }),
            auth.upgradeToV3({ ...as, ...second }),
        ]);
        expect(results.map(({ status }) => status)).toEqual(['ok', 'ok']);
        const kept = (await stored(user.id)).encryptedMlDsaSeed;
        for (const result of results)
            expect(result.status === 'ok' && result.current.encryptedMlDsaSeed).toEqual(kept);
        expect(await auth.listIdentityHistory(user.id)).toHaveLength(1);
    });

    test('refuses a link that one of its three signatures doesn’t hold for', async () => {
        const { user, as, made } = await account();
        // Ed25519, then ML-DSA-65 by the old key, then ML-DSA-87 by the new one.
        for (const at of [0, 64, 64 + 3309])
            expect(
                await auth.upgradeToV3({ ...as, ...made, signature: flipped(made.signature, at) }),
            ).toEqual({ status: 'bad-signature' });
        expect(await stored(user.id)).toMatchObject({ version: 2, keyVersion: 1 });
        expect(await auth.listIdentityHistory(user.id)).toEqual([]);
    });

    test('refuses a link that names other keys than the ones sent, and another account’s', async () => {
        const { user, as, made } = await account();
        for (const swapped of [
            { kemPublicKey: randomBytes(1568) },
            { mlDsaPublicKey: randomBytes(2592) },
            { encryptionPublicKey: randomBytes(32) },
        ])
            expect(
                await auth.upgradeToV3({
                    ...as,
                    signature: made.signature,
                    identity: { ...made.identity, ...swapped },
                }),
            ).toEqual({ status: 'bad-signature' });
        const other = await account();
        expect((await auth.upgradeToV3({ ...other.as, ...made })).status).not.toBe('ok');
        expect((await stored(user.id)).version).toBe(2);
        expect((await stored(other.user.id)).version).toBe(2);
    });

    test('is taken only under the account key the account has', async () => {
        const { user, as, made } = await account();
        const moveTo = (keyVersion: number) =>
            db.update(accountKeys).set({ keyVersion }).where(eq(accountKeys.userId, user.id));
        await moveTo(2);
        expect(await auth.upgradeToV3({ ...as, ...made })).toEqual({ status: 'stale' });
        expect((await stored(user.id)).version).toBe(2);
        // The same once it is done: asked again, it is taken under that key alone.
        await moveTo(1);
        expect(await auth.upgradeToV3({ ...as, ...made })).toMatchObject({ status: 'ok' });
        expect(await auth.upgradeToV3({ ...as, ...made })).toMatchObject({ status: 'ok' });
        await moveTo(2);
        expect(await auth.upgradeToV3({ ...as, ...made })).toEqual({ status: 'stale' });
    });

    test('refuses another signing key, a version that isn’t the next, and an ended session', async () => {
        const { user, old, as, made } = await account();
        const sent = (identity: Partial<typeof made.identity>, session = {}) =>
            auth.upgradeToV3({
                ...as,
                ...session,
                signature: made.signature,
                identity: { ...made.identity, ...identity },
            });
        expect(await sent({ signingPublicKey: randomBytes(32) })).toEqual({ status: 'mismatch' });
        expect(await sent({ encryptionPublicKey: raw(old.encryptionPublicKey) })).toEqual({
            status: 'mismatch',
        });
        expect(await sent({ keyVersion: 3 })).toEqual({ status: 'stale' });
        expect(await sent({}, { sessionTokenHash: randomBytes(32) })).toEqual({
            status: 'session',
        });
        expect((await stored(user.id)).version).toBe(2);
    });

    test('always finds room in the history, also when no replacement would', async () => {
        const { user, old, as, made } = await account();
        const link = {
            ...row(old),
            userId: user.id,
            createdAt: new Date(),
            newEncryptionPublicKey: randomBytes(32),
            newSigningPublicKey: randomBytes(32),
            newKemPublicKey: randomBytes(1184),
            newMlDsaPublicKey: randomBytes(1952),
            successionSignature: randomBytes(3373),
        };
        await db.insert(accountIdentityHistory).values(
            Array.from({ length: auth.IDENTITY_HISTORY_LIMIT }, (_, index) => ({
                ...link,
                keyVersion: 10_000 + index,
                replacedByKeyVersion: 10_001 + index,
            })),
        );
        expect((await auth.upgradeToV3({ ...as, ...made })).status).toBe('ok');
        // As many as a master key change has to be able to carry.
        expect(await auth.countIdentityHistory(user.id)).toBe(auth.IDENTITY_HISTORY_MOST);
    });
});

describe('an account on version 3', () => {
    async function upgraded() {
        const one = await account();
        await auth.upgradeToV3({ ...one.as, ...one.made });
        const next = await replaceIdentityV3(one.root, one.user.id, one.made.envelope);
        return {
            ...one,
            next: { identity: row(next.identity), signature: raw(next.link.signature) },
        };
    }

    test('replaces its keys with others of the same size, signed by both', async () => {
        const { user, as, next, made } = await upgraded();
        const half = next.signature.length / 2;
        for (const at of [0, 64, half, half + 64])
            expect(
                await auth.succeedIdentity({
                    ...as,
                    ...next,
                    signature: flipped(next.signature, at),
                }),
            ).toEqual({ status: 'bad-signature' });
        expect(await auth.succeedIdentity({ ...as, ...next })).toEqual({
            status: 'ok',
            keyVersion: 3,
        });
        expect(await stored(user.id)).toMatchObject(next.identity);
        const chain = (await auth.successionChain(user.id, 1))!;
        expect(chain.map(({ signature }) => signature.length)).toEqual([8000, 9382]);
        expect(chain[1]!.oldMlDsaPublicKey).toEqual(made.identity.mlDsaPublicKey);
        // The link that is served beside an identity is the one to the keys it has now.
        expect(await auth.upgradeLinkOf(user.id, 3)).toBeNull();
    });

    test('never goes back to version 2, by a replacement or by an upgrade', async () => {
        const { user, root, as, made } = await upgraded();
        const smaller = row(await createIdentity(root, user.id, 3));
        expect(
            await auth.succeedIdentity({ ...as, identity: smaller, signature: randomBytes(3373) }),
        ).toEqual({ status: 'stale' });
        expect((await auth.upgradeIdentity({ ...as, identity: smaller })).status).toBe('stale');
        expect(await stored(user.id)).toMatchObject(made.identity);
    });

    test('doesn’t take an upgrade for a replacement, or a replacement for an upgrade', async () => {
        const { as, made, next } = await upgraded();
        const fresh = await account();
        // Version 3 keys on a version 2 account come by the upgrade's own link.
        expect(await auth.succeedIdentity({ ...fresh.as, ...fresh.made })).toEqual({
            status: 'not-upgraded',
        });
        expect(await auth.upgradeToV3({ ...as, ...next })).toEqual({ status: 'stale' });
        expect(await stored(as.userId)).toMatchObject(made.identity);
    });

    test('keeps its keys and their version when the master key changes', async () => {
        const { user, root, old, as, made } = await upgraded();
        await db
            .insert(accountRecoveryKeys)
            .values({ ...registration().recovery, userId: user.id });
        const nextRoot = crypto.getRandomValues(new Uint8Array(32));
        const earlier = await rewrapIdentity(root, nextRoot, user.id, old);
        const change = async (identity: ReturnType<typeof row>) =>
            auth.changeAccountSecurity({
                ...as,
                action: 'master-key',
                registrationRecord: 'record-2',
                envelope: { ...registration().envelope, keyVersion: 2 },
                recovery: { ...registration().recovery, keyVersion: 2, recoveryVersion: 2 },
                identity,
                identityHistory: [row(earlier as IdentityEnvelopeV2)],
                workspaces: [],
            });
        const next = row(await rewrapIdentityV3(root, nextRoot, user.id, made.envelope));
        const smaller = row(await createIdentity(nextRoot, user.id, next.keyVersion));
        const others = row(await createIdentityV3(nextRoot, user.id, next.keyVersion));
        const before = await stored(user.id);
        // A whole version 2 identity, then other keys of the right version, then its own keys called version 2.
        for (const wrong of [smaller, others, { ...next, version: 2 as const }]) {
            expect(await change(wrong)).toBe(false);
            expect(await stored(user.id)).toEqual(before);
        }
        expect(await change(next)).toBe(true);
        expect(await stored(user.id)).toMatchObject(next);
        expect((await auth.listIdentityHistory(user.id)).map(({ version }) => version)).toEqual([
            2,
        ]);
    });
});

/* What a migrated database refuses by itself, whatever the code above it does. */
describe('the tables', () => {
    test('hold no identity with keys of two versions', async () => {
        const { user, old, made } = await account();
        const [two, three] = [row(old), made.identity];
        for (const mixed of [
            { ...two, version: 3 },
            { ...three, version: 2 },
            { ...three, kemPublicKey: two.kemPublicKey },
            { ...three, mlDsaPublicKey: two.mlDsaPublicKey },
            { ...three, keysSignature: two.keysSignature },
        ])
            await expect(
                db
                    .update(accountIdentities)
                    .set(mixed)
                    .where(eq(accountIdentities.userId, user.id)),
            ).rejects.toThrow();
        await db.update(accountIdentities).set(three).where(eq(accountIdentities.userId, user.id));
    });

    test('hold no upgrade link that moves the signing key, or has a consent beside it', async () => {
        const { user, old, made } = await account();
        const link = {
            ...row(old),
            userId: user.id,
            createdAt: new Date(),
            replacedByKeyVersion: 2,
            newEncryptionPublicKey: made.identity.encryptionPublicKey,
            newSigningPublicKey: made.identity.signingPublicKey,
            newKemPublicKey: made.identity.kemPublicKey,
            newMlDsaPublicKey: made.identity.mlDsaPublicKey,
            successionSignature: made.signature,
        };
        for (const wrong of [
            { newSigningPublicKey: randomBytes(32) },
            { successionConsent: randomBytes(6746) },
            { successionSignature: randomBytes(3373) },
            { newKemPublicKey: randomBytes(1184) },
        ])
            await expect(
                db.insert(accountIdentityHistory).values({ ...link, ...wrong }),
            ).rejects.toThrow();
        await db.insert(accountIdentityHistory).values(link);
    });
});
