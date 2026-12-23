// @vitest-environment node
import 'fake-indexeddb/auto';
import type { ContactIdentity } from '@hushos/auth/api';
import type { SettingsEnvelope } from '@hushos/crypto';
import { CONTACTS_FULL, SETTINGS_MAX_BYTES, keyCommitment, pinTrust } from '@hushos/crypto/pins';
import { pinOfServed, type signersFromPins } from '@hushos/drive/trust';
import { QueryClient } from '@tanstack/react-query';
import { openDB } from 'idb';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
    createIndexedDbContactGuard,
    deleteContactGuard,
    GUARD_RACED,
    GUARD_UNREADABLE,
    GUARD_UNSAVED,
    type ContactGuardStore,
    type GuardSealer,
    withGuardLock,
} from './contact-guard';
import { account } from '@/lib/groups/worker-testkit';
import { MARKS_UNREADABLE, rememberSettingsSeen } from './rollback-marks';

/*
 * Sharing on first use (docs/optional-verification.md 2, 8 "PR 3"), against a
 * real crypto worker and a server that keeps the settings with its
 * compare-and-set: someone added is shared with at once, sealed to the keys
 * pinned and to nothing else; a change with no signed chain pauses that one
 * person until Continue or a check; and this device's guard (2.8) keeps a
 * replaced settings document, a lost answer, a crash or a failed write from
 * ever turning into a share to keys nobody pinned.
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
        store: { subscribe: () => () => {}, getState: () => ({ unlockedUserId: ME }) },
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({ onStaleIdentity: () => {} }));
vi.mock('@/lib/trust/own-identity', () => ({
    openOwnIdentity: async () => ({ envelope: { keyVersion: 1 }, keyVersion: 1 }),
}));

/* Runs as the signing keys are worked out of the pins read, before they are handed out. */
const deriving = vi.hoisted(() => ({ hold: async () => {} }));
vi.mock('@hushos/drive/trust', async (original) => {
    const trust = (await original()) as { signersFromPins: typeof signersFromPins };
    return {
        ...trust,
        signersFromPins: async (...pins: Parameters<typeof signersFromPins>) => {
            await deriving.hold();
            return trust.signersFromPins(...pins);
        },
    };
});

const contacts = await import('./contacts');
const {
    AccountChangedError,
    addContact,
    bindContactsToQueries,
    continueWith,
    GranterWaitingError,
    lookupContact,
    pinContact,
    removeContact,
    resealPending,
    setContactGuard,
    trustedSigners,
    trustGrantee,
    trustGranters,
} = contacts;

/* One person's answer from the listing's: their keys, or what refused them thrown. */
async function trustGranter(
    granter: Parameters<typeof trustGranters>[0][number]['granter'],
    { explicit = false } = {},
) {
    const [answer] = await trustGranters([{ granter, explicit }]);
    if (answer && 'keys' in answer) return answer.keys;
    throw answer?.error;
}

/* The guard sealed by this account's own worker, as the app seals it (lib/trust/contacts.ts guardSealer). */
type Device = Awaited<ReturnType<Awaited<ReturnType<typeof account>>['device']>>;
const sealerOf = (device: Device): GuardSealer => ({
    ready: async () => {},
    ids: async (userId, contactIds) =>
        (await device.call('contactGuardIds', { userId, contactIds })).ids,
    seal: async (userId, rows) => (await device.call('contactGuardSeal', { userId, rows })).rows,
    open: async (userId, kind, rows) =>
        (await device.call('contactGuardOpen', { userId, kind, rows })).rows,
});

/* Someone's account as the server serves it: a fresh account under one id is "starting over". */
async function person(userId: string, email: string, name: string) {
    const who = await account(userId);
    const served: ContactIdentity = {
        userId,
        email,
        name,
        identityVersion: 2,
        ...who.served,
    };
    return served;
}
const granter = (served: ContactIdentity) => ({ ...served, id: served.userId });

/*
 * This account, its worker, and the server: the settings row with its
 * compare-and-set (a save whose answer is lost still lands), the identities it
 * serves by email, and the guard's store, which a test can make fail.
 */
async function world() {
    kept.clear();
    const me = await account(ME);
    const device = await me.device();
    const server = {
        version: me.stored.version,
        envelope: me.stored.envelope as SettingsEnvelope | null,
        saves: 0,
        loseNextAnswer: false,
        /*
         * The next save times out on the client before the server has run it; `land` runs it
         * later, with the server's compare-and-set, as a transaction that commits late would.
         */
        holdNextSave: false,
        land: null as null | (() => boolean),
        /* Another device's save, landing between this one's read and its save. */
        beforeNextSave: null as null | (() => Promise<void>),
        served: new Map<string, ContactIdentity>(),
    };
    auth.rpc.mockImplementation((operation, input) => device.call(operation, input));
    auth.settings.mockImplementation(async () => ({
        settings: server.envelope,
        settingsKey: me.stored.key,
        settingsVersion: server.version,
    }));
    auth.saveSettings.mockImplementation(
        async (input: { expectedVersion: number; nonce: string; ciphertext: string }) => {
            const between = server.beforeNextSave;
            server.beforeNextSave = null;
            await between?.();
            if (server.holdNextSave) {
                server.holdNextSave = false;
                server.land = () => {
                    if (input.expectedVersion !== server.version) return false;
                    server.saves++;
                    server.version++;
                    server.envelope = {
                        version: 2,
                        settingsVersion: server.version,
                        nonce: input.nonce,
                        ciphertext: input.ciphertext,
                    };
                    return true;
                };
                throw new Error('The request timed out.');
            }
            if (input.expectedVersion !== server.version)
                throw new Error('Your settings changed on another device.');
            server.saves++;
            server.version++;
            server.envelope = {
                version: 2,
                settingsVersion: server.version,
                nonce: input.nonce,
                ciphertext: input.ciphertext,
            };
            if (server.loseNextAnswer) {
                server.loseNextAnswer = false;
                throw new Error('Failed to fetch');
            }
            return { settingsVersion: server.version };
        },
    );
    auth.lookupContact.mockImplementation(async (email: string) => {
        const contact = server.served.get(email);
        if (!contact) throw new Error('No HushOS account uses that email.');
        return { contact };
    });
    // Nobody here replaced their keys with a signed chain: every change below has none.
    auth.contactSuccession.mockResolvedValue({ links: [] });

    const guardName = `hushos-contact-guard-test-${Math.random()}`;
    const real = createIndexedDbContactGuard(sealerOf(device), guardName);
    const fail = { read: false, pending: null as Error | null, commit: null as Error | null };
    const store: ContactGuardStore = {
        ...real,
        entry: (...args) => (fail.read ? Promise.reject(new Error('read')) : real.entry(...args)),
        entries: (...args) =>
            fail.read ? Promise.reject(new Error('read')) : real.entries(...args),
        putPending: (...args) =>
            fail.pending ? Promise.reject(fail.pending) : real.putPending(...args),
        commit: (...args) => (fail.commit ? Promise.reject(fail.commit) : real.commit(...args)),
    };
    const persist = vi.fn(async () => true);
    setContactGuard({ store, persist });

    const maya = await person(MAYA, MAYA_EMAIL, 'Maya Lindqvist');
    server.served.set(MAYA_EMAIL, maya);
    /* The settings as stored now, opened by this account's worker. */
    const stored = async () =>
        (await device.call('settingsOpen', { userId: ME, envelope: server.envelope }))
            .settings as Awaited<ReturnType<typeof contacts.readSettingsForWrite>>['settings'];
    /* A copy of the settings sealed at the next sequence, as a server replaying a fork serves it. */
    const replace = async (settings: Awaited<ReturnType<typeof stored>>) => {
        const { envelope } = await device.call('settingsSeal', {
            userId: ME,
            settingsVersion: server.version + 1,
            settings: settings as never,
        });
        server.version++;
        server.envelope = envelope;
    };
    return { device, server, maya, store, real, fail, persist, stored, replace, guardName };
}

/* Maya starts her account over: new keys under her id, and no chain from the old ones. */
async function startOver(w: Awaited<ReturnType<typeof world>>) {
    const fresh = await person(MAYA, MAYA_EMAIL, 'Maya Lindqvist');
    w.server.served.set(MAYA_EMAIL, fresh);
    return fresh;
}

const query = undefined as never;
const change = { contactId: MAYA, name: 'Maya Lindqvist', email: MAYA_EMAIL };

beforeEach(() => {
    auth.rpc.mockReset();
});

