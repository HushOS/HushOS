// @vitest-environment node
import { createCryptoSession } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { fingerprintOfKeys, publicKeyBytes } from '@hushos/crypto/fingerprint';
import { createIdentity, type IdentityEnvelopeV2 } from '@hushos/crypto/identity';
import {
    publicIdentityOf,
    upgradeToV3,
    type AnyIdentityEnvelope,
} from '@hushos/crypto/identity-v3';
import { QueryClient } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';

/*
 * This account upgraded on another device while a tab has it open, against a real crypto worker. The
 * signing key stays, so no write of this tab is refused for its signature: it has to ask. What it
 * opens then is judged as at the unlock.
 */

const USER = 'b2b2b2b2-0000-4000-8000-000000000001';
const kept = new Map<string, string>();
vi.stubGlobal('window', {
    localStorage: {
        get length() {
            return kept.size;
        },
        key: (index: number) => [...kept.keys()][index] ?? null,
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => void kept.set(key, value),
        removeItem: (key: string) => void kept.delete(key),
    },
});
const auth = vi.hoisted(() => ({
    rpc: vi.fn(),
    settings: vi.fn(),
    identity: vi.fn(),
    identityHistory: vi.fn(),
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        ...auth,
        store: { subscribe: () => () => {}, getState: () => ({ unlockedUserId: USER }) },
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({ onStaleIdentity: () => {} }));

const {
    bindContactsToQueries,
    contactKeys,
    identityInUse,
    onGuardMovedElsewhere,
    openIdentity,
    ownFingerprintQueryOptions,
    renewIdentity,
} = await import('./contacts');

const wordsOf = (envelope: AnyIdentityEnvelope) => {
    const keys = publicIdentityOf(envelope);
    return fingerprintOfKeys(
        publicKeyBytes(keys.encryptionPublicKey),
        publicKeyBytes(keys.signingPublicKey),
        publicKeyBytes(keys.mlDsaPublicKey!),
        publicKeyBytes(keys.kemPublicKey!),
    );
};

test('a tab open while another device upgrades has the new keys once it asks, and never the old again', async () => {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const first = (await createIdentity(root, USER)) as IdentityEnvelopeV2;
    const upgraded = (await upgradeToV3(root, USER, first)).identity;
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: USER,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: crypto.randomUUID(),
    });
    const session = createCryptoSession();
    let id = 0;
    const opens: number[] = [];
    auth.rpc.mockImplementation(async (operation: string, input: object) => {
        const answer = await session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]);
        if (operation === 'identityOpen')
            opens.push((answer as { identityVersion: number }).identityVersion);
        return answer;
    });
    await auth.rpc('restore', { deviceKey, bundle });
    // What this browser remembers of the account is sealed with it.
    const { settingsKey } = await auth.rpc('settingsKeyCreate', { userId: USER });
    auth.settings.mockResolvedValue({ settings: null, settingsKey, settingsVersion: 0 });
    const serve = (identity: AnyIdentityEnvelope, history: AnyIdentityEnvelope[]) => {
        auth.identity.mockResolvedValue({ identity });
        auth.identityHistory.mockResolvedValue({ identities: history });
    };
    const words = () =>
        new QueryClient().fetchQuery({ ...ownFingerprintQueryOptions(USER), retry: false });

    const judgedAgain = vi.fn();
    const screen = new QueryClient();
    bindContactsToQueries(screen);
    screen.setQueryData(contactKeys.own(USER), 'the words on screen');
    const readAgain = () => screen.getQueryState(contactKeys.own(USER))!.isInvalidated;
    onGuardMovedElsewhere(judgedAgain);
    serve(first, []);
    expect(await words()).toBe(await wordsOf(first));
    // Nothing moved: nothing is opened again.
    expect(await renewIdentity(USER)).toBe(false);
    expect(opens).toEqual([2]);
    const before = identityInUse(USER);
    expect(before).toBeDefined();
    expect(judgedAgain).not.toHaveBeenCalled();
    expect(readAgain()).toBe(false);

    serve(upgraded, [first]);
    // A refresh already under way: the one that asks beside it finds no news, and can tell all the same.
    const under = openIdentity(USER, true);
    expect(await renewIdentity(USER)).toBe(false);
    await under;
    expect(identityInUse(USER)).not.toBe(before);
    expect(await renewIdentity(USER)).toBe(false);
    expect(opens).toEqual([2, 3]);
    // What is on screen was judged by the keys before: once more, and only once.
    expect(judgedAgain).toHaveBeenCalledOnce();
    expect(readAgain()).toBe(true);
    expect(await openIdentity(USER)).toMatchObject({
        identityVersion: 3,
        kemPublicKey: upgraded.kem.publicKey,
    });
    expect(await words()).toBe(await wordsOf(upgraded));

    // The smaller keys served again are a rollback, not news.
    serve(first, []);
    await expect(renewIdentity(USER)).rejects.toThrow();
    expect(opens).toEqual([2, 3]);
});
