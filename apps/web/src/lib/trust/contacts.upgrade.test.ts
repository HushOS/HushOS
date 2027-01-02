// @vitest-environment node
import 'fake-indexeddb/auto';
import type { ContactIdentity } from '@hushos/auth/api';
import type { SettingsEnvelope } from '@hushos/crypto';
import { fingerprintOfKeys, publicKeyBytes } from '@hushos/crypto/fingerprint';
import {
    createIdentity,
    createSuccessor,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
    type IdentityEnvelopeV2,
} from '@hushos/crypto/identity';
import {
    createIdentityV3,
    openIdentityV3,
    publicIdentityV3,
    replaceIdentityV3,
    upgradeToV3,
    type IdentityEnvelopeV3,
    type MemberLink,
} from '@hushos/crypto/identity-v3';
import {
    CONTACTS_FULL,
    ONLY_VERSION_2_MAX,
    pinKeysOfServed,
    pinTrust,
    SETTINGS_MAX_BYTES,
} from '@hushos/crypto/pins';
import { signUpgrade, upgradeStatement } from '@hushos/crypto/signatures-v3';
import {
    GranteeRefusedError,
    keysChangedAt,
    pinOfServed,
    replacementUnseen,
} from '@hushos/drive/trust';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { firstAccount } from '@/lib/groups/account-testkit';
import {
    createIndexedDbContactGuard,
    GuardUnreadableError,
    GuardUnsavedError,
    type GuardSealer,
} from './contact-guard';

/*
 * A contact's own upgrade to the larger keys (docs/identity-v3-design.md 2), against a real crypto
 * worker and a server that keeps the settings with its compare-and-set. Somebody whose words were
 * compared stays Verified with nobody comparing them again, and is followed on sight without a
 * word; a server that lies about any part of it moves no pin and gets nothing sealed.
 */

const ME = 'a1a1a1a1-0000-4000-8000-000000000001';
const MAYA = 'a1a1a1a1-0000-4000-8000-000000000002';
const MAYA_EMAIL = 'maya@example.com';

// What this browser keeps (the rollback marks), in memory.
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