describe('adding someone and sharing with them', () => {
    test('sharing after Add seals to the pinned keys and to nothing else', async () => {
        const w = await world();
        const added = await addContact(query, ME, MAYA_EMAIL);
        expect(added.outcome).toBe('added');
        const pin = (await w.stored()).contacts[MAYA]!;
        // First-seen, never verified: no words were compared.
        expect(await pinTrust(pin)).toBe('seen');
        expect(pin.firstSeen).toBe('added');
        expect(await trustGrantee(ME, MAYA, w.maya)).toEqual({
            keyVersion: 1,
            encryptionPublicKey: w.maya.encryptionPublicKey,
            kemPublicKey: w.maya.kemPublicKey,
        });
        // The server serving other keys for Maya gets nothing sealed to them.
        const other = await startOver(w);
        await expect(trustGrantee(ME, MAYA, other)).rejects.toBeInstanceOf(AccountChangedError);
        await expect(contacts.granteeKeys(ME, pin)).rejects.toBeInstanceOf(AccountChangedError);
        // Adding again over other keys is the notice, never a second pin.
        expect((await addContact(query, ME, MAYA_EMAIL)).outcome).toBe('changed');
        expect((await w.stored()).contacts[MAYA]!.encryptionPublicKey).toBe(
            w.maya.encryptionPublicKey,
        );
    });

    test('a storage refusal of persistence changes nothing, and a failed guard write stops the add', async () => {
        const w = await world();
        w.persist.mockResolvedValue(false);
        expect((await addContact(query, ME, MAYA_EMAIL)).outcome).toBe('added');
        expect(w.persist).toHaveBeenCalled();
        const again = await world();
        again.persist.mockRejectedValue(new Error('denied'));
        expect((await addContact(query, ME, MAYA_EMAIL)).outcome).toBe('added');
        expect(await trustGrantee(ME, MAYA, again.maya)).toMatchObject({
            encryptionPublicKey: again.maya.encryptionPublicKey,
        });

        // Quota: the act stops before the settings are saved, and says so.
        const full = await world();
        full.fail.pending = new DOMException('full', 'QuotaExceededError');
        await expect(addContact(query, ME, MAYA_EMAIL)).rejects.toThrow(GUARD_UNSAVED);
        expect(full.server.saves).toBe(0);
        await expect(trustGrantee(ME, MAYA, full.maya)).rejects.toThrow(/Add them to Contacts/);
    });
});

describe('adding someone already there', () => {
    test('says when the add itself moved trust, so what is drawn is judged again', async () => {
        const w = await world();
        // A pin from before post-quantum identities: adding them makes it first-seen and remembers them.
        const legacy = {
            userId: MAYA,
            email: MAYA_EMAIL,
            name: 'Maya Lindqvist',
            pinnedAt: '2026-01-01T00:00:00.000Z',
            encryptionPublicKey: w.maya.encryptionPublicKey,
            signingPublicKey: w.maya.signingPublicKey,
            fingerprint: 'words-from-before',
        };
        await w.replace({ version: 2, contacts: { [MAYA]: legacy } } as never);
        const first = await addContact(query, ME, MAYA_EMAIL);
        expect(first).toMatchObject({ outcome: 'already', trustChanged: true });
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('seen');
        // Adding again moves nothing.
        expect(await addContact(query, ME, MAYA_EMAIL)).toMatchObject({
            outcome: 'already',
            trustChanged: false,
        });
    });
});

describe('sharing with someone already there', () => {
    test('says when the share’s check moved trust, so what is drawn is judged again', async () => {
        const w = await world();
        const legacy = {
            userId: MAYA,
            email: MAYA_EMAIL,
            name: 'Maya Lindqvist',
            pinnedAt: '2026-01-01T00:00:00.000Z',
            encryptionPublicKey: w.maya.encryptionPublicKey,
            signingPublicKey: w.maya.signingPublicKey,
            fingerprint: 'words-from-before',
        };
        await w.replace({ version: 2, contacts: { [MAYA]: legacy } } as never);
        // The check makes the legacy pin first-seen and remembers her.
        expect(await contacts.granteeKeys(ME, legacy as never)).toMatchObject({
            trustChanged: true,
        });
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('seen');
        // Sharing again moves nothing.
        const pin = (await w.stored()).contacts[MAYA]!;
        expect(await contacts.granteeKeys(ME, pin)).toMatchObject({ trustChanged: false });
    });
});

describe('the re-seal a Continue asks for', () => {
    test('is acknowledged only for the keys a pass read, never for keys a Continue moved to while it ran', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await startOver(w);
        await continueWith(query, ME, change);
        // A pass reads what is owed ...
        expect(await resealPending(ME)).toEqual([MAYA]);
        // ... while she starts over again and Continue asks for a re-seal to her newest keys.
        await startOver(w);
        await continueWith(query, ME, change);
        // The pass sealed to the keys it read: what Continue asked since is still owed.
        await contacts.resealedTo(ME, [MAYA]);
        expect(await resealPending(ME)).toEqual([MAYA]);
        // The next pass reads it and settles it.
        await contacts.resealedTo(ME, [MAYA]);
        expect(await resealPending(ME)).toEqual([]);
    });
});

describe('a rotation with no room to save a migration', () => {
    test('seals to a legacy pin’s own keys without saving or remembering anything; other keys stay a verdict', async () => {
        const w = await world();
        const legacy = {
            userId: MAYA,
            email: MAYA_EMAIL,
            name: 'Maya Lindqvist',
            pinnedAt: '2026-01-01T00:00:00.000Z',
            encryptionPublicKey: w.maya.encryptionPublicKey,
            signingPublicKey: w.maya.signingPublicKey,
            fingerprint: '',
        };
        // Room for the legacy pin, none for it made first-seen (its two key digests more).
        const bare = JSON.stringify({ version: 2, contacts: { [MAYA]: legacy }, padding: '' });
        const padding = 'x'.repeat(SETTINGS_MAX_BYTES - new TextEncoder().encode(bare).length - 40);
        await w.replace({ version: 2, contacts: { [MAYA]: legacy }, padding } as never);
        // Left out, the server would revoke her for the owner's full settings; stopped, the rotation would never finish.
        expect(await trustGrantee(ME, MAYA, w.maya, { sealUnsaved: true })).toEqual({
            keyVersion: 1,
            encryptionPublicKey: w.maya.encryptionPublicKey,
            kemPublicKey: w.maya.kemPublicKey,
        });
        // No new trust: the pin stays as it was, and this device remembers nothing.
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('legacy');
        expect(await w.real.entry(ME, MAYA)).toBeFalsy();
        // The person's own act (the share dialog) says the settings are full.
        await expect(trustGrantee(ME, MAYA, w.maya)).rejects.toThrow(CONTACTS_FULL);
        // Other keys served for her stay a verdict.
        const other = await startOver(w);
        await expect(trustGrantee(ME, MAYA, other, { sealUnsaved: true })).rejects.toBeInstanceOf(
            AccountChangedError,
        );
    });
});

