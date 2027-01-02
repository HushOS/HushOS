import {
    createCryptoSession,
    type ContactPin,
    type CryptoRequests,
    type CryptoResults,
    type Settings,
    type SettingsEnvelope,
    type SettingsKeyEnvelope,
} from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { fingerprint, hexBytes, keyDigest } from '@hushos/crypto/fingerprint';
import { createIdentity, publicIdentity, type IdentityEnvelopeV2 } from '@hushos/crypto/identity';
import { upgradeToV3, type AnyIdentityEnvelope } from '@hushos/crypto/identity-v3';
import { groupWriteLock, type GroupContext, type GroupSettings } from './context';

/*
 * Real accounts for the families data layer's tests that run against the
 * crypto worker itself (join.test.ts, two-tabs.test.ts): each account has its
 * own root, identity and settings document (kept as the server keeps it, with
 * its compare-and-set), and every `device()` is a fresh worker session, as a
 * new tab or a reload is. Imported by tests only.
 */

export const bytes = (value: string) =>
    Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
        char.charCodeAt(0),
    );

/* A browser of its own: the app's lock on a family, held by its tabs and by nobody else's. */
export function browserLock(): GroupContext['lock'] {
    const browser = crypto.randomUUID();
    return (name, work) => groupWriteLock(`${browser}:${name}`, work);
}

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;

/* An account's settings as the server keeps them, with its compare-and-set. */
type Stored = {
    key: SettingsKeyEnvelope | null;
    version: number;
    envelope: SettingsEnvelope | null;
};

export async function account(userId: string) {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const identity = await createIdentity(root, userId);
    /* The identity a device opens, and the ones before it: a test that replaces the keys moves this on. */
    const now: { identity: AnyIdentityEnvelope; history: AnyIdentityEnvelope[] } = {
        identity,
        history: [],
    };
    const stored: Stored = { key: null, version: 0, envelope: null };
    const device = async () => {
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(root, deviceKey, {
            userId,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: crypto.randomUUID(),
        });
        const session = createCryptoSession();
        let id = 0;
        const call: Call = (operation, input) =>
            session.handle({ id: ++id, operation, input } as Parameters<
                typeof session.handle
            >[0]) as Promise<never>;
        await call('restore', { deviceKey, bundle });
        await call('identityOpen', { userId, ...now });
        if (!stored.key) stored.key = (await call('settingsKeyCreate', { userId })).settingsKey;
        else await call('settingsKeyOpen', { userId, settingsKey: stored.key });
        /* The settings document, read through the worker and saved compare-and-set. */
        const settings: GroupContext['settings'] = {
            read: async () => {
                if (!stored.envelope)
                    return { settings: { version: 2, contacts: {} }, version: stored.version };
                const opened = await call('settingsOpen', { userId, envelope: stored.envelope });
                return {
                    settings: (opened.settings ?? { version: 2, contacts: {} }) as GroupSettings,
                    version: stored.version,
                };
            },
            write: async (version, doc) => {
                if (version !== stored.version) return false;
                const { envelope } = await call('settingsSeal', {
                    userId,
                    settingsVersion: version + 1,
                    settings: doc as Settings,
                });
                Object.assign(stored, { version: version + 1, envelope });
                return true;
            },
        };
        // An empty document stored once, so every read opens one in the worker.
        if (!stored.envelope) await settings.write(stored.version, { version: 2, contacts: {} });
        /* Unlocking again after `locked`: the account key, the identity and the settings key. */
        const unlock = async () => {
            await call('restore', { deviceKey, bundle });
            await call('identityOpen', { userId, ...now });
            await call('settingsKeyOpen', { userId, settingsKey: stored.key! });
        };
        /* A lock and an unlock in the same page: the worker forgets every key and family, then opens again. */
        const lock = async () => {
            session.reset();
            await unlock();
        };
        /* A lock alone: the worker holds no key until `unlock`. */
        const locked = () => session.reset();
        return { call, settings, lock, locked, unlock };
    };
    /* The account's own upgrade: its larger keys from here on, and the link that says so. */
    const upgrade = async () => {
        const before = now.identity as IdentityEnvelopeV2;
        const next = await upgradeToV3(root, userId, before);
        Object.assign(now, { identity: next.identity, history: [...now.history, before] });
        return next;
    };
    const served = publicIdentity(identity);
    return { userId, root, identity, now, served, stored, device, upgrade };
}

export async function pinOf(who: Awaited<ReturnType<typeof account>>): Promise<ContactPin> {
    const s = who.served;
    const mlDsaPublicKeyHash = await keyDigest(bytes(s.mlDsaPublicKey));
    const kemPublicKeyHash = await keyDigest(bytes(s.kemPublicKey));
    return {
        userId: who.userId,
        email: 'bob@example.com',
        name: 'Bob',
        keyVersion: s.keyVersion,
        pinnedAt: '2026-10-16T00:00:00.000Z',
        encryptionPublicKey: s.encryptionPublicKey,
        signingPublicKey: s.signingPublicKey,
        mlDsaPublicKeyHash,
        kemPublicKeyHash,
        fingerprint: await fingerprint(
            bytes(s.encryptionPublicKey),
            bytes(s.signingPublicKey),
            hexBytes(mlDsaPublicKeyHash),
            hexBytes(kemPublicKeyHash),
        ),
    };
}