/* What the module does at a lock or an unlock. */
const listeners = vi.hoisted(() => [] as ((state: object, previous: object) => void)[]);
const auth = vi.hoisted(() => ({
    rpc: vi.fn(),
    settings: vi.fn(),
    saveSettings: vi.fn(),
    lookupContact: vi.fn(),
    contactSuccession: vi.fn(),
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        ...auth,
        store: {
            subscribe: (listener: (typeof listeners)[number]) => {
                listeners.push(listener);
                return () => {};
            },
            getState: () => ({ unlockedUserId: ME }),
        },
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({ onStaleIdentity: () => {} }));
vi.mock('@/lib/trust/own-identity', () => ({
    openOwnIdentity: async () => ({ envelope: { keyVersion: 1 }, keyVersion: 1 }),
}));

const {
    AccountChangedError,
    addContact,
    bindContactsToQueries,
    contactStandings,
    continueWith,
    granteeKeys,
    guardRevision,
    GranterWaitingError,
    lookupContact,
    pinContact,
    setContactGuard,
    shareeStanding,
    trustedSigners,
    trustGrantee,
    trustGranters,
} = await import('./contacts');

const query = undefined as never;
beforeEach(() => {
    for (const mock of Object.values(auth)) mock.mockReset();
    // Each test is another account under the same id: what a lock forgets is forgotten.
    for (const listener of listeners) listener({ unlockedUserId: null }, { unlockedUserId: ME });
});

type Upgrade = NonNullable<ContactIdentity['upgrade']>;
type Served = ContactIdentity & { mlDsaPublicKey: string; kemPublicKey: string };
const asContact = (keys: object, identityVersion: number, upgrade?: Upgrade) =>
    ({
        userId: MAYA,
        email: MAYA_EMAIL,
        name: 'Maya Lindqvist',
        identityVersion,
        ...keys,
        ...(upgrade ? { upgrade } : {}),
    }) as Served;

/* This account, its worker, its guard, and the server: the settings, Maya's keys and her links. */
async function world() {
    kept.clear();
    const me = await firstAccount(ME);
    const device = await me.device();
    const server = {
        version: me.stored.version,
        envelope: me.stored.envelope as SettingsEnvelope | null,
        full: false,
    };
    auth.rpc.mockImplementation((operation, input) => device.call(operation, input));
    auth.settings.mockImplementation(async () => ({
        settings: server.envelope,
        settingsKey: me.stored.key,
        settingsVersion: server.version,
    }));
    auth.saveSettings.mockImplementation(
        async (input: { expectedVersion: number; nonce: string; ciphertext: string }) => {
            if (server.full) throw new Error(CONTACTS_FULL);
            if (input.expectedVersion !== server.version)
                throw new Error('Your settings changed on another device.');
            server.version++;
            server.envelope = {
                version: 2,
                settingsVersion: server.version,
                nonce: input.nonce,
                ciphertext: input.ciphertext,
            };
            return { settingsVersion: server.version };
        },
    );
    /* This browser's storage: no room to write, or not the key its rows are under, from the next write on. */
    const disk = { full: false, otherKeyAtWrite: false, otherKey: false };
    const sealer: GuardSealer = {
        ready: async () => {},
        ids: async (userId, contactIds) => {
            if (disk.otherKey) throw new Error('Not under this key.');
            return (await device.call('contactGuardIds', { userId, contactIds })).ids;
        },
        seal: async (userId, rows) =>
            (await device.call('contactGuardSeal', { userId, rows })).rows,
        open: async (userId, kind, rows) =>
            (await device.call('contactGuardOpen', { userId, kind, rows })).rows,
    };
    const store = createIndexedDbContactGuard(sealer, `hushos-upgrade-test-${Math.random()}`);
    const writing = async () => {
        if (disk.full) throw new DOMException('No room.', 'QuotaExceededError');
        disk.otherKey = disk.otherKeyAtWrite;
    };
    setContactGuard({
        store: {
            ...store,
            putPending: async (...given) => (await writing(), store.putPending(...given)),
            commit: async (...given) => (await writing(), store.commit(...given)),
        },
        persist: async () => true,
    });
    const serve = (contact: Served, links: MemberLink[] = []) => {
        auth.lookupContact.mockResolvedValue({ contact });
        auth.contactSuccession.mockReset().mockResolvedValue({ links });
    };
    const stored = async () =>
        (await device.call('settingsOpen', { userId: ME, envelope: server.envelope! }))
            .settings as { contacts: Record<string, Parameters<typeof pinTrust>[0] & object> };
    /* The settings as another device of this account saves them. */
    const replace = async (settings: object) => {
        const { envelope } = await device.call('settingsSeal', {
            userId: ME,
            settingsVersion: server.version + 1,
            settings: settings as never,
        });
        server.version++;
        server.envelope = envelope;
    };
    const pin = async () =>
        (await stored()).contacts[MAYA] as never as Awaited<ReturnType<typeof pinContact>>;
    return { server, disk, serve, stored, replace, pin };
}

async function newKeys(userId: string) {
    const root = crypto.getRandomValues(new Uint8Array(32));
    return { root, first: (await createIdentity(root, userId)) as IdentityEnvelopeV2 };
}
/* Maya's device: her identity with its private halves, and what the upgrade makes of it. */
async function herDevice(userId = MAYA, keys = newKeys(userId)) {
    const { root, first } = await keys;
    let identity = first;
    const secrets = async () => ({
        signingKey: await openIdentitySigningKey(root, userId, identity),
        mlDsaSecretKey: (await openIdentityMlDsaKey(root, userId, identity))!.secretKey,
    });
    return {
        served: () => asContact(publicIdentity(identity), 2),
        secrets,
        /* Replace keys, as before the upgrade. */
        succeed: async (): Promise<MemberLink> => {
            const old = identity;
            const next = await createSuccessor(root, userId, old, await secrets());
            identity = next.identity as IdentityEnvelopeV2;
            return {
                oldKeyVersion: old.keyVersion,
                newKeyVersion: identity.keyVersion,
                oldEncryptionPublicKey: old.encryptionPublicKey,
                oldSigningPublicKey: old.signingPublicKey,
                oldMlDsaPublicKey: old.mlDsa.publicKey,
                newEncryptionPublicKey: identity.encryptionPublicKey,
                newSigningPublicKey: identity.signingPublicKey,
                newMlDsaPublicKey: identity.mlDsa.publicKey,
                newKemPublicKey: identity.kem.publicKey,
                signature: next.signature,
                consent: next.consent,
            };
        },
        upgrade: async () => {
            const made = await upgradeToV3(root, userId, identity);
            const link: Upgrade = { ...made.link, kind: 'upgrade' };
            return {
                identity: made.identity,
                link,
                contact: asContact(publicIdentityV3(made.identity), 3, link),
            };
        },
        /* Replace keys, as after it: the server serves no upgrade beside them then. */
        replaceAfter: async (current: IdentityEnvelopeV3) => {
            const next = await replaceIdentityV3(root, userId, current);
            return {
                link: { ...next.link, kind: 'replacement' } as MemberLink,
                contact: asContact(publicIdentityV3(next.identity), 3),
            };
        },
    };
}

/* Maya's first keys, made once: no test is about them being new. */
let mayas: ReturnType<typeof newKeys> | undefined;
/* Maya added, and with `words` her words compared: a Verified pin as the app makes it. */
async function known({ words = true } = {}) {
    const w = await world();
    const her = await herDevice(MAYA, (mayas ??= newKeys(MAYA)));
    w.serve(her.served());
    await addContact(query, ME, MAYA_EMAIL);
    if (words) await pinContact(query, ME, await lookupContact(query, ME, MAYA_EMAIL));
    expect(await pinTrust(await w.pin())).toBe(words ? 'verified' : 'seen');
    return { ...w, her };
}
const keysOf = (contact: Served) => ({
    keyVersion: contact.keyVersion,
    encryptionPublicKey: contact.encryptionPublicKey,
    kemPublicKey: contact.kemPublicKey,
});
const wordsOf = (contact: Served) =>
    fingerprintOfKeys(
        publicKeyBytes(contact.encryptionPublicKey),
        publicKeyBytes(contact.signingPublicKey),
        publicKeyBytes(contact.mlDsaPublicKey),
        publicKeyBytes(contact.kemPublicKey),
    );
/* What the listing of shares does with one from her: nobody pressed anything. */
const listed = async (contact: Served) =>
    (await trustGranters([{ granter: { ...contact, id: MAYA }, explicit: false }]))[0]!;

describe('a contact who upgraded', () => {
    test('stays Verified over the larger keys, on sight, and nobody is told she replaced anything', async () => {
        const { serve, pin, her } = await known();
        const before = her.served();
        const { contact } = await her.upgrade();
        serve(contact);
        // A rotation in the background, not her share dialog.
        expect(await trustGrantee(ME, MAYA, contact)).toEqual(keysOf(contact));
        const now = await pin();
        expect(await pinTrust(now)).toBe('verified');
        // Both of them see the same new words now.
        expect(now.fingerprint).toBe(await wordsOf(contact));
        expect(now.fingerprint).not.toBe(await wordsOf(before));
        expect(replacementUnseen(now)).toBe(false);
        expect(keysChangedAt(now)).toEqual(expect.any(String));
        expect(now.resealShares).toBe(true);
        // What she signed before is still under the key she signs with, never an earlier one's.
        expect((await trustedSigners(ME))[MAYA]).toEqual({
            current: before.signingPublicKey,
            retired: [],
            // What she signs from now on is held to the larger keys.
            pin: {
                keyVersion: contact.keyVersion,
                encryptionPublicKey: contact.encryptionPublicKey,
                signingPublicKey: before.signingPublicKey,
                mlDsaPublicKeyHash: now.mlDsaPublicKeyHash,
                replacedKeys: now.replacedKeys,
            },
        });
        expect(now.replacedKeys).toMatchObject([{ keyVersion: before.keyVersion }]);
        // Nobody's links were asked for, so the server learned nothing of who is pinned here.
        expect(auth.contactSuccession).not.toHaveBeenCalled();
        expect(await lookupContact(query, ME, MAYA_EMAIL)).toMatchObject({
            verified: true,
            changed: false,
            stale: false,
        });
    });

    test('has what she shared opened from the list, without waiting for anyone to open it', async () => {
        const { serve, pin, her } = await known({ words: false });
        const { contact } = await her.upgrade();
        serve(contact);
        expect(await listed(contact)).toEqual({
            keys: {
                keyVersion: contact.keyVersion,
                signingPublicKey: contact.signingPublicKey,
                mlDsaPublicKey: contact.mlDsaPublicKey,
                // For what she shared before the upgrade, which her old key signed.
                upgrade: contact.upgrade,
            },
        });
        // Never checked before, and not made Verified by an upgrade.
        expect(await pinTrust(await pin())).toBe('seen');
        expect((await pin()).keyVersion).toBe(contact.keyVersion);
    });

    test('is not a changed account in the share sheet, which saves nothing', async () => {
        const { serve, server, pin, her } = await known();
        const [before, version] = [await pin(), server.version];
        const { contact } = await her.upgrade();
        serve(contact);
        expect(await shareeStanding(ME, before)).toBe('ok');
        expect([await pin(), server.version]).toEqual([before, version]);
    });

    test('who had replaced her keys first waits for this person’s act, as she always did, then is followed whole', async () => {
        const { serve, pin, her } = await known();
        const first = await her.succeed();
        const { contact, link } = await her.upgrade();
        serve(contact, [first, link]);
        await expect(trustGrantee(ME, MAYA, contact)).rejects.toThrow(/account changed/);
        expect((await listed(contact)) as { error: unknown }).toMatchObject({
            error: expect.any(GranterWaitingError),
        });
        expect(auth.contactSuccession).not.toHaveBeenCalled();
        await trustGrantee(ME, MAYA, contact, { follow: true });
        const now = await pin();
        expect(await pinTrust(now)).toBe('verified');
        expect(now.fingerprint).toBe(await wordsOf(contact));
        // A replacement is on the way, so this one is said.
        expect(replacementUnseen(now)).toBe(true);
        expect(now.replacedKeys?.map((one) => one.keyVersion)).toEqual([1, 2]);
    });

    test('and replaces her keys later is followed past the upgrade from either side of it', async () => {
        for (const seen of [true, false]) {
            const { serve, pin, her } = await known();
            const upgraded = await her.upgrade();
            serve(upgraded.contact);
            if (seen) await trustGrantee(ME, MAYA, upgraded.contact);
            const last = await her.replaceAfter(upgraded.identity);
            serve(last.contact, [upgraded.link, last.link]);
            await expect(trustGrantee(ME, MAYA, last.contact)).rejects.toThrow(/account changed/);
            await trustGrantee(ME, MAYA, last.contact, { follow: true });
            expect(await pinTrust(await pin())).toBe('verified');
            expect((await pin()).fingerprint).toBe(await wordsOf(last.contact));
            expect(replacementUnseen(await pin())).toBe(true);
        }
    });

    test('and was followed on another device first is followed here along the link, not on its word', async () => {
        const { serve, stored, replace, pin, her } = await known();
        const { contact } = await her.upgrade();
        const held = await stored();
        await replace({
            ...held,
            contacts: {
                [MAYA]: { ...held.contacts[MAYA]!, ...(await pinOfServed(contact, 'verified')) },
            },
        });
        const { upgrade: _, ...bare } = contact;
        serve(bare);
        await expect(trustGrantee(ME, MAYA, bare, { follow: true })).rejects.toBeInstanceOf(
            AccountChangedError,
        );
        serve(contact);
        expect(await trustGrantee(ME, MAYA, contact)).toEqual(keysOf(contact));
        expect(await pinTrust(await pin())).toBe('verified');
    });

    test('is sealed to and opened from with the settings full, which are left as they were', async () => {
        const { serve, server, pin, her } = await known();
        const before = await pin();
        const { contact } = await her.upgrade();
        serve(contact);
        server.full = true;
        expect(await trustGrantee(ME, MAYA, contact)).toEqual(keysOf(contact));
        expect(await listed(contact)).toHaveProperty('keys.signingPublicKey');
        expect(await pin()).toEqual(before);
    });

    test('is saved once over full settings however many items are looked at, and again when they change', async () => {
        const { serve, server, stored, replace, pin, her } = await known();
        const { contact } = await her.upgrade();
        serve(contact);
        server.full = true;
        auth.saveSettings.mockClear();
        for (let item = 0; item < 3; item++)
            expect(await trustGrantee(ME, MAYA, contact)).toEqual(keysOf(contact));
        expect(auth.saveSettings).toHaveBeenCalledTimes(1);
        // Another device made room.
        server.full = false;
        await replace(await stored());
        await trustGrantee(ME, MAYA, contact);
        expect((await pin()).keyVersion).toBe(contact.keyVersion);
        expect(await pinTrust(await pin())).toBe('verified');
    });

    test('and was removed is added again on purpose without a warning', async () => {
        const { serve, stored, replace, pin, her } = await known();
        await replace({ ...(await stored()), contacts: {} });
        const { contact } = await her.upgrade();
        serve(contact);
        // This device's guard still has the smaller keys.
        await addContact(query, ME, MAYA_EMAIL);
        expect(await pinTrust(await pin())).toBe('seen');
        expect((await pin()).keyVersion).toBe(contact.keyVersion);
    });

    test('from a pin made before ML-DSA becomes first-seen, and is owed what was shared with her', async () => {
        const w = await world();
        const her = await herDevice();
        const old = her.served();
        const held = await w.stored();
        const legacy = {
            userId: MAYA,
            email: MAYA_EMAIL,
            name: 'Maya Lindqvist',
            pinnedAt: '2025-01-01T00:00:00.000Z',
            encryptionPublicKey: old.encryptionPublicKey,
            signingPublicKey: old.signingPublicKey,
            fingerprint: '0000 0000 0000 0000 0000 0000 0000 0000 0000 0000',
        };
        await w.replace({ ...held, contacts: { [MAYA]: legacy } });
        const { contact } = await her.upgrade();
        // Another person's upgrade, true in itself, leads from keys this pin never held.
        const theirs = (await (await herDevice()).upgrade()).contact;
        w.serve(theirs);
        await expect(trustGrantee(ME, MAYA, theirs)).rejects.toBeInstanceOf(AccountChangedError);
        expect(await w.pin()).toEqual(legacy);
        // Called version 1 by the server, with all four keys beside it.
        const one = { ...contact, identityVersion: 1 as const };
        w.serve(one);
        await expect(trustGrantee(ME, MAYA, one)).rejects.toBeInstanceOf(AccountChangedError);
        expect(await w.pin()).toEqual(legacy);
        w.serve(contact);
        expect(await trustGrantee(ME, MAYA, contact)).toEqual(keysOf(contact));
        expect(await pinTrust(await w.pin())).toBe('seen');
        expect(await w.pin()).toMatchObject({ resealShares: true, keyVersion: 2 });
    });
});

/*
 * A signing key that never signed version 1 is noted with the pin (docs/identity-v3-design.md 2 and 4), so that a
 * record in the old form isn't theirs on any screen. Only ever for keys that were checked, and never taken back.
 */
describe('a contact who began on version 3', () => {
    async function began(userId = MAYA) {
        const root = crypto.getRandomValues(new Uint8Array(32));
        let identity = await createIdentityV3(root, userId);
        return {
            served: () => asContact(publicIdentityV3(identity), 3),
            replace: async () => {
                const next = await replaceIdentityV3(root, userId, identity);
                identity = next.identity;
                return { ...next.link, kind: 'replacement' } as MemberLink;
            },
        };
    }
    /* A pin as an app that knows no such note makes it, come with the settings. */
    const olderPin = async (contact: Served, trust: 'verified' | 'seen' = 'verified') => ({
        userId: MAYA,
        email: MAYA_EMAIL,
        name: contact.name,
        pinnedAt: new Date(0).toISOString(),
        ...(await pinKeysOfServed(contact, trust)),
    });
    const signers = async () => (await trustedSigners(ME))[MAYA]!;

    test('is noted as such when added, stays so when checked, and nobody who upgraded is', async () => {
        const { serve, pin } = await world();
        const contact = (await began()).served();
        serve(contact);
        await addContact(query, ME, MAYA_EMAIL);
        expect((await pin()).onlyVersion2).toEqual([contact.signingPublicKey]);
        await pinContact(query, ME, await lookupContact(query, ME, MAYA_EMAIL));
        expect(await pinTrust(await pin())).toBe('verified');
        expect((await pin()).onlyVersion2).toEqual([contact.signingPublicKey]);
        expect((await signers()).onlyVersion2).toEqual([contact.signingPublicKey]);

        const other = await known();
        const upgraded = await other.her.upgrade();
        other.serve(upgraded.contact);
        await trustGrantee(ME, MAYA, upgraded.contact);
        expect((await other.pin()).keyVersion).toBe(2);
        expect((await other.pin()).onlyVersion2).toBeUndefined();
        expect((await signers()).onlyVersion2).toBeUndefined();
    });

    test('has the keys that replace hers noted beside them, and so has somebody who upgraded first', async () => {
        const { serve, pin } = await world();
        const her = await began();
        const first = her.served();
        serve(first);
        await addContact(query, ME, MAYA_EMAIL);
        const link = await her.replace();
        const next = her.served();
        serve(next, [link]);
        await trustGrantee(ME, MAYA, next, { follow: true });
        expect((await pin()).onlyVersion2).toEqual([first.signingPublicKey, next.signingPublicKey]);

        const other = await known();
        const upgraded = await other.her.upgrade();
        const last = await other.her.replaceAfter(upgraded.identity);
        other.serve(last.contact, [upgraded.link, last.link]);
        await trustGrantee(ME, MAYA, last.contact, { follow: true });
        // Never the key she signed version 1 with.
        expect((await other.pin()).onlyVersion2).toEqual([last.contact.signingPublicKey]);
    });

    test('is noted at the next look at a pin an older app made, if her keys statement says so', async () => {
        const { serve, stored, replace, pin, server } = await world();
        const contact = (await began()).served();
        await replace({ ...(await stored()), contacts: { [MAYA]: await olderPin(contact) } });
        const said = contact.keysSignature!;
        const unproven = {
            ...contact,
            keysSignature: (said[0] === 'A' ? 'B' : 'A') + said.slice(1),
        };
        serve(unproven);
        await trustGrantee(ME, MAYA, unproven);
        expect((await pin()).onlyVersion2).toBeUndefined();
        // Nor is anybody kept waiting by a note that can't be saved.
        serve(contact);
        server.full = true;
        expect(await trustGrantee(ME, MAYA, contact)).toEqual(keysOf(contact));
        // Another device made room.
        server.full = false;
        await replace(await stored());
        await trustGrantee(ME, MAYA, contact);
        expect((await pin()).onlyVersion2).toEqual([contact.signingPublicKey]);
        expect(await pinTrust(await pin())).toBe('verified');
        const { version } = server;
        await trustGrantee(ME, MAYA, contact);
        expect(server.version).toBe(version);
    });

    test('isn’t made of somebody who upgraded by a server that calls her key version 1', async () => {
        const { serve, stored, replace, pin } = await world();
        const { contact } = await (await herDevice()).upgrade();
        await replace({ ...(await stored()), contacts: { [MAYA]: await olderPin(contact) } });
        const lie = { ...contact, keyVersion: 1 };
        serve(lie);
        await trustGrantee(ME, MAYA, lie);
        expect((await pin()).onlyVersion2).toBeUndefined();
    });

    test('is trusted all the same when the save of the note fails', async () => {
        const { serve, stored, replace, pin } = await world();
        const contact = (await began()).served();
        await replace({ ...(await stored()), contacts: { [MAYA]: await olderPin(contact) } });
        serve(contact);
        const save = auth.saveSettings.getMockImplementation()!;
        auth.saveSettings.mockRejectedValue(new TypeError('Failed to fetch'));
        expect(await trustGrantee(ME, MAYA, contact)).toEqual(keysOf(contact));
        expect(auth.saveSettings).toHaveBeenCalled();
        // The next look tries again.
        auth.saveSettings.mockImplementation(save);
        await trustGrantee(ME, MAYA, contact);
        expect((await pin()).onlyVersion2).toEqual([contact.signingPublicKey]);
    });

    test('is looked at again where another device moved her pin while a note was saved', async () => {
        const { serve, stored, replace } = await world();
        const contact = (await began()).served();
        const held = { ...(await stored()), contacts: { [MAYA]: await olderPin(contact) } };
        const without = { ...held, contacts: {} };
        serve(contact);
        // Removed there after the pin was read here, and before the note is saved over it.
        await replace(held);
        const rpc = auth.rpc.getMockImplementation()!;
        auth.rpc.mockImplementation(async (operation, input) => {
            const said = await rpc(operation, input);
            if (operation === 'identityVerifyKeys') {
                auth.rpc.mockImplementation(rpc);
                await replace(without);
            }
            return said;
        });
        await expect(trustGrantee(ME, MAYA, contact)).rejects.toBeInstanceOf(GranteeRefusedError);
        // And where the settings had moved each time the save arrived.
        await replace(held);
        const save = auth.saveSettings.getMockImplementation()!;
        const moved = [held, without];
        auth.saveSettings.mockImplementation(async (input) => {
            if (moved.length) await replace(moved.shift()!);
            return save(input);
        });
        await expect(trustGrantee(ME, MAYA, contact)).rejects.toBeInstanceOf(GranteeRefusedError);
        expect(moved).toEqual([]);
        // Removed there, and then the settings didn't load to try again: that she moved was seen all the same.
        const settings = auth.settings.getMockImplementation()!;
        for (const [fails, refused] of [
            [1, GranteeRefusedError],
            [Infinity, TypeError],
        ] as const) {
            await replace(held);
            auth.saveSettings.mockImplementationOnce(async (input) => {
                await replace(without);
                let left: number = fails;
                auth.settings.mockImplementation(async () => {
                    if (left-- > 0) throw new TypeError('Failed to fetch');
                    return settings();
                });
                return save(input);
            });
            await expect(trustGrantee(ME, MAYA, contact)).rejects.toBeInstanceOf(refused);
            auth.settings.mockImplementation(settings);
        }
    });

    test('is not opened from in a listing that read the settings before she was removed', async () => {
        const JONAS = 'a1a1a1a1-0000-4000-8000-0000000000d4';
        const { stored, replace } = await world();
        const contact = (await began()).served();
        const jonas = { ...(await began(JONAS)).served(), userId: JONAS, name: 'Jonas Weber' };
        const his = {
            [JONAS]: { ...(await olderPin(jonas)), userId: JONAS, name: jonas.name },
        };
        const held = {
            ...(await stored()),
            contacts: { [MAYA]: await olderPin(contact), ...his },
        };
        const removed = {
            ...held,
            contacts: his,
            removedContacts: { [MAYA]: new Date(0).toISOString() },
        };
        const settings = auth.settings.getMockImplementation()!;
        const save = auth.saveSettings.getMockImplementation()!;
        // What it says of each, where the settings fail to load that many times after her removal.
        const listing = async (fails: number) => {
            await replace(held);
            auth.saveSettings.mockImplementationOnce(async (input) => {
                await replace(removed);
                let left = fails;
                auth.settings.mockImplementation(async () => {
                    if (left-- > 0) throw new TypeError('Failed to fetch');
                    return settings();
                });
                return save(input);
            });
            const answers = await trustGranters(
                [contact, jonas].map((granter) => ({
                    granter: { ...granter, id: granter.userId },
                    explicit: false,
                })),
            );
            auth.settings.mockImplementation(settings);
            return answers;
        };
        const opened = { keys: expect.objectContaining({ keyVersion: jonas.keyVersion }) };
        const unread = { error: expect.any(TypeError) };
        // Read again, or not: she is never judged by the copy from before, and Jonas is by one of his own.
        expect(await listing(1)).toEqual([{ error: expect.any(GranterWaitingError) }, opened]);
        expect(await listing(2)).toEqual([unread, opened]);
        expect(await listing(Infinity)).toEqual([unread, unread]);
    });

    test('keeps what the pin noted when an older app saves it without that meanwhile', async () => {
        const { serve, stored, replace, pin } = await world();
        const contact = (await began()).served();
        serve(contact);
        await addContact(query, ME, MAYA_EMAIL);
        const noted = (await began()).served().signingPublicKey;
        const older = await olderPin(contact, 'seen');
        const held = await stored();
        await replace({ ...held, contacts: { [MAYA]: { ...older, onlyVersion2: [noted] } } });
        const rpc = auth.rpc.getMockImplementation()!;
        auth.rpc.mockImplementation(async (operation, input) => {
            const said = await rpc(operation, input);
            if (operation === 'identityVerifyKeys') {
                auth.rpc.mockImplementation(rpc);
                await replace({ ...held, contacts: { [MAYA]: older } });
            }
            return said;
        });
        await trustGrantee(ME, MAYA, contact);
        const both = [noted, contact.signingPublicKey];
        expect((await pin()).onlyVersion2).toEqual(both);
        expect((await signers()).onlyVersion2).toEqual(both);
    });

    test('has her new keys noted where an older app followed her to them first', async () => {
        const { serve, stored, replace, pin } = await world();
        const her = await began();
        const first = her.served();
        serve(first);
        await addContact(query, ME, MAYA_EMAIL);
        const link = await her.replace();
        const next = her.served();
        serve(next, [link]);
        // It keeps the first key's note, and knows nothing to say of the new one.
        const followed = async () => {
            const held = await olderPin(next, 'seen');
            const older = {
                ...held,
                previousSigningKeys: [first.signingPublicKey],
                onlyVersion2: [first.signingPublicKey],
            };
            await replace({ ...(await stored()), contacts: { [MAYA]: older } });
        };
        await followed();
        await trustGrantee(ME, MAYA, next, { follow: true });
        const both = [first.signingPublicKey, next.signingPublicKey];
        expect((await signers()).onlyVersion2).toEqual(both);
        // The links are asked for no more, and what this device knows still reaches the others.
        expect((await pin()).onlyVersion2).toEqual(both);
        await followed();
        serve(next);
        await trustGrantee(ME, MAYA, next);
        expect((await pin()).onlyVersion2).toEqual(both);
    });

    test('stays noted once this device has read it, and only for the keys it holds', async () => {
        const { stored, replace } = await world();
        const contact = (await began()).served();
        const held = await stored();
        const older = await olderPin(contact);
        const save = (saved: object) => replace({ ...held, contacts: { [MAYA]: saved } });
        await save(older);
        expect((await signers()).onlyVersion2).toBeUndefined();
        await save({ ...older, onlyVersion2: [contact.signingPublicKey] });
        await signers();
        await save(older);
        expect((await signers()).onlyVersion2).toEqual([contact.signingPublicKey]);
        // Another's keys with a note of theirs: nothing of it is taken over.
        const stranger = (await began()).served();
        const { signingPublicKey } = stranger;
        await save({ ...(await olderPin(stranger)), onlyVersion2: [signingPublicKey] });
        expect(await signers()).toMatchObject({
            current: contact.signingPublicKey,
            onlyVersion2: [contact.signingPublicKey],
        });
        await save(older);
        expect((await signers()).onlyVersion2).toEqual([contact.signingPublicKey]);
    });

    test('counts by what this device noted however many the settings note', async () => {
        const { serve, stored, replace } = await world();
        const contact = (await began()).served();
        serve(contact);
        await addContact(query, ME, MAYA_EMAIL);
        const others = Array.from({ length: ONLY_VERSION_2_MAX }, () =>
            Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
        );
        const full = { ...(await olderPin(contact)), onlyVersion2: others };
        await replace({ ...(await stored()), contacts: { [MAYA]: full } });
        const { onlyVersion2 } = await signers();
        expect(onlyVersion2).toEqual([...others, contact.signingPublicKey]);
    });

    test('has both notes where another device saved her pin before They match', async () => {
        const { serve, stored, replace, pin } = await world();
        const contact = (await began()).served();
        serve(contact);
        const noted = (await began()).served().signingPublicKey;
        const lookup = await lookupContact(query, ME, MAYA_EMAIL);
        // Added there, with a note of another key of hers: the check writes over it.
        const seen = { ...(await olderPin(contact, 'seen')), onlyVersion2: [noted] };
        await replace({ ...(await stored()), contacts: { [MAYA]: seen } });
        await pinContact(query, ME, lookup);
        expect(await pinTrust(await pin())).toBe('verified');
        expect((await pin()).onlyVersion2).toEqual([noted, contact.signingPublicKey]);
        // Checked there by an older app: that pin is kept, and gets the note.
        const checked = { ...(await olderPin(contact)), verifiedThere: true };
        await replace({ ...(await stored()), contacts: { [MAYA]: checked } });
        await pinContact(query, ME, lookup);
        expect(await pin()).toMatchObject({
            verifiedThere: true,
            onlyVersion2: [contact.signingPublicKey],
        });
    });

    test('takes what this device noted along when Continue accepts other keys', async () => {
        const { serve, stored, replace, pin } = await world();
        const her = await began();
        const first = her.served();
        serve(first);
        await addContact(query, ME, MAYA_EMAIL);
        // Another's keys in the settings, so only this device knows hers; then new ones with no link.
        const stranger = (await began()).served();
        await replace({ ...(await stored()), contacts: { [MAYA]: await olderPin(stranger) } });
        await her.replace();
        const next = her.served();
        serve(next);
        await continueWith(query, ME, { contactId: MAYA, name: next.name, email: MAYA_EMAIL });
        expect(await pin()).toMatchObject({
            signingPublicKey: next.signingPublicKey,
            onlyVersion2: [first.signingPublicKey],
        });
    });

    test('stays noted on this device whatever becomes of the settings', async () => {
        const { serve, stored, replace } = await world();
        const contact = (await began()).served();
        serve(contact);
        await addContact(query, ME, MAYA_EMAIL);
        const held = await stored();
        await replace({ ...held, contacts: { [MAYA]: await olderPin(contact) } });
        expect(await signers()).toMatchObject({
            current: contact.signingPublicKey,
            onlyVersion2: [contact.signingPublicKey],
        });
        // Another's keys written in her place: this device goes by the ones it holds.
        const stranger = (await began()).served();
        await replace({ ...held, contacts: { [MAYA]: await olderPin(stranger) } });
        expect(await signers()).toMatchObject({
            current: contact.signingPublicKey,
            onlyVersion2: [contact.signingPublicKey],
        });
    });

    test('is added all the same where there is room for her and not for the note', async () => {
        const { serve, stored, replace, pin } = await world();
        const contact = (await began()).served();
        serve(contact);
        const { fingerprint: _, ...rest } = await olderPin(contact);
        const fresh = { ...rest, fingerprint: '', firstSeen: 'added' };
        const settings = { ...(await stored()), contacts: { [MAYA]: fresh }, note: '' };
        const room = SETTINGS_MAX_BYTES - new TextEncoder().encode(JSON.stringify(settings)).length;
        await replace({ ...settings, contacts: {}, note: 'x'.repeat(room - 20) });
        await addContact(query, ME, MAYA_EMAIL);
        expect(await pinTrust(await pin())).toBe('seen');
        expect((await pin()).onlyVersion2).toBeUndefined();
        // This device keeps the note by itself, and doesn't try to save it again for every item looked at.
        await trustGrantee(ME, MAYA, contact);
        expect((await signers()).onlyVersion2).toEqual([contact.signingPublicKey]);
        auth.rpc.mockClear();
        for (let item = 0; item < 3; item++) await trustGrantee(ME, MAYA, contact);
        expect(auth.rpc.mock.calls.filter(([name]) => name === 'identityVerifyKeys')).toEqual([]);
        // Another device made room.
        await replace({ ...(await stored()), note: '' });
        await trustGrantee(ME, MAYA, contact);
        expect((await pin()).onlyVersion2).toEqual([contact.signingPublicKey]);
    });

    /* Her keys replaced, over settings that hold `note` too; `lost`: the save lands and its answer doesn't. */
    const replaced = async (note: string, lost = false) => {
        const w = await world();
        const her = await began();
        const first = her.served();
        w.serve(first);
        await addContact(query, ME, MAYA_EMAIL);
        await w.replace({ ...(await w.stored()), note });
        const link = await her.replace();
        const next = her.served();
        w.serve(next, [link]);
        const save = auth.saveSettings.getMockImplementation()!;
        if (lost)
            auth.saveSettings.mockImplementation(async (input) => {
                await save(input);
                throw new TypeError('Failed to fetch');
            });
        const followed = trustGrantee(ME, MAYA, next, { follow: true });
        if (lost) await expect(followed).rejects.toThrow('Failed to fetch');
        else expect(await followed).toEqual(keysOf(next));
        auth.saveSettings.mockImplementation(save);
        return { ...w, first: first.signingPublicKey, next: next.signingPublicKey };
    };
    test.each([false, true])(
        'has her new keys noted here where the settings have no room for it (answer lost: %s)',
        async (lost) => {
            const size = async (w: Awaited<ReturnType<typeof world>>) =>
                new TextEncoder().encode(JSON.stringify(await w.stored())).length;
            const room = SETTINGS_MAX_BYTES - (await size(await replaced('')));
            // Ten bytes short for both notes, which leaves enough for her new keys with the first.
            const { pin, first, next } = await replaced('x'.repeat(room + 10), lost);
            expect(await pin()).toMatchObject({ signingPublicKey: next, onlyVersion2: [first] });
            // The links that showed it are asked for no more: lost here, it would be lost for good.
            expect((await signers()).onlyVersion2).toEqual([first, next]);
        },
    );

    test('is trusted and judged by what the settings note where this browser can’t keep it', async () => {
        const { serve, stored, replace, pin, disk } = await world();
        const contact = (await began()).served();
        serve(contact);
        const held = await stored();
        const older = await olderPin(contact);
        const save = (saved: object) => replace({ ...held, contacts: { [MAYA]: saved } });
        await save(older);
        // Somebody this browser holds nothing for yet can't go unremembered.
        disk.full = true;
        await expect(signers()).rejects.toBeInstanceOf(GuardUnsavedError);
        disk.full = false;
        bindContactsToQueries(new QueryClient());
        try {
            expect((await signers()).onlyVersion2).toBeUndefined();
            disk.full = true;
            // Opening Contacts finds the first note: what is judged next goes by it.
            const noted = (await began()).served().signingPublicKey;
            await save({ ...older, onlyVersion2: [noted] });
            await contactStandings(ME);
            expect((await signers()).onlyVersion2).toEqual([noted]);
            await save({ ...older, onlyVersion2: [contact.signingPublicKey] });
            // Sharing with her says that what is drawn has to be judged again.
            expect(await granteeKeys(ME, await pin())).toMatchObject({ trustChanged: true });
            expect((await signers()).onlyVersion2).toEqual([contact.signingPublicKey]);
            // Once: a list of what she shared reads the settings no more often for it.
            const revision = guardRevision();
            for (let item = 0; item < 3; item++) await trustGrantee(ME, MAYA, contact);
            expect(guardRevision()).toBe(revision);
            // Dropped by an older app and noted again: judged anew each time.
            await save(older);
            bindContactsToQueries(new QueryClient());
            expect((await signers()).onlyVersion2).toBeUndefined();
            await save({ ...older, onlyVersion2: [contact.signingPublicKey] });
            await trustGrantee(ME, MAYA, contact);
            expect((await signers()).onlyVersion2).toEqual([contact.signingPublicKey]);
        } finally {
            bindContactsToQueries(undefined as never);
        }
        // With room again it is kept, whatever an older app saves then.
        disk.full = false;
        await signers();
        await save(older);
        expect((await signers()).onlyVersion2).toEqual([contact.signingPublicKey]);
    });

    test('waits where what this browser keeps can’t be read any more when a note is written', async () => {
        const { serve, stored, replace, disk } = await world();
        const contact = (await began()).served();
        serve(contact);
        const held = await stored();
        const older = await olderPin(contact);
        await replace({ ...held, contacts: { [MAYA]: older } });
        await signers();
        const noted = { ...older, onlyVersion2: [contact.signingPublicKey] };
        await replace({ ...held, contacts: { [MAYA]: noted } });
        disk.otherKeyAtWrite = true;
        await expect(trustGrantee(ME, MAYA, contact)).rejects.toBeInstanceOf(GuardUnreadableError);
    });
});

/*
 * A key change's work names whom it seals to again without the link of their upgrade, and the server
 * ends the share of whoever the change leaves out: the item would be gone for them, and nobody told.
 */
describe('a key change, to a contact who upgraded', () => {
    const without = (served: Served) => ({ ...served, upgrade: undefined });

    test('seals to the larger keys, having asked for the link once', async () => {
        const { serve, pin, her, server } = await known();
        const { contact, link } = await her.upgrade();
        serve(contact, [link]);
        // Nothing is saved, so every item shared with her finds the pin from before.
        server.full = true;
        for (let item = 0; item < 3; item++)
            expect(await trustGrantee(ME, MAYA, without(contact))).toEqual(keysOf(contact));
        expect(auth.contactSuccession.mock.calls).toEqual([[MAYA, 1]]);
        server.full = false;
        expect((await pin()).keyVersion).toBe(1);
    });

    test('is no changed account where another device followed the upgrade first', async () => {
        const { serve, stored, replace, her } = await known();
        const { contact, link } = await her.upgrade();
        const held = await stored();
        await replace({
            ...held,
            contacts: {
                [MAYA]: { ...held.contacts[MAYA]!, ...(await pinOfServed(contact, 'verified')) },
            },
        });
        serve(contact, [link]);
        expect(await trustGrantee(ME, MAYA, without(contact))).toEqual(keysOf(contact));
    });

    test('is no verdict on her when the link can’t be asked for, and is asked again', async () => {
        const { serve, her } = await known();
        const { contact, link } = await her.upgrade();
        serve(contact, [link]);
        auth.contactSuccession.mockRejectedValueOnce(new Error('No connection.'));
        const refused = await trustGrantee(ME, MAYA, without(contact)).catch((error) => error);
        expect(refused).not.toBeInstanceOf(GranteeRefusedError);
        expect(refused).toMatchObject({ message: 'No connection.' });
        expect(await trustGrantee(ME, MAYA, without(contact))).toEqual(keysOf(contact));
    });

    test('picks no link out of a reply with one in it that can’t be read, and asks again', async () => {
        const { serve, pin, her } = await known();
        const before = await pin();
        const { contact, link } = await her.upgrade();
        for (const unread of [{ ...link, kind: 'handover' }, null])
            for (const links of [
                [unread, link],
                [link, unread],
            ]) {
                serve(contact, links as MemberLink[]);
                const refused = await trustGrantee(ME, MAYA, without(contact)).catch((e) => e);
                // No verdict on her, or the server would end her share.
                expect(refused).toBeInstanceOf(Error);
                expect(refused).not.toBeInstanceOf(GranteeRefusedError);
                expect(await pin()).toEqual(before);
            }
        serve(contact, [link]);
        expect(await trustGrantee(ME, MAYA, without(contact))).toEqual(keysOf(contact));
    });

    test('finds a link that came a moment after the keys', async () => {
        const { serve, her } = await known();
        const { contact, link } = await her.upgrade();
        const began = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(began);
        serve(contact, []);
        for (let item = 0; item < 3; item++)
            await expect(trustGrantee(ME, MAYA, without(contact))).rejects.toBeInstanceOf(
                GranteeRefusedError,
            );
        expect(auth.contactSuccession).toHaveBeenCalledTimes(1);
        serve(contact, [link]);
        clock.mockReturnValue(began + 10_000);
        expect(await trustGrantee(ME, MAYA, without(contact))).toEqual(keysOf(contact));
        clock.mockRestore();
    });

    test('leaves out somebody who replaced their keys, as before, or whose link is another’s', async () => {
        const { serve, her } = await known();
        const upgraded = await her.upgrade();
        const last = await her.replaceAfter(upgraded.identity);
        serve(last.contact, [upgraded.link, last.link]);
        await expect(trustGrantee(ME, MAYA, last.contact)).rejects.toBeInstanceOf(
            GranteeRefusedError,
        );
        const theirs = await (await herDevice()).upgrade();
        serve(upgraded.contact, [theirs.link]);
        await expect(trustGrantee(ME, MAYA, without(upgraded.contact))).rejects.toBeInstanceOf(
            GranteeRefusedError,
        );
    });
});

describe('a lying server', () => {
    const flip = (value: string, at: number) => {
        const raw = Buffer.from(value, 'base64url');
        raw[at]! ^= 1;
        return raw.toString('base64url');
    };
    type Her = Awaited<ReturnType<typeof herDevice>>;
    type Lie = (
        real: Awaited<ReturnType<Her['upgrade']>>,
        her: Her,
    ) => Promise<{ contact: Served; links?: MemberLink[] }>;
    /* Keys of the server's own, with a keys statement that holds. */
    const planted = async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const identity = await createIdentityV3(root, MAYA, 2);
        return { identity, served: publicIdentityV3(identity), root };
    };
    /* An upgrade from Maya's keys to the server's, signed with whichever of her two keys it broke. */
    const forged = async (
        her: Her,
        broke: 'signingKey' | 'mlDsaSecretKey' | null,
        userId = MAYA,
    ) => {
        const { identity, served, root } = await planted();
        const [hers, own] = [await her.secrets(), await (await herDevice()).secrets()];
        const keys = broke ? { ...own, [broke]: hers[broke] } : hers;
        const old = her.served();
        const fields = {
            oldKeyVersion: old.keyVersion,
            newKeyVersion: identity.keyVersion,
            signingPublicKey: old.signingPublicKey,
            oldEncryptionPublicKey: old.encryptionPublicKey,
            oldMlDsaPublicKey: old.mlDsaPublicKey,
            newEncryptionPublicKey: served.encryptionPublicKey,
            newMlDsaPublicKey: served.mlDsaPublicKey,
            newKemPublicKey: served.kemPublicKey,
        };
        const signature = await signUpgrade(await upgradeStatement({ ...fields, userId }), {
            signingKey: keys.signingKey,
            oldMlDsaSecretKey: keys.mlDsaSecretKey,
            newMlDsaSecretKey: (await openIdentityV3(root, MAYA, identity)).mlDsaSecretKey,
        });
        const link: Upgrade = {
            ...fields,
            signature: Buffer.from(signature).toString('base64url'),
            kind: 'upgrade',
        };
        return {
            contact: asContact({ ...served, signingPublicKey: old.signingPublicKey }, 3, link),
        };
    };
    const lies: Record<string, Lie> = {
        'serves the larger keys and says nothing of a link': async ({ contact }) => {
            const { upgrade: _, ...bare } = contact;
            return { contact: bare };
        },
        'serves its own keys beside her real link': async ({ contact, link }) => ({
            contact: asContact(
                { ...(await planted()).served, signingPublicKey: contact.signingPublicKey },
                3,
                link,
            ),
        }),
        'swaps only the ML-KEM key': async ({ contact }) => ({
            contact: { ...contact, kemPublicKey: (await planted()).served.kemPublicKey },
        }),
        'swaps only the ML-DSA key': async ({ contact }) => ({
            contact: { ...contact, mlDsaPublicKey: (await planted()).served.mlDsaPublicKey },
        }),
        'forges a link with her Ed25519 key broken, but not her ML-DSA one': (_, her) =>
            forged(her, 'signingKey'),
        'forges a link with her ML-DSA key broken, but not her Ed25519 one': (_, her) =>
            forged(her, 'mlDsaSecretKey'),
        'serves a link both her keys signed for another account': (_, her) =>
            forged(her, null, 'a1a1a1a1-0000-4000-8000-000000000009'),
        'breaks the old ML-DSA half': async ({ contact, link }) => ({
            contact: {
                ...contact,
                upgrade: { ...link, signature: flip(link.signature, 64 + 9) },
            },
        }),
        'breaks the new key’s own half of the signature': async ({ contact, link }) => ({
            contact: {
                ...contact,
                upgrade: { ...link, signature: flip(link.signature, 64 + 3309 + 9) },
            },
        }),
        'raises the link’s key version': async ({ contact, link }) => ({
            contact: { ...contact, keyVersion: 9, upgrade: { ...link, newKeyVersion: 9 } },
        }),
        'calls her larger keys version 1': async ({ contact }) => ({
            contact: { ...contact, identityVersion: 1 },
        }),
        'gives her larger keys no version': async ({ contact }) => {
            const { identityVersion: _, ...bare } = contact;
            return { contact: bare as Served };
        },
        'names the upgrade a succession': async ({ contact, link }) => {
            const { kind: _kind, signingPublicKey, ...rest } = link;
            const { upgrade: _, ...bare } = contact;
            return {
                contact: bare,
                links: [
                    {
                        ...rest,
                        oldSigningPublicKey: signingPublicKey,
                        newSigningPublicKey: signingPublicKey,
                    },
                ],
            };
        },
        'adds a replacement of its own after hers': async ({ contact, link }) => {
            const mine = await planted();
            const next = await replaceIdentityV3(mine.root, MAYA, mine.identity);
            return {
                contact: asContact(publicIdentityV3(next.identity), 3),
                links: [
                    link,
                    {
                        ...next.link,
                        oldEncryptionPublicKey: contact.encryptionPublicKey,
                        oldSigningPublicKey: contact.signingPublicKey,
                        oldMlDsaPublicKey: contact.mlDsaPublicKey,
                        kind: 'replacement',
                    },
                ],
            };
        },
    };
    for (const [name, lie] of Object.entries(lies))
        test(`that ${name} moves no pin and gets nothing sealed`, async () => {
            const { serve, pin, her } = await known();
            const before = await pin();
            const { contact, links } = await lie(await her.upgrade(), her);
            serve(contact, links ?? (contact.upgrade ? [contact.upgrade] : []));
            await expect(trustGrantee(ME, MAYA, contact)).rejects.toThrow();
            // A link that came and doesn't hold is no reason to ask for the rest: that says who is pinned here.
            if (contact.upgrade) expect(auth.contactSuccession).not.toHaveBeenCalled();
            await expect(trustGrantee(ME, MAYA, contact, { follow: true })).rejects.toBeInstanceOf(
                AccountChangedError,
            );
            expect(await listed(contact)).toHaveProperty('error');
            expect(await lookupContact(query, ME, MAYA_EMAIL)).toMatchObject({
                verified: false,
                changed: true,
                wasVerified: true,
            });
            expect(await pin()).toEqual(before);
        });

    test('that goes back to the smaller keys once the larger ones are held gets nothing sealed to them', async () => {
        const { serve, pin, her } = await known();
        const old = her.served();
        const { contact, link } = await her.upgrade();
        serve(contact);
        await trustGrantee(ME, MAYA, contact);
        const after = await pin();
        for (const back of [
            old,
            { ...old, upgrade: link },
            { ...old, keyVersion: 9, upgrade: link },
        ]) {
            serve(back, [link]);
            await expect(trustGrantee(ME, MAYA, back, { follow: true })).rejects.toBeInstanceOf(
                AccountChangedError,
            );
            expect(await pin()).toEqual(after);
        }
    });

    test('that hides the upgrade leaves the checked keys working, and warns about nothing', async () => {
        const { serve, pin, her } = await known();
        const old = her.served();
        await her.upgrade();
        serve(old);
        expect(await trustGrantee(ME, MAYA, old, { follow: true })).toEqual(keysOf(old));
        expect(await pinTrust(await pin())).toBe('verified');
    });
});