describe('a change with no signed chain', () => {
    test('shares nothing, re-seals nothing and opens nothing new until Continue, which moves to the new keys only', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const before = w.maya;
        const after = await startOver(w);
        // New shares and re-sealing (the same keys behind both), and opening something new.
        await expect(trustGrantee(ME, MAYA, after)).rejects.toBeInstanceOf(AccountChangedError);
        await expect(trustGranter(granter(after))).rejects.toBeInstanceOf(AccountChangedError);
        expect(await resealPending(ME)).toEqual([]);
        expect(contacts.accountChangeOf(ME, MAYA)).not.toBeNull();

        const pin = await continueWith(query, ME, change);
        expect(contacts.accountChangeOf(ME, MAYA)).toBeNull();
        expect(await pinTrust(pin)).toBe('seen');
        // What they signed before reads as theirs with earlier keys.
        expect(pin.previousSigningKeys).toEqual([before.signingPublicKey]);
        // What was shared waits to be sealed again, and only to the keys served now.
        expect(await resealPending(ME)).toEqual([MAYA]);
        expect(await trustGrantee(ME, MAYA, after)).toEqual({
            keyVersion: 1,
            encryptionPublicKey: after.encryptionPublicKey,
            kemPublicKey: after.kemPublicKey,
        });
        await expect(trustGrantee(ME, MAYA, before)).rejects.toBeInstanceOf(AccountChangedError);
    });

    test('a check of their own words over a pin taken on a family’s word makes it this person’s own', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await pinContact(query, ME, await lookupContact(query, ME, MAYA_EMAIL));
        // As Trust as family left a pin before 3.7: her very keys, on a family's word.
        const loaded = await contacts.readSettingsForWrite(ME);
        await contacts.compareAndSetSettings(ME, loaded.version, {
            ...loaded.settings,
            contacts: {
                ...loaded.settings.contacts,
                [MAYA]: {
                    ...loaded.settings.contacts[MAYA]!,
                    trustedVia: 'f0f0f0f0-0000-4000-8000-00000000000f',
                    trustedViaFamily: 'Lindqvist',
                } as never,
            },
        });
        expect((await w.stored()).contacts[MAYA]).toMatchObject({ trustedVia: expect.any(String) });
        // They match: the family's word goes, and the check is hers.
        await pinContact(query, ME, await lookupContact(query, ME, MAYA_EMAIL));
        const pin = (await w.stored()).contacts[MAYA]! as {
            trustedVia?: unknown;
            trustedViaFamily?: unknown;
        };
        expect(pin.trustedVia ?? null).toBeNull();
        expect(pin.trustedViaFamily).toBeUndefined();
        expect(await pinTrust(pin as never)).toBe('verified');
    });

    test('a verified contact’s change needs Continue or a check, and Continue drops the verified state', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await pinContact(query, ME, await lookupContact(query, ME, MAYA_EMAIL));
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('verified');
        const after = await startOver(w);
        await expect(trustGrantee(ME, MAYA, after)).rejects.toBeInstanceOf(AccountChangedError);
        const looked = await lookupContact(query, ME, MAYA_EMAIL);
        expect(looked).toMatchObject({ changed: true, wasVerified: true, verified: false });

        // A check over the new keys is a Continue that is also verified, and what was shared
        // with her waits to be sealed to them.
        expect((await pinContact(query, ME, looked)).resealShares).toBe(true);
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('verified');
        expect(await resealPending(ME)).toEqual([MAYA]);
        expect(await trustGrantee(ME, MAYA, after)).toMatchObject({
            encryptionPublicKey: after.encryptionPublicKey,
        });

        // And Continue, the other way on, leaves it not verified.
        const third = await startOver(w);
        await continueWith(query, ME, change);
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('seen');
        expect((await lookupContact(query, ME, MAYA_EMAIL)).verified).toBe(false);
        expect(await trustGrantee(ME, MAYA, third)).toMatchObject({
            encryptionPublicKey: third.encryptionPublicKey,
        });
    });
});

describe('opening something shared', () => {
    test('from someone new pins the keys it came with, and a share under other keys then pauses', async () => {
        const w = await world();
        const keys = await trustGranter(granter(w.maya), { explicit: true });
        expect(keys.signingPublicKey).toBe(w.maya.signingPublicKey);
        const pin = (await w.stored()).contacts[MAYA]!;
        expect(pin.firstSeen).toBe('shared-with-me');
        expect(await pinTrust(pin)).toBe('seen');
        const other = await startOver(w);
        await expect(trustGranter(granter(other))).rejects.toBeInstanceOf(AccountChangedError);
        // The pin is untouched: the second share's keys were never taken as hers.
        expect((await w.stored()).contacts[MAYA]!.signingPublicKey).toBe(w.maya.signingPublicKey);
        // What she writes reads as hers, first-seen.
        expect((await trustedSigners(ME))[MAYA]).toMatchObject({
            current: w.maya.signingPublicKey,
            seen: true,
        });
    });
});

describe('checking it’s Maya', () => {
    test('They match writes a verified pin over the keys the words were worked out from', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const looked = await lookupContact(query, ME, MAYA_EMAIL);
        expect(looked.verified).toBe(false);
        await pinContact(query, ME, looked);
        const pin = (await w.stored()).contacts[MAYA]!;
        expect(await pinTrust(pin)).toBe('verified');
        expect(pin.fingerprint).toBe(await keyCommitment(pin));
        expect((await lookupContact(query, ME, MAYA_EMAIL)).verified).toBe(true);
    });
});

describe('the guard (2.8)', () => {
    test('a newer settings copy that drops or swaps a pin is a change, never first use', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const held = await w.stored();
        // The server serves a copy without Maya at a higher sequence (an older copy saved over).
        await w.replace({ ...held, contacts: {} });
        const planted = await startOver(w);
        // Opening a share "from Maya" under the server's keys would otherwise pin them first-seen.
        await expect(trustGranter(granter(planted))).rejects.toBeInstanceOf(AccountChangedError);
        expect((await w.stored()).contacts[MAYA]).toBeUndefined();
        // A copy whose pin is someone else's keys, even a verified one, is not used either.
        const verifiedPlant = {
            ...held.contacts[MAYA]!,
            ...(await pinOfServed(
                {
                    ...planted,
                    mlDsaPublicKey: planted.mlDsaPublicKey!,
                    kemPublicKey: planted.kemPublicKey!,
                },
                'verified',
            )),
        };
        expect(await pinTrust(verifiedPlant)).toBe('verified');
        await w.replace({ ...held, contacts: { [MAYA]: verifiedPlant } });
        await expect(trustGrantee(ME, MAYA, planted)).rejects.toBeInstanceOf(AccountChangedError);
        // Over the keys the guard holds, adding her again is silent.
        w.server.served.set(MAYA_EMAIL, w.maya);
        await w.replace({ ...held, contacts: {} });
        expect((await addContact(query, ME, MAYA_EMAIL)).outcome).toBe('added');
    });

    test('a pin that came with the settings is kept in the guard before it opens or judges anything', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        // A new device of this account: the settings hold Maya, its guard holds nothing.
        await deleteContactGuard(w.guardName);
        expect(await w.real.entry(ME, MAYA)).toBeNull();
        // Listing what she shared opens it, and the guard keeps the keys it opened under.
        expect((await trustGranter(granter(w.maya))).signingPublicKey).toBe(
            w.maya.signingPublicKey,
        );
        expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(w.maya.signingPublicKey);

        // Another device continues to new keys; here that is the notice, never taken silently.
        const after = await startOver(w);
        await w.replace({
            ...(await w.stored()),
            contacts: {
                [MAYA]: {
                    ...(await w.stored()).contacts[MAYA]!,
                    ...(await pinOfServed(
                        {
                            ...after,
                            mlDsaPublicKey: after.mlDsaPublicKey!,
                            kemPublicKey: after.kemPublicKey!,
                        },
                        'seen',
                    )),
                },
            },
        });
        await expect(trustGranter(granter(after))).rejects.toBeInstanceOf(AccountChangedError);

        // Verdicts the same way: on a new device, what Maya wrote is judged only once the guard
        // keeps her, and a move of her pin elsewhere afterwards judges nothing as hers.
        const again = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await deleteContactGuard(again.guardName);
        expect((await trustedSigners(ME))[MAYA]).toMatchObject({
            current: again.maya.signingPublicKey,
        });
        expect((await again.real.entry(ME, MAYA))!.signingPublicKey).toBe(
            again.maya.signingPublicKey,
        );
        const moved = await startOver(again);
        await again.replace({
            ...(await again.stored()),
            contacts: {
                [MAYA]: {
                    ...(await again.stored()).contacts[MAYA]!,
                    ...(await pinOfServed(
                        {
                            ...moved,
                            mlDsaPublicKey: moved.mlDsaPublicKey!,
                            kemPublicKey: moved.kemPublicKey!,
                        },
                        'seen',
                    )),
                },
            },
        });
        expect((await trustedSigners(ME))[MAYA]).toMatchObject({
            current: again.maya.signingPublicKey,
        });

        // A guard write that fails judges nothing and opens nothing on that pin.
        const full = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await deleteContactGuard(full.guardName);
        full.fail.commit = new DOMException('full', 'QuotaExceededError');
        await expect(trustedSigners(ME)).rejects.toThrow(GUARD_UNSAVED);
        await expect(trustGranter(granter(full.maya))).rejects.toThrow(GUARD_UNSAVED);
    });

    test('a verdict that waited for the lock settles another tab’s pending act against the settings as they are now', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        // A new device: the settings hold Maya at K0, the guard holds nothing.
        await deleteContactGuard(w.guardName);
        let release!: () => void;
        const held = withGuardLock(ME, () => new Promise<void>((done) => (release = done)));
        // A verdict waits for the lock, and reads the settings (K0 now) only once it holds it.
        const reads = auth.settings.mock.calls.length;
        const judged = trustedSigners(ME);
        await new Promise((done) => setTimeout(done, 50));
        expect(auth.settings.mock.calls.length).toBe(reads);
        // Meanwhile another tab continues to K1: its pending record and the settings land, and it
        // is interrupted before it writes the guard.
        const after = await startOver(w);
        const moved = {
            ...(await w.stored()).contacts[MAYA]!,
            ...(await pinOfServed(
                {
                    ...after,
                    mlDsaPublicKey: after.mlDsaPublicKey!,
                    kemPublicKey: after.kemPublicKey!,
                },
                'seen',
            )),
        };
        await w.real.putPending(ME, MAYA, {
            target: (await keyCommitment(moved))!,
            revision: 0,
            at: new Date().toISOString(),
        });
        await w.replace({ ...(await w.stored()), contacts: { [MAYA]: moved } });
        release();
        await held;
        // The queued verdict finishes that act (K1), never keeps K0 over it.
        expect((await judged)[MAYA]).toMatchObject({ current: after.signingPublicKey });
        expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(after.signingPublicKey);
        expect(await w.real.pending(ME, MAYA)).toBeNull();
        // So sharing with her goes on with no notice.
        expect(await trustGrantee(ME, MAYA, after)).toMatchObject({
            encryptionPublicKey: after.encryptionPublicKey,
        });
    });

    test('a contact removed on another device while a verdict waits for the lock is judged as removed', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await pinContact(query, ME, await lookupContact(query, ME, MAYA_EMAIL));
        // A new device: the settings hold Maya verified at K0, the guard holds nothing.
        await deleteContactGuard(w.guardName);
        let release!: () => void;
        const held = withGuardLock(ME, () => new Promise<void>((done) => (release = done)));
        const reads = auth.settings.mock.calls.length;
        const judged = trustedSigners(ME);
        const standings = contacts.contactStandings(ME);
        // Neither reads the settings before it holds the lock.
        await new Promise((done) => setTimeout(done, 50));
        expect(auth.settings.mock.calls.length).toBe(reads);
        // Another device removes her meanwhile.
        await w.replace({
            ...(await w.stored()),
            contacts: {},
            removedContacts: { [MAYA]: new Date().toISOString() },
        });
        release();
        await held;
        // Neither reader judges from the K0 it may have read first: she vouches for nothing,
        // and Contacts says nothing of her, let alone Verified.
        expect((await judged)[MAYA]).toBeUndefined();
        expect((await standings).get(MAYA)).toBeUndefined();
        expect(await w.real.entry(ME, MAYA)).toBeNull();
    });

    test('a verdict settles an act left pending over an entry the guard already holds', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const before = (await w.real.entry(ME, MAYA))!;
        expect(before.revision).toBe(1);
        // A Continue to K1, interrupted after the settings saved and before the guard moved.
        const after = await startOver(w);
        const moved = {
            ...(await w.stored()).contacts[MAYA]!,
            ...(await pinOfServed(
                {
                    ...after,
                    mlDsaPublicKey: after.mlDsaPublicKey!,
                    kemPublicKey: after.kemPublicKey!,
                },
                'seen',
            )),
        };
        await w.real.putPending(ME, MAYA, {
            target: (await keyCommitment(moved))!,
            revision: before.revision,
            at: new Date().toISOString(),
        });
        await w.replace({ ...(await w.stored()), contacts: { [MAYA]: moved } });
        // Who wrote what, and Contacts, finish it with no act of the person's: K1, no change.
        expect((await trustedSigners(ME))[MAYA]).toMatchObject({ current: after.signingPublicKey });
        expect((await contacts.contactStandings(ME)).get(MAYA)).toEqual({
            verified: false,
            changed: false,
        });
        expect(await w.real.entry(ME, MAYA)).toMatchObject({
            revision: 2,
            signingPublicKey: after.signingPublicKey,
        });
        expect(await w.real.pending(ME, MAYA)).toBeNull();

        // One whose target the settings never reached is dropped, and the entry stays.
        const third = await startOver(w);
        await w.real.putPending(ME, MAYA, {
            target: (await keyCommitment({
                ...moved,
                encryptionPublicKey: third.encryptionPublicKey,
            }))!,
            revision: 2,
            at: new Date().toISOString(),
        });
        await w.replace({ ...(await w.stored()) });
        await contacts.contactStandings(ME);
        expect(await w.real.pending(ME, MAYA)).toBeNull();
        expect(await w.real.entry(ME, MAYA)).toMatchObject({
            revision: 2,
            signingPublicKey: after.signingPublicKey,
        });
    });

    test('a lost settings answer shares nothing on the act, and the next act finishes it silently', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const after = await startOver(w);
        w.server.loseNextAnswer = true;
        await expect(continueWith(query, ME, change)).rejects.toThrow('Failed to fetch');
        // The settings reached the new keys; the guard did not.
        expect((await w.stored()).contacts[MAYA]!.signingPublicKey).toBe(after.signingPublicKey);
        expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(w.maya.signingPublicKey);
        // The pending record names exactly that pin over the guard's revision: finished, no notice.
        expect(await trustGrantee(ME, MAYA, after)).toMatchObject({
            encryptionPublicKey: after.encryptionPublicKey,
        });
        expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(after.signingPublicKey);
        expect(await w.real.pending(ME, MAYA)).toBeNull();
    });

    test('a save that times out keeps its pending act until the settings move past its base, so a late commit still finishes', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const after = await startOver(w);
        // Tab A continues; its save times out on the client before the server has run it.
        w.server.holdNextSave = true;
        await expect(continueWith(query, ME, change)).rejects.toThrow('timed out');
        expect(await w.real.pending(ME, MAYA)).not.toBeNull();
        // Tab B takes the lock and reads the settings, still at the sequence A's save was sent over.
        expect((await trustedSigners(ME))[MAYA]).toMatchObject({
            current: w.maya.signingPublicKey,
        });
        await contacts.contactStandings(ME);
        // A's save could still land, so its pending act is kept.
        expect(await w.real.pending(ME, MAYA)).not.toBeNull();
        // It does: the server's transaction commits late.
        expect(w.server.land!()).toBe(true);
        // The next reader finishes the Continue: no second notice, and sharing goes on.
        expect((await contacts.contactStandings(ME)).get(MAYA)).toEqual({
            verified: false,
            changed: false,
        });
        expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(after.signingPublicKey);
        expect(await w.real.pending(ME, MAYA)).toBeNull();
        expect(await trustGrantee(ME, MAYA, after)).toMatchObject({
            encryptionPublicKey: after.encryptionPublicKey,
        });

        // One whose save can no longer land is dropped: another save took its base first.
        const third = await startOver(w);
        w.server.holdNextSave = true;
        await expect(continueWith(query, ME, change)).rejects.toThrow('timed out');
        await w.replace({ ...(await w.stored()) });
        await contacts.contactStandings(ME);
        expect(await w.real.pending(ME, MAYA)).toBeNull();
        expect(w.server.land!()).toBe(false);
        await expect(trustGrantee(ME, MAYA, third)).rejects.toBeInstanceOf(AccountChangedError);
    });

    test('on a device with no guard entry yet, remembering the pin keeps a timed-out act, so its late commit still finishes', async () => {
        // Through the verdict readers (guardedView), and through an open (stand).
        for (const first of ['verdict', 'open'] as const) {
            const w = await world();
            await addContact(query, ME, MAYA_EMAIL);
            // A new device: the settings hold Maya at K0, the guard holds nothing.
            await deleteContactGuard(w.guardName);
            const after = await startOver(w);
            w.server.holdNextSave = true;
            await expect(continueWith(query, ME, change)).rejects.toThrow('timed out');
            // The settings are still at the act's base: K0 is remembered, and the act is kept.
            if (first === 'verdict') await contacts.contactStandings(ME);
            else
                expect((await trustGranter(granter(w.maya))).signingPublicKey).toBe(
                    w.maya.signingPublicKey,
                );
            expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(w.maya.signingPublicKey);
            expect(await w.real.pending(ME, MAYA)).not.toBeNull();
            // The late commit lands, and the next reader finishes the Continue.
            expect(w.server.land!()).toBe(true);
            expect((await contacts.contactStandings(ME)).get(MAYA)).toEqual({
                verified: false,
                changed: false,
            });
            expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(after.signingPublicKey);
            expect(await w.real.pending(ME, MAYA)).toBeNull();
        }
    });

    test('a failed guard write or a crash before it shares nothing; a restart finishes only with the pending record', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const after = await startOver(w);
        w.fail.commit = new DOMException('full', 'QuotaExceededError');
        await expect(continueWith(query, ME, change)).rejects.toThrow(GUARD_UNSAVED);
        // Nothing is shared on its strength while the guard cannot be written.
        await expect(trustGrantee(ME, MAYA, after)).rejects.toThrow(GUARD_UNSAVED);
        // A restart (the write works again) with the pending record: silent.
        w.fail.commit = null;
        expect(await trustGrantee(ME, MAYA, after)).toMatchObject({
            encryptionPublicKey: after.encryptionPublicKey,
        });

        // The same crash with no pending record (it was lost with the tab): the notice.
        const third = await startOver(w);
        w.fail.commit = new Error('the tab closed');
        await expect(continueWith(query, ME, change)).rejects.toThrow(GUARD_UNSAVED);
        w.fail.commit = null;
        await w.real.dropPending(ME, MAYA);
        await expect(trustGrantee(ME, MAYA, third)).rejects.toBeInstanceOf(AccountChangedError);

        // A pending record for keys the settings never reached is dropped, never taken.
        const fourth = await startOver(w);
        const guard = (await w.real.entry(ME, MAYA))!;
        await w.real.putPending(ME, MAYA, {
            target: (await keyCommitment({
                ...guard,
                encryptionPublicKey: fourth.encryptionPublicKey,
            }))!,
            revision: guard.revision,
            at: new Date().toISOString(),
        });
        await expect(trustGrantee(ME, MAYA, third)).rejects.toBeInstanceOf(AccountChangedError);
        expect(await w.real.pending(ME, MAYA)).toBeNull();
    });

    test('an unreadable guard is a pause, never first use', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        w.fail.read = true;
        await expect(trustGrantee(ME, MAYA, w.maya)).rejects.toThrow(GUARD_UNREADABLE);
        await expect(trustedSigners(ME)).rejects.toThrow(GUARD_UNREADABLE);
        // Someone new sharing something: nothing is pinned while the guard can't be read.
        const saves = w.server.saves;
        const sam = await person('a1a1a1a1-0000-4000-8000-000000000003', 'sam@example.com', 'Sam');
        await expect(trustGranter(granter(sam), { explicit: true })).rejects.toThrow(
            GUARD_UNREADABLE,
        );
        expect(w.server.saves).toBe(saves);
        w.fail.read = false;
        expect(await trustGrantee(ME, MAYA, w.maya)).toMatchObject({
            encryptionPublicKey: w.maya.encryptionPublicKey,
        });
    });

    test('two tabs acting on one person never leave an older revision over a newer one', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const name = `hushos-contact-guard-tabs-${Math.random()}`;
        const [one, two] = [
            createIndexedDbContactGuard(sealerOf(w.device), name),
            createIndexedDbContactGuard(sealerOf(w.device), name),
        ];
        const first = (await w.real.entry(ME, MAYA))!;
        await one.commit(ME, MAYA, first, 0);
        const read = (await two.entry(ME, MAYA))!;
        // Tab one moves on to revision 2; tab two's write, made from revision 1, is refused.
        await one.commit(ME, MAYA, { ...first, revision: 2, verified: true }, 1);
        await expect(
            two.commit(ME, MAYA, { ...read, revision: 2, signingPublicKey: 'older' }, 1),
        ).rejects.toThrow(GUARD_RACED);
        expect(await two.entry(ME, MAYA)).toMatchObject({ revision: 2, verified: true });
        // Within one tab, acts on one person run one at a time and each lands over the last.
        await startOver(w);
        await Promise.all([
            continueWith(query, ME, change),
            continueWith(query, ME, change),
            lookupContact(query, ME, MAYA_EMAIL),
        ]);
        const guard = (await w.real.entry(ME, MAYA))!;
        expect(guard.revision).toBe(3);
        expect(await keyCommitment(guard)).toBe(
            await keyCommitment((await w.stored()).contacts[MAYA]!),
        );
    });
});

describe('another device saving between the read and the save', () => {
    test('a verified pin of the same keys another device saved is kept, verified', async () => {
        const w = await world();
        const verified = {
            userId: MAYA,
            email: MAYA_EMAIL,
            name: 'Maya Lindqvist',
            pinnedAt: new Date().toISOString(),
            ...(await pinOfServed(
                {
                    ...w.maya,
                    mlDsaPublicKey: w.maya.mlDsaPublicKey!,
                    kemPublicKey: w.maya.kemPublicKey!,
                },
                'verified',
            )),
        };
        // Another device checks Maya's words and saves while this one adds her.
        w.server.beforeNextSave = async () =>
            w.replace({ ...(await w.stored()), contacts: { [MAYA]: verified } });
        expect((await addContact(query, ME, MAYA_EMAIL)).outcome).toBe('added');
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('verified');
        expect((await w.real.entry(ME, MAYA))!.verified).toBe(true);
    });

    test('a pin of other keys another device saved stops the add: it is the changed-account notice', async () => {
        const w = await world();
        const other = await person(MAYA, MAYA_EMAIL, 'Maya Lindqvist');
        const theirs = {
            userId: MAYA,
            email: MAYA_EMAIL,
            name: 'Maya Lindqvist',
            pinnedAt: new Date().toISOString(),
            ...(await pinOfServed(
                {
                    ...other,
                    mlDsaPublicKey: other.mlDsaPublicKey!,
                    kemPublicKey: other.kemPublicKey!,
                },
                'seen',
            )),
        };
        w.server.beforeNextSave = async () =>
            w.replace({ ...(await w.stored()), contacts: { [MAYA]: theirs } });
        expect((await addContact(query, ME, MAYA_EMAIL)).outcome).toBe('changed');
        // What the other device saved stays, and nothing is shared to the keys served here.
        expect((await w.stored()).contacts[MAYA]!.signingPublicKey).toBe(other.signingPublicKey);
        await expect(trustGrantee(ME, MAYA, w.maya)).rejects.toBeInstanceOf(AccountChangedError);

        // Opening something from her meets the same: the notice, never a pin over theirs.
        const again = await world();
        again.server.beforeNextSave = async () =>
            again.replace({ ...(await again.stored()), contacts: { [MAYA]: theirs } });
        await expect(trustGranter(granter(again.maya), { explicit: true })).rejects.toBeInstanceOf(
            AccountChangedError,
        );
        expect((await again.stored()).contacts[MAYA]!.signingPublicKey).toBe(
            other.signingPublicKey,
        );
    });
});

describe('a check another device saves while this one rewrites the pin', () => {
    /* Maya's pin over the keys served now, verified, as another device's They match writes it. */
    const verifiedOf = async (served: ContactIdentity, base: object = {}) => ({
        userId: MAYA,
        email: MAYA_EMAIL,
        name: 'Maya Lindqvist',
        pinnedAt: new Date().toISOString(),
        ...base,
        ...(await pinOfServed(
            {
                ...served,
                mlDsaPublicKey: served.mlDsaPublicKey!,
                kemPublicKey: served.kemPublicKey!,
            },
            'verified',
        )),
    });

    test('is kept when a pin from before post-quantum keys becomes first-seen', async () => {
        const w = await world();
        // A pin from before post-quantum identities: the classical keys only.
        const legacy = {
            userId: MAYA,
            email: MAYA_EMAIL,
            name: 'Maya Lindqvist',
            pinnedAt: '2026-01-01T00:00:00.000Z',
            encryptionPublicKey: w.maya.encryptionPublicKey,
            signingPublicKey: w.maya.signingPublicKey,
            fingerprint: 'words-from-before',
        };
        await w.replace({ version: 2, contacts: { [MAYA]: legacy } } as never);
        const checked = await verifiedOf(w.maya);
        w.server.beforeNextSave = async () =>
            w.replace({ ...(await w.stored()), contacts: { [MAYA]: checked } });
        expect(await trustGrantee(ME, MAYA, w.maya)).toMatchObject({
            encryptionPublicKey: w.maya.encryptionPublicKey,
        });
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('verified');
        expect((await w.real.entry(ME, MAYA))!.verified).toBe(true);
    });

    test('carries over to the keys a followed succession leads to', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const next = { ...(await startOver(w)), keyVersion: 2 };
        auth.contactSuccession.mockResolvedValue({
            links: [
                {
                    oldEncryptionPublicKey: w.maya.encryptionPublicKey,
                    oldSigningPublicKey: w.maya.signingPublicKey,
                    oldMlDsaPublicKey: w.maya.mlDsaPublicKey!,
                },
            ],
        });
        auth.rpc.mockImplementation(async (operation, input) =>
            operation === 'identityVerifyChain'
                ? { valid: true, replaced: true }
                : w.device.call(operation, input),
        );
        // Another device checks Maya's old keys while this one follows her to the new ones.
        const checked = await verifiedOf(w.maya, { firstSeen: 'added' });
        w.server.beforeNextSave = async () =>
            w.replace({ ...(await w.stored()), contacts: { [MAYA]: checked } });
        expect((await trustGranter(granter(next), { explicit: true })).signingPublicKey).toBe(
            next.signingPublicKey,
        );
        const pin = (await w.stored()).contacts[MAYA]!;
        expect(pin.signingPublicKey).toBe(next.signingPublicKey);
        expect(await pinTrust(pin)).toBe('verified');
        expect(pin.previousSigningKeys).toEqual([w.maya.signingPublicKey]);
    });
});

describe('listing what was shared, and opening it', () => {
    test('a share from someone never met opens as it is listed, and pins them first-seen', async () => {
        const w = await world();
        expect((await trustGranter(granter(w.maya))).signingPublicKey).toBe(
            w.maya.signingPublicKey,
        );
        const pin = (await w.stored()).contacts[MAYA]!;
        expect(pin.firstSeen).toBe('shared-with-me');
        expect(await pinTrust(pin)).toBe('seen');
        // Remembered here too, so settings that later drop or swap her are a change.
        expect(await keyCommitment((await w.real.entry(ME, MAYA))!)).toBe(await keyCommitment(pin));
        // A second share under other keys pauses: the first keys stand.
        const other = await startOver(w);
        await expect(trustGranter(granter(other))).rejects.toBeInstanceOf(AccountChangedError);
        expect((await w.stored()).contacts[MAYA]!.signingPublicKey).toBe(w.maya.signingPublicKey);
    });

    test('a removal saved while the trust set is worked out leaves them out of it', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        expect((await trustedSigners(ME))[MAYA]).toBeDefined();
        // The trust set's read opens the settings that still hold her; the removal lands meanwhile.
        let release!: () => void;
        const paused = new Promise<void>((done) => (release = done));
        let reached = false;
        auth.rpc.mockImplementation(async (operation, input) => {
            const result = await w.device.call(operation, input);
            if (operation === 'settingsOpen' && !reached) {
                reached = true;
                await paused;
            }
            return result;
        });
        const judged = trustedSigners(ME);
        await vi.waitFor(() => expect(reached).toBe(true));
        auth.rpc.mockImplementation((operation, input) => w.device.call(operation, input));
        await removeContact(query, ME, MAYA);
        release();
        expect((await judged)[MAYA]).toBeUndefined();
    });

    test('a removal saved as their signing keys are handed out leaves them out, for everyone who asked', async () => {
        await world();
        await addContact(query, ME, MAYA_EMAIL);
        let release!: () => void;
        const paused = new Promise<void>((done) => (release = done));
        let reached = false;
        deriving.hold = async () => {
            if (reached) return;
            reached = true;
            await paused;
        };
        try {
            const judged = [trustedSigners(ME), trustedSigners(ME)];
            await vi.waitFor(() => expect(reached).toBe(true));
            await removeContact(query, ME, MAYA);
            release();
            for (const signers of await Promise.all(judged)) expect(signers[MAYA]).toBeUndefined();
        } finally {
            deriving.hold = async () => {};
        }
    });

    test('a removed contact is never added back by listing, on any device, until the person opens it', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await pinContact(query, ME, await lookupContact(query, ME, MAYA_EMAIL));
        await removeContact(query, ME, MAYA);
        expect((await w.stored()).removedContacts).toEqual({ [MAYA]: expect.any(String) });
        const saves = w.server.saves;
        // Listing waits, here (the guard holds her) and on a device that never met her.
        await expect(trustGranter(granter(w.maya))).rejects.toThrow(
            'You removed Maya. Open this to add them again.',
        );
        const fresh = createIndexedDbContactGuard(sealerOf(w.device), `fresh-${Math.random()}`);
        setContactGuard({ store: fresh, persist: async () => true });
        await expect(trustGranter(granter(w.maya))).rejects.toBeInstanceOf(GranterWaitingError);
        expect(w.server.saves).toBe(saves);
        expect((await w.stored()).contacts[MAYA]).toBeUndefined();
        expect(await fresh.entry(ME, MAYA)).toBeNull();

        // Opening it is the person's act: she is a contact again and the removal is forgotten.
        setContactGuard({ store: w.store, persist: w.persist });
        expect((await trustGranter(granter(w.maya), { explicit: true })).signingPublicKey).toBe(
            w.maya.signingPublicKey,
        );
        expect((await w.stored()).contacts[MAYA]).toBeDefined();
        expect((await w.stored()).removedContacts).toBeUndefined();
        // The guard kept that this device saw these keys verified.
        expect((await w.real.entry(ME, MAYA))!.verified).toBe(true);

        // Adding her back from Contacts forgets a removal too.
        await removeContact(query, ME, MAYA);
        expect((await addContact(query, ME, MAYA_EMAIL)).outcome).toBe('added');
        expect((await w.stored()).removedContacts).toBeUndefined();
        expect((await trustGranter(granter(w.maya))).signingPublicKey).toBe(
            w.maya.signingPublicKey,
        );
    });

    test('a removal saved on another device while listing adds them stops the add', async () => {
        const w = await world();
        // Another device adds Maya and the person removes her, between this device's read and its
        // save: the save is tried again over a document that records the removal.
        w.server.beforeNextSave = async () =>
            w.replace({
                ...(await w.stored()),
                removedContacts: { [MAYA]: new Date().toISOString() },
            });
        await expect(trustGranter(granter(w.maya))).rejects.toThrow(
            'You removed Maya. Open this to add them again.',
        );
        expect((await w.stored()).contacts[MAYA]).toBeUndefined();
        expect((await w.stored()).removedContacts).toEqual({ [MAYA]: expect.any(String) });
        // The person's own Open is what adds her back.
        expect((await trustGranter(granter(w.maya), { explicit: true })).signingPublicKey).toBe(
            w.maya.signingPublicKey,
        );
        expect((await w.stored()).removedContacts).toBeUndefined();
    });

    test('a pin gone from the settings with no removal recorded waits too where the guard holds them', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        // An older app removed her (it records no removal), or a copy of the settings dropped her.
        await w.replace({ ...(await w.stored()), contacts: {} });
        const saves = w.server.saves;
        await expect(trustGranter(granter(w.maya))).rejects.toThrow(
            'Open this to add Maya to your contacts.',
        );
        expect(w.server.saves).toBe(saves);
    });
});

describe('a listing with shares from several people', () => {
    const [JONAS, JONAS_EMAIL] = ['a1a1a1a1-0000-4000-8000-0000000000d4', 'jonas@example.com'];
    const signers = (answers: Awaited<ReturnType<typeof trustGranters>>) =>
        answers.map((answer) => ('keys' in answer ? answer.keys.signingPublicKey : null));
    const listed = (...people: ContactIdentity[]) =>
        people.map((served) => ({ granter: granter(served), explicit: false }));

    test('everybody already met is judged on one read of the settings', async () => {
        const w = await world();
        const jonas = await person(JONAS, JONAS_EMAIL, 'Jonas Weber');
        await trustGranters(listed(w.maya, jonas));
        auth.settings.mockClear();
        expect(signers(await trustGranters(listed(w.maya, jonas, w.maya)))).toEqual([
            w.maya.signingPublicKey,
            jonas.signingPublicKey,
            w.maya.signingPublicKey,
        ]);
        expect(auth.settings).toHaveBeenCalledTimes(1);
        // The next listing reads for itself: another device may have saved since.
        await trustGranters(listed(w.maya));
        expect(auth.settings).toHaveBeenCalledTimes(2);
    });

    test('one person’s changed keys are refused, and nobody else’s', async () => {
        const w = await world();
        const jonas = await person(JONAS, JONAS_EMAIL, 'Jonas Weber');
        await trustGranters(listed(w.maya, jonas));
        const answers = await trustGranters(listed(await startOver(w), jonas));
        expect(answers[0]).toEqual({ error: expect.any(AccountChangedError) });
        expect(signers(answers)).toEqual([null, jonas.signingPublicKey]);
    });

    test('a pin saved for one of them is what the next share of theirs is judged on', async () => {
        const w = await world();
        const other = await person(MAYA, MAYA_EMAIL, 'Maya Lindqvist');
        // Never met, and served with two sets of keys in one listing: only the first is trusted.
        const answers = await trustGranters(listed(w.maya, other));
        expect(signers(answers)).toEqual([w.maya.signingPublicKey, null]);
        expect(answers[1]).toEqual({ error: expect.any(AccountChangedError) });
        expect((await w.stored()).contacts[MAYA]!.signingPublicKey).toBe(w.maya.signingPublicKey);
    });

    test('a removal another device saved while one was pinned holds for the next', async () => {
        const w = await world();
        const jonas = await person(JONAS, JONAS_EMAIL, 'Jonas Weber');
        await trustGranters(listed(jonas));
        w.server.beforeNextSave = async () =>
            w.replace({
                ...(await w.stored()),
                contacts: {},
                removedContacts: { [JONAS]: new Date().toISOString() },
            });
        const answers = await trustGranters(listed(w.maya, jonas));
        expect(answers[1]).toEqual({ error: expect.any(GranterWaitingError) });
        expect((await w.stored()).contacts[JONAS]).toBeUndefined();
    });

    test('a removal another tab saved meanwhile holds, though its message is not in yet', async () => {
        const w = await world();
        const jonas = await person(JONAS, JONAS_EMAIL, 'Jonas Weber');
        await trustGranters(listed(w.maya, jonas));
        // As Maya is looked at, after the one read: saved, and noted in this browser by that tab.
        let saved = false;
        const entry: ContactGuardStore['entry'] = async (...args) => {
            if (!saved) {
                saved = true;
                const settings = await w.stored();
                await w.replace({
                    ...settings,
                    contacts: { [MAYA]: settings.contacts[MAYA]! },
                    removedContacts: { [JONAS]: new Date().toISOString() },
                });
                await rememberSettingsSeen(ME, w.server.version);
            }
            return w.store.entry(...args);
        };
        setContactGuard({ store: { ...w.store, entry }, persist: w.persist });
        const answers = await trustGranters(listed(w.maya, jonas));
        expect(signers(answers)).toEqual([w.maya.signingPublicKey, null]);
        expect(answers[1]).toEqual({ error: expect.any(GranterWaitingError) });
    });

    test('whoever waits for the lock goes before the next new person is saved', async () => {
        const w = await world();
        const jonas = await person(JONAS, JONAS_EMAIL, 'Jonas Weber');
        const listing = trustGranters(listed(w.maya, jonas));
        const waiting = withGuardLock(ME, async () => Object.keys((await w.stored()).contacts));
        expect(signers(await listing)).toEqual([w.maya.signingPublicKey, jonas.signingPublicKey]);
        expect(await waiting).toEqual([MAYA]);
        expect(Object.keys((await w.stored()).contacts).sort()).toEqual([MAYA, JONAS].sort());
    });

    test('keys another device pinned after that one read are met, not saved over', async () => {
        const w = await world();
        await trustGranters(listed(w.maya));
        const theirs = await person(JONAS, JONAS_EMAIL, 'Jonas Weber');
        const pin = {
            userId: JONAS,
            email: JONAS_EMAIL,
            name: 'Jonas Weber',
            ...(await pinOfServed(
                {
                    ...theirs,
                    mlDsaPublicKey: theirs.mlDsaPublicKey!,
                    kemPublicKey: theirs.kemPublicKey!,
                },
                'seen',
            )),
            pinnedAt: new Date().toISOString(),
            firstSeen: 'shared-with-me' as const,
        };
        const served = auth.settings.getMockImplementation()!;
        auth.settings.mockImplementationOnce(async () => {
            const before = await served();
            const settings = await w.stored();
            await w.replace({ ...settings, contacts: { ...settings.contacts, [JONAS]: pin } });
            return before;
        });
        // Maya needs no save, so nothing here has said the settings moved when Jonas’s turn comes.
        const answers = await trustGranters(
            listed(w.maya, await person(JONAS, JONAS_EMAIL, 'Jonas Weber')),
        );
        expect(answers[1]).toEqual({ error: expect.any(AccountChangedError) });
        expect((await w.stored()).contacts[JONAS]!.signingPublicKey).toBe(theirs.signingPublicKey);
    });
});

describe('a signed succession', () => {
    test('is followed only when the person opens something, never while listing', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        // Maya replaces her keys with a chain signed by the ones pinned here.
        const next = { ...(await startOver(w)), keyVersion: 2 };
        const link = {
            oldEncryptionPublicKey: w.maya.encryptionPublicKey,
            oldSigningPublicKey: w.maya.signingPublicKey,
            oldMlDsaPublicKey: w.maya.mlDsaPublicKey!,
        };
        auth.contactSuccession.mockResolvedValue({ links: [link] });
        auth.rpc.mockImplementation(async (operation, input) =>
            operation === 'identityVerifyChain'
                ? { valid: true, replaced: true }
                : w.device.call(operation, input),
        );
        const saves = w.server.saves;
        await expect(trustGranter(granter(next))).rejects.toBeInstanceOf(GranterWaitingError);
        expect(w.server.saves).toBe(saves);
        expect((await w.stored()).contacts[MAYA]!.signingPublicKey).toBe(w.maya.signingPublicKey);
        // Opening it is the person's act: the pin follows, and it opens under the new keys.
        expect((await trustGranter(granter(next), { explicit: true })).signingPublicKey).toBe(
            next.signingPublicKey,
        );
        expect((await w.stored()).contacts[MAYA]!.signingPublicKey).toBe(next.signingPublicKey);
        // What was shared with her waits to be sealed to the new keys, and a check made now
        // still says so, so They match runs that reseal (check-contact.tsx).
        expect(await resealPending(ME)).toEqual([MAYA]);
        w.server.served.set(MAYA_EMAIL, next);
        // Her keys statement is over key version 1 in this fixture; the chain is what is tested.
        auth.rpc.mockImplementation(async (operation, input) =>
            operation === 'identityVerifyChain' || operation === 'identityVerifyKeys'
                ? { valid: true, replaced: true }
                : w.device.call(operation, input),
        );
        const looked = await lookupContact(query, ME, MAYA_EMAIL);
        expect(looked).toMatchObject({ changed: false });
        expect((await pinContact(query, ME, looked)).resealShares).toBe(true);
    });
});

describe('another tab of this browser', () => {
    test('a Continue made in another tab rebuilds who wrote what here, the catalogue included', async () => {
        const w = await world();
        const client = new QueryClient();
        bindContactsToQueries(client);
        try {
            await addContact(query, ME, MAYA_EMAIL);
            expect((await trustedSigners(ME))[MAYA]).toMatchObject({
                current: w.maya.signingPublicKey,
            });
            // The other tab: Maya started over, it continued, saving the settings and the guard.
            const after = await startOver(w);
            const moved = {
                ...(await w.stored()).contacts[MAYA]!,
                ...(await pinOfServed(
                    {
                        ...after,
                        mlDsaPublicKey: after.mlDsaPublicKey!,
                        kemPublicKey: after.kemPublicKey!,
                    },
                    'seen',
                )),
            };
            await w.replace({ ...(await w.stored()), contacts: { [MAYA]: moved } });
            const held = (await w.real.entry(ME, MAYA))!;
            const other = createIndexedDbContactGuard(sealerOf(w.device), w.guardName);
            await other.commit(
                ME,
                MAYA,
                {
                    ...held,
                    revision: held.revision + 1,
                    encryptionPublicKey: moved.encryptionPublicKey,
                    signingPublicKey: moved.signingPublicKey,
                    mlDsaPublicKeyHash: moved.mlDsaPublicKeyHash!,
                    kemPublicKeyHash: moved.kemPublicKeyHash!,
                },
                held.revision,
            );
            // The catalogue behind Home, search and tags is judged again too, not only listings.
            const rechecked = vi.fn();
            const stop = contacts.onGuardMovedElsewhere(rechecked);
            const channel = new BroadcastChannel('hushos-contact-guard');
            channel.postMessage({ userId: ME, contactId: MAYA });
            channel.close();
            await vi.waitFor(async () =>
                expect((await trustedSigners(ME))[MAYA]).toMatchObject({
                    current: after.signingPublicKey,
                }),
            );
            await vi.waitFor(() => expect(rechecked).toHaveBeenCalledTimes(1));
            stop();
        } finally {
            bindContactsToQueries(undefined as never);
        }
    });
});

describe('the guard at rest', () => {
    /* The guard's database as it sits on disk, read with no key. */
    const disk = async (name: string) => {
        const db = await openDB(name);
        try {
            return await Promise.all(
                [...db.objectStoreNames].map(async (store) => ({
                    store,
                    rows: await db.getAll(store),
                })),
            );
        } finally {
            db.close();
        }
    };

    test('is sealed: a locked worker reads nothing, and that is never "nothing recorded"', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const written = JSON.stringify(await disk(w.guardName));
        expect(written).not.toContain(w.maya.signingPublicKey);
        expect(written).not.toContain(MAYA);
        w.device.locked();
        await expect(w.real.entry(ME, MAYA)).rejects.toThrow();
        await expect(w.real.entries(ME)).rejects.toThrow();
        await expect(w.real.pending(ME, MAYA)).rejects.toThrow();
        await w.device.unlock();
        expect((await w.real.entry(ME, MAYA))!.signingPublicKey).toBe(w.maya.signingPublicKey);
    });

    test('rows sealed under another settings key are never read as none: everyone pauses', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const held = (await w.real.entry(ME, MAYA))!;
        // The server serves a settings key of its own (a fork, or settings withheld from this
        // device), and a later document under it in which Maya's pin is other keys.
        const { settingsKey } = await w.device.call('settingsKeyCreate', { userId: ME });
        expect(settingsKey).toBeDefined();
        const planted = await startOver(w);
        await w.replace({
            version: 2,
            contacts: {
                [MAYA]: {
                    userId: MAYA,
                    email: MAYA_EMAIL,
                    name: 'Maya Lindqvist',
                    pinnedAt: new Date().toISOString(),
                    ...(await pinOfServed(
                        {
                            ...planted,
                            mlDsaPublicKey: planted.mlDsaPublicKey!,
                            kemPublicKey: planted.kemPublicKey!,
                        },
                        'seen',
                    )),
                },
            },
        } as never);
        // Looked up under the new key, her row would just be missing: that must not read as none.
        await expect(w.real.entry(ME, MAYA)).rejects.toThrow();
        await expect(w.real.pending(ME, MAYA)).rejects.toThrow();
        // The rollback marks are sealed under the same settings key, so in the app they refuse
        // the new key first; the guard's own refusal is what the reads above prove.
        await expect(trustGrantee(ME, MAYA, planted)).rejects.toThrow(MARKS_UNREADABLE);
        await expect(trustGranter(granter(planted))).rejects.toThrow(MARKS_UNREADABLE);
        // Someone the guard never held pauses too: nothing is first use over a guard it can't read.
        const sam = await person('a1a1a1a1-0000-4000-8000-000000000003', 'sam@example.com', 'Sam');
        await expect(trustGranter(granter(sam))).rejects.toThrow(MARKS_UNREADABLE);
        // And nothing is written beside the old rows under the new key.
        await expect(w.real.commit(ME, MAYA, { ...held, revision: 1 }, 0)).rejects.toThrow();
        await expect(
            w.real.putPending(ME, MAYA, { target: 'x', revision: 1, at: new Date().toISOString() }),
        ).rejects.toThrow();
    });

    test('a guard kept in the clear is sealed on the first unlock and its plaintext deleted', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const entry = (await w.real.entry(ME, MAYA))!;
        // What a version 1 guard left: the same entry, in the clear.
        const name = `hushos-contact-guard-old-${Math.random()}`;
        const old = await openDB(name, 1, {
            upgrade(db) {
                db.createObjectStore('entries', { keyPath: 'key' });
                db.createObjectStore('pending', { keyPath: 'key' });
            },
        });
        await old.put('entries', {
            key: `${ME}:${MAYA}`,
            userId: ME,
            contactId: MAYA,
            value: entry,
        });
        old.close();
        const store = createIndexedDbContactGuard(sealerOf(w.device), name);
        // Locked: nothing is read, nothing is moved, and the plaintext stays until it can be.
        w.device.locked();
        await expect(store.entry(ME, MAYA)).rejects.toThrow();
        await w.device.unlock();
        expect(await store.entry(ME, MAYA)).toEqual(entry);
        const after = await disk(name);
        expect(after.find((each) => each.store === 'entries')!.rows).toEqual([]);
        expect(JSON.stringify(after)).not.toContain(entry.signingPublicKey);
    });

    test('sign-out deletes it; signing back in trusts the settings, as a new device does', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await deleteContactGuard(w.guardName);
        expect((await disk(w.guardName)).every((each) => each.rows.length === 0)).toBe(true);
        expect(await w.real.entry(ME, MAYA)).toBeNull();
        // The pin the settings hold is taken as first use again, and shared with.
        expect(await trustGrantee(ME, MAYA, w.maya)).toMatchObject({
            encryptionPublicKey: w.maya.encryptionPublicKey,
        });
    });
});

/*
 * One settings read serves the readers that only look for a short while (lib/trust/contacts.ts). What
 * judges or moves trust never takes that copy: a save builds on the settings as stored, an act
 * under the lock reads them once it holds it, and a guard write or a save drops the copy. Each
 * test holds a copy first, as opening the app does, then lets another device move the settings
 * within the window.
 */
describe('a held settings copy never decides an act', () => {
    const MARK = 'b2b2b2b2-0000-4000-8000-0000000000b2';
    const marked = (
        settings: Awaited<ReturnType<typeof contacts.readSettingsForWrite>>['settings'],
    ) => ({
        ...settings,
        familyChecks: {
            ...settings.familyChecks,
            [MARK]: {
                rosterVersion: 1,
                with: MARK,
                code: [],
                checkedAt: '2026-11-18T00:00:00.000Z',
            },
        },
    });
    /* The copy a looking reader is handed, as the open leaves it. */
    const hold = () => contacts.contactPins(ME);
    const seesMark = () => contacts.familyCheckedOnAccount(ME, MARK);
    beforeEach(() => contacts.forgetSettingsRead());

    test('a save over a copy another device has moved past lands in one try, on the stored settings', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await hold();
        await w.replace(marked(await w.stored()));
        const puts = auth.saveSettings.mock.calls.length;
        await contacts.saveSettings(
            undefined,
            ME,
            (settings) => ({ ...settings, mine: true }) as never,
        );
        expect(auth.saveSettings.mock.calls.length).toBe(puts + 1);
        expect((await w.stored()).familyChecks?.[MARK]).toBeDefined();
    });

    test('a save whose answer is lost leaves no copy: what it may have saved is read next', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await hold();
        w.server.loseNextAnswer = true;
        await expect(contacts.saveSettings(undefined, ME, marked)).rejects.toThrow(
            'Failed to fetch',
        );
        expect(await seesMark()).toBe(true);
    });

    test('a guard write drops the copy: settings another device saved since are read next', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        // A new device: the guard keeps the settings pin first (a guard write), then another device saves.
        await deleteContactGuard(w.guardName);
        await trustedSigners(ME);
        expect(await w.real.entry(ME, MAYA)).not.toBeNull();
        await w.replace(marked(await w.stored()));
        expect(await seesMark()).toBe(true);
    });

    test('Continue reads the settings under the lock: a removal another device made is not refused as a move', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await startOver(w);
        await hold();
        await w.replace({
            ...(await w.stored()),
            contacts: {},
            removedContacts: { [MAYA]: new Date().toISOString() },
        });
        await expect(continueWith(query, ME, change)).resolves.toBeDefined();
    });

    test('They match reads the settings under the lock: a removal another device made is not refused as a move', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const lookup = await lookupContact(query, ME, MAYA_EMAIL);
        await hold();
        await w.replace({
            ...(await w.stored()),
            contacts: {},
            removedContacts: { [MAYA]: new Date().toISOString() },
        });
        await expect(pinContact(query, ME, lookup)).resolves.toBeDefined();
        expect(await pinTrust((await w.stored()).contacts[MAYA]!)).toBe('verified');
    });

    test('a family check reads the settings under the lock: a removal another device made is not refused as a move', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        const decidedOver = await w.real.entry(ME, MAYA);
        const verified = await pinOfServed(
            {
                ...w.maya,
                mlDsaPublicKey: w.maya.mlDsaPublicKey!,
                kemPublicKey: w.maya.kemPublicKey!,
            },
            'verified',
        );
        await hold();
        await w.replace({
            ...(await w.stored()),
            contacts: {},
            removedContacts: { [MAYA]: new Date().toISOString() },
        });
        await expect(
            contacts.saveFamilyCheck(undefined, ME, {
                groupId: MARK,
                member: { userId: MAYA, email: MAYA_EMAIL, name: 'Maya Lindqvist' },
                check: {
                    rosterVersion: 1,
                    with: MAYA,
                    code: [],
                    checkedAt: '2026-11-18T00:00:00.000Z',
                },
                keys: verified,
                decidedOver,
            }),
        ).resolves.toEqual({ verified: true });
    });

    test('a guard entry is settled against the settings under the lock: an act whose base another device moved past is dropped', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await startOver(w);
        w.server.holdNextSave = true;
        await expect(continueWith(query, ME, change)).rejects.toThrow('timed out');
        await hold();
        // Another device saves at the act's base: the timed-out save can never land now.
        await w.replace({ ...(await w.stored()) });
        await contacts.contactGuardEntry(ME, MAYA);
        expect(await w.real.pending(ME, MAYA)).toBeNull();
        expect(w.server.land!()).toBe(false);
    });

    test('Check again reads the pin now: an address another device updated is looked up, not the old one', async () => {
        const w = await world();
        await addContact(query, ME, MAYA_EMAIL);
        await hold();
        // Maya's address moved; another device updated her pin. The old address is someone else's now.
        const moved = 'maya.lindqvist@example.com';
        const pin = (await w.stored()).contacts[MAYA]!;
        await w.replace({ ...(await w.stored()), contacts: { [MAYA]: { ...pin, email: moved } } });
        w.server.served.set(moved, w.maya);
        w.server.served.set(
            MAYA_EMAIL,
            await person('a1a1a1a1-0000-4000-8000-0000000000c3', MAYA_EMAIL, 'Someone Else'),
        );
        expect(await contacts.followServedKeys(ME, { id: MAYA })).toBe('same');
    });
});
