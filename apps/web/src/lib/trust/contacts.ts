import type { ContactIdentity, Settings, SettingsKeyEnvelope } from '@hushos/auth/api';
import {
    fingerprintOfKeys,
    pinVerified,
    publicKeyBytes,
    settingsRolledBack,
} from '@hushos/auth/client';
import {
    CONTACTS_FULL,
    allOnlyVersion2,
    contactRemoved,
    keyCommitment,
    nextGuardEntry,
    onlyVersion2Keys,
    pinTrust,
    servedKeyDigest,
    settingsThatFit,
    settingsWithoutContact,
    settingsWithPin,
    withOnlyVersion2,
    withoutRemoval,
    withReplacedKeys,
    type GuardEntry,
} from '@hushos/crypto/pins';
import { readableLinks } from '@hushos/crypto/identity-links';
import type { MemberLink } from '@hushos/crypto/identity-v3';
import type { ServedIdentity } from '@hushos/drive/api';
import type { SharingLedger, TrustedGranter, TrustedGrantee } from '@hushos/drive/client';
import {
    comparePin,
    GranteeRefusedError,
    granterKeysOf,
    identityOf,
    keysPassedThrough,
    onlyVersion2Along,
    pinAfterSuccession,
    pinOfServed,
    signersFromPins,
    type DriveSigners,
    type Pin,
} from '@hushos/drive/trust';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { deviceSession } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { backfillConsent } from '@/lib/trust/consent-backfill';
import {
    askPersistentStorage,
    createIndexedDbContactGuard,
    createIndexedDbFamilyGuard,
    GuardRacedError,
    GuardUnreadableError,
    GuardUnsavedError,
    withGuardLock,
    type ContactGuardStore,
    type FamilyGuardStore,
    type PendingAct,
    type GuardSealer,
} from '@/lib/trust/contact-guard';
import { onStaleIdentity } from '@/lib/drive/drive-api';
import { pinOf } from '@/lib/families/family-pin';
import { familyChecked, withFamilyChecks } from '@/lib/groups/family-checks';
import { largerKeys } from '@/lib/trust/larger-keys';
import { isOpened, openOwnIdentity, type OwnIdentity } from '@/lib/trust/own-identity';
import { servedIdentities } from '@/lib/trust/served-identities';
import {
    identitySeen,
    identityVersionSeen,
    migrateMarks,
    rememberIdentitySeen,
    rememberSettingsDocumentSeen,
    rememberSettingsSeen,
    settingsDocumentRolledBack,
    settingsDocumentSeen,
    settingsNoneTrusted,
    settingsSeen,
} from '@/lib/trust/rollback-marks';

/*
 * Contacts are pins: a person's identity keys as this person's devices first
 * saw them (first-seen), or as two people compared twelve words over them
 * (verified). The pins live in the settings document, sealed in the worker
 * under the settings key, so every device sees the same pins and a key the
 * server swaps later is noticed rather than trusted. A pin moves on to new
 * keys without the person only along a succession chain signed by the keys it
 * held. Reads are cached per unlock; a lock forgets the identity and the
 * settings key in the worker, and the next read opens them again.
 */

export type { Pin };
export { GUARD_UNREADABLE, GUARD_UNSAVED } from '@/lib/trust/contact-guard';
/* The settings as this app reads them: pins carry what the web keeps beside them. */
export type LoadedSettings = {
    settings: Omit<Settings, 'contacts'> & {
        contacts: Record<string, Pin>;
        /*
         * Set before this account replaces its sharing keys and cleared once every
         * share it made is sealed again under the new ones; an interrupted
         * replacement is finished by the next upgrade pass, not done again.
         */
        resealOwnShares?: boolean;
    };
    version: number;
    /*
     * Settings are stored (the sequence is above 0) but none opened here: a
     * version 1 document, or settings the server withheld from a device that
     * has never opened any. The worker was told nothing, so families cannot
     * use them as a mark (readSettingsForFamilies says so).
     */
    unopened?: true;
};
export const EMPTY: LoadedSettings['settings'] = { version: 2, contacts: {} };

let opened: { userId: string; promise: Promise<OwnIdentity> } | undefined;
/* The one the worker holds: it goes by the last it opened, whoever asked for it. */
let inUse: { userId: string; key: string; version: number } | undefined;
/* The account whose upgrade to version 3 was seen to in this unlock: keys don't change in the middle of work. */
let upgradeSeenTo: string | undefined;
/* Counts the unlocks: what one began is never done in the next. */
let unlocks = 0;
let settingsKeyOpened: { userId: string; promise: Promise<void> } | undefined;
let consentBackfilled: { userId: string; promise: Promise<{ stored: number }> } | undefined;
/*
 * By account and contact, the settings an upgrade, or the note of a key (withNotes), was found not to fit: until
 * they change, another look at one of the many items shared with her would read them and fail to save them again.
 */
const withoutRoom = new Map<string, number>();
/*
 * The upgrade links asked for on their own (`withUpgrade`), by account, contact and served key version. That there
 * was none counts for a moment only: a link can come after the keys, and a key change asks once an item.
 */
type UpgradeAsked = { upgrade: ServedIdentity['upgrade']; until: number };
const upgradesAsked = new Map<string, UpgradeAsked>();
const NO_UPGRADE_LASTS_MS = 10_000;
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId !== previous.unlockedUserId) {
        opened = undefined;
        inUse = undefined;
        upgradeSeenTo = undefined;
        unlocks++;
        settingsKeyOpened = undefined;
        consentBackfilled = undefined;
        withoutRoom.clear();
        notesUnsaved.clear();
        upgradesAsked.clear();
        // The worker forgot the settings it opened: they are fetched and opened again.
        forgetSettingsRead();
        settingsChanges++;
        if (state.unlockedUserId) sealOlderGuard(state.unlockedUserId);
    }
});

/*
 * Opens the identity in the worker once per unlock, with every earlier one the
 * account has had (shares sealed to them open only with them, and what was
 * signed with them still checks); returns its key version and public keys,
 * proven against the private keys. A version 1 identity is upgraded here
 * before anything is signed (docs/identity-pq-design.md 2): the worker adds an
 * ML-DSA key and the keys statement, the server stores it once, and a device
 * that lost that race opens the one another device stored. A version 2 one goes on
 * to version 3 where the server takes it (docs/identity-v3-design.md 2), tried once an unlock.
 */
export function openIdentity(userId: string, refresh = false) {
    if (opened?.userId !== userId || refresh) {
        // One at a time: the worker refuses an identity that was fetched before an upgrade and comes after it.
        const underWay = opened?.userId === userId ? opened.promise : undefined;
        const unlock = unlocks;
        const stillUnlocked = () => {
            requireUnlocked(userId);
            if (unlocks !== unlock) throw new Error('Unlock your account first.');
        };
        const promise: Promise<OwnIdentity> = (async () => {
            stillUnlocked();
            await underWay?.catch(() => {});
            stillUnlocked();
            const own = await openOwnIdentity(
                {
                    fetch: async () => {
                        const served = await servedIdentities(authClient);
                        stillUnlocked();
                        return served;
                    },
                    open: async (identity, history, refresh) => {
                        stillUnlocked();
                        return authClient.rpc('identityOpen', {
                            userId,
                            identity,
                            history,
                            refresh,
                        });
                    },
                    upgrade: async (identity) => {
                        stillUnlocked();
                        return (await authClient.rpc('identityUpgrade', { userId, identity }))
                            .identity;
                    },
                    store: async (identity) => {
                        stillUnlocked();
                        return (await authClient.upgradeIdentity(identity)).identity;
                    },
                    larger: {
                        wanted: async () => {
                            stillUnlocked();
                            if (upgradeSeenTo === userId) return false;
                            upgradeSeenTo = userId;
                            return largerKeys();
                        },
                        make: async (identity) => {
                            stillUnlocked();
                            return authClient.rpc('identityUpgradeV3', { userId, identity });
                        },
                        store: async (made) => {
                            stillUnlocked();
                            return authClient.upgradeIdentityToV3(made);
                        },
                    },
                    seen: async () => ({
                        keyVersion: await identitySeen(userId),
                        identityVersion: await identityVersionSeen(userId),
                    }),
                    remember: async (keyVersion, identityVersion) => {
                        stillUnlocked();
                        await rememberIdentitySeen(userId, keyVersion, identityVersion);
                    },
                },
                refresh,
            );
            stillUnlocked();
            const key = `${own.keyVersion}/${own.signingPublicKey}/${own.kemPublicKey}`;
            const changed = inUse?.userId === userId && inUse.key !== key;
            inUse = { userId, key, version: own.identityVersion };
            if (changed) ownKeysChanged(userId);
            return own;
        })().catch((error: unknown) => {
            // Only this attempt's own entry: a later refresh may have replaced it meanwhile.
            if (opened?.promise === promise) opened = undefined;
            throw error;
        });
        opened = { userId, promise };
    }
    return opened.promise;
}

/* Which identity the worker seals and opens with now: another answer once it opened another. */
export const identityInUse = (userId: string) => (inUse?.userId === userId ? inUse.key : undefined);
/* Whether that one is on version 3 keys, which sign records in version 2. */
export const signsVersion2 = (userId: string) => inUse?.userId === userId && inUse.version === 3;

/*
 * The identity opened again where the server has another one by now: replaced or upgraded on another
 * device since this one opened it. An upgrade keeps the signing key, so no refused signature tells
 * (`onStaleIdentity`); whoever seals or opens by the other keys asks. True if it was another one.
 */
export async function renewIdentity(userId: string) {
    const own = await openIdentity(userId);
    const { identity: served } = await authClient.identity();
    requireUnlocked(userId);
    if (isOpened(served, own)) return false;
    await openIdentity(userId, true);
    return true;
}

onStaleIdentity(() => {
    const userId = authClient.store.getState().unlockedUserId;
    if (userId) void openIdentity(userId, true).catch(() => {});
});

// At each unlock: rollback marks an earlier version kept in the clear are sealed, and deleted.
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId && state.unlockedUserId !== previous.unlockedUserId)
        void migrateMarks(state.unlockedUserId);
});

/*
 * Replaces this account's identity (sharing keys) by a succession: new keys at
 * the next key version, the statement signed by the current signing key, so
 * contacts follow without comparing words again (see docs/integrity-design.md).
 * Settings are moved under the settings key first, since version 1 is sealed
 * under the identity being replaced. Once the server took it, the identity is
 * opened again with the old one in its history (shares sealed to it still
 * open), and the caller seals again what this account shares.
 */
export async function succeedIdentity(queryClient: QueryClient, userId: string) {
    // Saving moves version 1 settings under the settings key, and leaves the reminder to seal again.
    await saveSettings(queryClient, userId, (settings) => {
        settings.resealOwnShares = true;
        return settings;
    });
    // Opened afresh, and signed over the envelope opened: the worker signs only for the identity
    // it holds. Another device replacing it meanwhile is refused by the server as stale.
    const { envelope: identity } = await openIdentity(userId, true);
    const {
        identity: next,
        signature,
        consent,
        accountKeyVersion,
    } = await authClient.rpc('identitySucceed', { userId, identity });
    // The successor's consent goes with the link (docs/groups-server.md 5): group verdicts ask it
    // of links a member's entry walks, and without it this link needs the backfill pass later.
    await authClient.succeedIdentity({ identity: next, signature, consent, accountKeyVersion });
    const opened = await openIdentity(userId, true);
    // The twelve words are over the keys: new keys, new words.
    void queryClient.invalidateQueries({ queryKey: contactKeys.own(userId) });
    return opened;
}

/*
 * Once per unlock, beside the shares upgrade: consent for this account's own
 * earlier successions that landed without it (lib/trust/consent-backfill.ts). The
 * identity is opened first, with its history, since the worker signs consent
 * only for two identities it opened one after the other.
 */
export function backfillOwnConsent(userId: string) {
    if (consentBackfilled?.userId !== userId) {
        const promise = (async () => {
            requireUnlocked(userId);
            await openIdentity(userId);
            return backfillConsent({
                // The other kinds were signed by both identities when they were made.
                links: async () =>
                    (await authClient.contactSuccession(userId, 1)).links.filter(
                        (link) => link.kind !== 'upgrade' && link.kind !== 'replacement',
                    ),
                identities: () => servedIdentities(authClient),
                consent: async (link, old, next) =>
                    (await authClient.rpc('identityConsent', { userId, link, old, next })).consent,
                upload: (oldKeyVersion, consent) =>
                    authClient.backfillSuccessionConsent({ oldKeyVersion, consent }),
            });
        })().catch((error: unknown) => {
            if (consentBackfilled?.promise === promise) consentBackfilled = undefined;
            throw error;
        });
        consentBackfilled = { userId, promise };
    }
    return consentBackfilled.promise;
}

export const contactKeys = {
    all: ['contacts'] as const,
    settings: (userId: string) => ['contacts', 'settings', userId] as const,
    own: (userId: string) => ['contacts', 'own', userId] as const,
};

export { pinVerified };

const CHANGING_ELSEWHERE = 'This is changing somewhere else. Try again.';
const ROLLED_BACK =
    'HushOS sent older settings than before, so nothing was changed. Try again later.';

/*
 * The settings key in the worker, once per unlock: the one the server keeps,
 * or, before the account has one and only when something is about to be
 * saved, a fresh one stored once. A device that loses that race opens the key
 * the other one stored.
 */
function settingsKeyReady(userId: string, served: SettingsKeyEnvelope | null, create: boolean) {
    if (settingsKeyOpened?.userId === userId) {
        const opened = settingsKeyOpened.promise;
        // Opened from the envelope kept beside the rollback marks, before the server answered
        // (marksKeyReady): the server's, now here, is opened as it would have been first, and the
        // marks are read under it next (freshSettings), refused there when they don't open.
        const unconfirmed = keyEnvelope?.userId === userId && keyEnvelope.kept;
        if (!served || !unconfirmed) return opened;
        keyEnvelope = { userId, envelope: keyEnvelope!.envelope };
        if (sameEnvelope(served, keyEnvelope.envelope)) return opened;
        const promise = opened
            .then(() => authClient.rpc('settingsKeyOpen', { userId, settingsKey: served }))
            .then(() => {
                keyEnvelope = { userId, envelope: served };
            })
            .catch((error: unknown) => {
                if (settingsKeyOpened?.promise === promise) settingsKeyOpened = undefined;
                throw error;
            });
        settingsKeyOpened = { userId, promise };
        return promise;
    }
    if (!served && !create) return Promise.resolve();
    const promise = (async () => {
        if (served) {
            await authClient.rpc('settingsKeyOpen', { userId, settingsKey: served });
            keyEnvelope = { userId, envelope: served };
            return;
        }
        const { settingsKey, accountKeyVersion } = await authClient.rpc('settingsKeyCreate', {
            userId,
        });
        try {
            await authClient.saveSettingsKey({ ...settingsKey, accountKeyVersion });
            keyEnvelope = { userId, envelope: settingsKey };
        } catch (error) {
            const stored = (await authClient.settings()).settingsKey;
            if (!stored) throw error;
            await authClient.rpc('settingsKeyOpen', { userId, settingsKey: stored });
            keyEnvelope = { userId, envelope: stored };
        }
    })().catch((error: unknown) => {
        settingsKeyOpened = undefined;
        throw error;
    });
    settingsKeyOpened = { userId, promise };
    return promise;
}

/*
 * The settings key envelope the worker opened this unlock, which the rollback marks keep. `kept`:
 * opened from the one beside the marks, and not yet compared with the server's (settingsKeyReady).
 */
let keyEnvelope: { userId: string; envelope: SettingsKeyEnvelope; kept?: true } | undefined;
const sameEnvelope = (a: SettingsKeyEnvelope, b: SettingsKeyEnvelope) =>
    a.nonce === b.nonce && a.ciphertext === b.ciphertext;

/*
 * The settings key in the worker for the rollback marks (lib/trust/rollback-marks.ts), which are
 * sealed under it; answers the envelope it was opened from, for the marks to keep beside them.
 * The one `kept` beside the marks first, so reading them waits on no round trip (opening the
 * identity checks them): the server's is compared with it when the next settings read brings it,
 * and taken in its place when it differs, as if it had been opened first (settingsKeyReady), so
 * marks that don't open under it are refused as they always were. Without a kept one that opens
 * (none yet, or one wrapped under an account key since replaced), the server's. `create` only
 * when no marks are kept here yet: an account with no settings key at all gets one then.
 * Otherwise none is made, and marks that are there stay unopened, and refused.
 */
export async function marksKeyReady(
    userId: string,
    create: boolean,
    kept: SettingsKeyEnvelope | null,
): Promise<SettingsKeyEnvelope | null> {
    requireUnlocked(userId);
    if (settingsKeyOpened?.userId === userId) {
        await settingsKeyOpened.promise;
        return keyEnvelope?.userId === userId ? keyEnvelope.envelope : null;
    }
    // A key the server later serves is never sealed over the marks without proof that they open
    // under it: lib/trust/rollback-marks.ts refuses rather than seal them over.
    if (kept !== null) {
        const { opened } = await authClient.rpc('rollbackMarksKey', { userId, settingsKey: kept });
        if (opened) {
            keyEnvelope = { userId, envelope: kept, kept: true };
            settingsKeyOpened = { userId, promise: Promise.resolve() };
            return kept;
        }
    }
    // At unlock this is the same request as the first settings read's (fetchSettings).
    const served = (await fetchSettings()).settingsKey;
    requireUnlocked(userId);
    await settingsKeyReady(userId, served, create);
    return keyEnvelope?.userId === userId ? keyEnvelope.envelope : null;
}

/* Background reads stop at a lock rather than ask a locked worker, which would lock it again. */
function requireUnlocked(userId: string) {
    if (authClient.store.getState().unlockedUserId !== userId)
        throw new Error('Unlock your account first.');
}

/*
 * One settings read serves the readers that only look, for a short while, so opening the app
 * and one family sync fetch and open the settings once instead of once per step (each a round
 * trip): the settings query, the sharing ledger and re-seal reminders, and families (whose
 * writes are compare-and-set, and accept again over settings read afresh when one is refused).
 * What is reused is only ever the result of a fresh read below, rollback checks and the
 * worker's settingsOpen done, handed out as a copy so no reader changes another's.
 *
 * Never reused: a read under the account's lock (`fresh`), which judges or moves trust and
 * must see the settings as they are once the lock is held, not as they were before it waited;
 * and a save's read (saveSettings), whose base is the stored settings, read for it.
 *
 * The copy is dropped after: any settings write from this tab, landed, refused or of unknown
 * outcome; any guard write, in this tab or announced by another (guardMoved, the
 * BroadcastChannel below); a lock or an unlock; a read that failed; and the reuse window.
 * Messages between tabs are not ordered with anything here, so a reuse also asks the rollback
 * marks, which every tab raises on each read and write: a copy older than this browser has
 * seen (another tab read or wrote later settings) is read again before it is used.
 */
const SETTINGS_REUSE_MS = 10_000;
let settingsGeneration = 0;
/*
 * Bumped by whatever may have changed the stored settings or the guard behind a reader's back: a
 * settings save from this tab (landed, refused or of unknown outcome), another tab's word that it
 * moved the guard or saved, and a lock or an unlock. Not by the guard writes a trust set's own read
 * makes under the lock (guardedView), which are of the settings it read.
 */
let settingsChanges = 0;
let settingsRead:
    | {
          userId: string;
          generation: number;
          /* When it was read, on both clocks: performance.now() may stand still while the device sleeps. */
          at: number;
          wall: number;
          /* The settings key envelope the server served with it, for a reader that may create one. */
          served: SettingsKeyEnvelope | null;
          promise: Promise<LoadedSettings>;
      }
    | undefined;
/* GET /api/auth/settings in flight, joined by readers that start before it answers (same generation). */
let settingsRequest:
    | { generation: number; promise: ReturnType<typeof authClient.settings> }
    | undefined;

/* Within the window on one clock: a negative step (a clock set back) reads again too. */
const withinReuse = (elapsed: number) => elapsed >= 0 && elapsed < SETTINGS_REUSE_MS;

/* What a settings read was based on is gone: the next reader fetches, checks and opens them again. */
export function forgetSettingsRead() {
    settingsGeneration++;
    settingsRead = undefined;
    settingsRequest = undefined;
}

/* `join`: a request already on its way will do. A fresh read sends its own, which others may join. */
function fetchSettings(join = true) {
    if (!join || settingsRequest?.generation !== settingsGeneration) {
        const request = { generation: settingsGeneration, promise: authClient.settings() };
        settingsRequest = request;
        const done = () => {
            if (settingsRequest === request) settingsRequest = undefined;
        };
        request.promise.then(done, done);
    }
    return settingsRequest.promise;
}

async function readSettings(
    userId: string,
    create: boolean,
    fresh = false,
): Promise<LoadedSettings> {
    requireUnlocked(userId);
    const held = settingsRead;
    if (
        !fresh &&
        held?.userId === userId &&
        held.generation === settingsGeneration &&
        withinReuse(performance.now() - held.at) &&
        withinReuse(Date.now() - held.wall)
    ) {
        const loaded = await held.promise;
        requireUnlocked(userId);
        // Another tab saved or read a later sequence meanwhile: this copy is older than this
        // browser has seen, so it is read again (and the rollback checks run on what comes).
        if ((await settingsSeen(userId)) <= loaded.version) {
            await settingsKeyReady(userId, held.served, create);
            return structuredClone(loaded);
        }
        if (settingsRead === held) forgetSettingsRead();
    }
    const read = {
        userId,
        generation: settingsGeneration,
        at: performance.now(),
        wall: Date.now(),
        served: null as SettingsKeyEnvelope | null,
        promise: undefined as unknown as Promise<LoadedSettings>,
    };
    read.promise = freshSettings(userId, create, fresh, (key) => {
        read.served = key;
    });
    settingsRead = read;
    read.promise.catch(() => {
        if (settingsRead === read) settingsRead = undefined;
    });
    return structuredClone(await read.promise);
}

/*
 * What the server serves, as late as this device has seen, and that mark. Another tab may read or
 * save later settings while an answer is on its way: that answer is older than the mark by the time
 * it lands, and isn't the server going back. So it is asked again, and only an answer older than
 * what this device had seen before asking is refused. An older one is never used either way.
 */
async function servedSettings(
    userId: string,
    create: boolean,
    fetched: ReturnType<typeof authClient.settings>,
    servedKey: (key: SettingsKeyEnvelope | null) => void,
) {
    let answer = await fetched;
    for (let before = -1, asked = 1; ; asked++) {
        servedKey(answer.settingsKey);
        await settingsKeyReady(userId, answer.settingsKey, create);
        // The stored sequence, whatever is stored, document or none.
        const seen = await settingsSeen(userId);
        if (!settingsRolledBack(answer.settingsVersion, seen)) return { ...answer, seen };
        if (settingsRolledBack(answer.settingsVersion, before)) throw new Error(ROLLED_BACK);
        if (asked === 4) throw new Error(CHANGING_ELSEWHERE);
        before = seen;
        answer = await fetchSettings(false);
        requireUnlocked(userId);
    }
}

async function freshSettings(
    userId: string,
    create: boolean,
    own: boolean,
    servedKey: (key: SettingsKeyEnvelope | null) => void,
): Promise<LoadedSettings> {
    // Asked for beside the identity rather than after it: nothing below looks at it before the
    // identity has opened. A read that must be fresh sends its own request.
    const fetched = fetchSettings(!own);
    fetched.catch(() => {});
    // The identity first, with its history: what this account signed is checked against it,
    // and a failure here must fail the trust set rather than leave it half loaded.
    await openIdentity(userId);
    requireUnlocked(userId);
    const {
        settings: served,
        settingsVersion,
        seen,
    } = await servedSettings(userId, create, fetched, servedKey);
    // A document served at another sequence than the server says is stored is refused too.
    if (served && served.settingsVersion !== settingsVersion) throw new Error(ROLLED_BACK);
    // Once this device has opened a version 2 document, none (or version 1) is an older copy,
    // whatever sequence it comes at: it would drop the pins it held, family marks among them.
    const documentSeen = await settingsDocumentSeen(userId);
    const servedVersion = served ? (served.version as number) : null;
    if (
        settingsDocumentRolledBack(
            servedVersion === null ? 'none' : servedVersion === 2 ? 2 : 1,
            documentSeen,
        )
    )
        throw new Error(ROLLED_BACK);
    // A version 1 document opens nowhere: it reads as none, under the same rules.
    const envelope = servedVersion === 2 ? served : null;
    await rememberSettingsSeen(userId, settingsVersion);
    // None stored (sequence 0), or a version 1 document the server serves as none at its
    // sequence: empty settings, and the next save names that sequence and is sealed at the
    // one after, which replaces a version 1 row.
    if (!envelope) {
        // The worker hears "no settings" (no family pins to take as marks) only from a brand-new
        // account on a device that has seen nothing; otherwise family acceptance stays refused
        // until settings that open are read ("Open your settings first").
        if (settingsNoneTrusted(settingsVersion, seen, documentSeen)) {
            await authClient.rpc('settingsOpen', { userId, envelope: null });
            return { settings: EMPTY, version: settingsVersion };
        }
        return { settings: EMPTY, version: settingsVersion, unopened: true };
    }
    const { settings } = await authClient.rpc('settingsOpen', { userId, envelope });
    if (!settings) return { settings: EMPTY, version: settingsVersion, unopened: true };
    await rememberSettingsDocumentSeen(userId);
    return { settings: settings as LoadedSettings['settings'], version: settingsVersion };
}

function loadSettings(userId: string) {
    return readSettings(userId, false);
}
/* Under the account's lock, or for a person's own act: read now, never an earlier copy. */
function loadSettingsNow(userId: string) {
    return readSettings(userId, false, true);
}

const SETTINGS_STALE_MS = 30_000;
export const settingsQueryOptions = (userId: string) =>
    queryOptions({
        queryKey: contactKeys.settings(userId),
        queryFn: () => loadSettings(userId),
        staleTime: SETTINGS_STALE_MS,
        retry: 1,
    });

/* The person's own fingerprint, for the other side of the comparison. */
export const ownFingerprintQueryOptions = (userId: string) =>
    queryOptions({
        queryKey: contactKeys.own(userId),
        queryFn: async () => {
            // Over the keys the worker re-derived from all four private halves, never the served ones.
            // The identity open since unlock may have been replaced from another device; read the
            // words over what this account holds now, opened again (rollback checks included).
            await renewIdentity(userId);
            const own = await openIdentity(userId);
            return fingerprintOfKeys(
                publicKeyBytes(own.encryptionPublicKey),
                publicKeyBytes(own.signingPublicKey),
                publicKeyBytes(own.mlDsaPublicKey),
                publicKeyBytes(own.kemPublicKey),
            );
        },
        staleTime: Infinity,
        retry: 1,
    });

/*
 * The settings as stored, opened in the worker: settingsOpen is also where the
 * worker takes the group pins it passes to acceptance as marks, so a family
 * sync reads them through here before it accepts anything (lib/groups/pins.ts).
 */
export function readSettingsForWrite(userId: string) {
    return readSettings(userId, true, true);
}

/*
 * Said when families need settings this device could not open: an account
 * whose only settings are a version 1 document (sealed the old way, opened by
 * no client), or settings the server withheld from a device that has never
 * opened any (a fresh browser, a private window). Either way they can't serve
 * as a mark, and nothing saves over them on its own: a save from this device
 * could only be built on nothing, and would wipe pins every device relies on
 * if the server were hiding them. Adding a contact saves settings the person
 * chose to, and from then on they open here.
 */
export const FAMILY_SETTINGS_NEEDED = 'Add someone in Contacts first, then try again.';

/* The settings as families read them (lib/groups/client.ts): refused, plainly, when none opened. */
export async function readSettingsForFamilies(userId: string, { fresh = false } = {}) {
    const loaded = await readSettings(userId, true, fresh);
    if (loaded.unopened) throw new Error(FAMILY_SETTINGS_NEEDED);
    return loaded;
}

/*
 * One compare-and-set save of `settings` over the stored `version`: false when
 * another device saved in between, for callers that must re-derive what they
 * save from the newer document (a family pin is re-accepted, never merged blind).
 */
export async function compareAndSetSettings(
    userId: string,
    version: number,
    given: LoadedSettings['settings'],
) {
    // Removals count against the room the document has: the oldest go first (2.7).
    const settings = settingsThatFit(given);
    const { envelope } = await authClient.rpc('settingsSeal', {
        userId,
        settingsVersion: version + 1,
        settings,
    });
    try {
        const saved = await authClient.saveSettings({
            expectedVersion: version,
            version: 2,
            nonce: envelope.nonce,
            ciphertext: envelope.ciphertext,
        });
        await rememberSettingsSeen(userId, saved.settingsVersion);
        await rememberSettingsDocumentSeen(userId);
        boundQueryClient?.setQueryData(contactKeys.settings(userId), {
            settings,
            version: saved.settingsVersion,
        });
        return true;
    } catch (error) {
        if (/another device/.test(String((error as Error).message))) return false;
        throw error;
    } finally {
        // Landed, refused or unknown: the next reader reads the settings again.
        forgetSettingsRead();
        settingsChanges++;
    }
}

/*
 * Compare-and-set save: re-read, apply the change, seal under the next version,
 * and retry once if another device saved in between. `onConflict` hears of every such save, whatever comes
 * after it: what the caller read before is out of date from then on.
 */
export async function saveSettings(
    queryClient: QueryClient | undefined,
    userId: string,
    change: (
        settings: LoadedSettings['settings'],
    ) => LoadedSettings['settings'] | Promise<LoadedSettings['settings']>,
    /* Runs before each attempt is sent, with the stored sequence it must land over. */
    beforeSend?: (expectedVersion: number) => Promise<void>,
    onConflict?: () => void,
) {
    for (let attempt = 0; attempt < 2; attempt++) {
        const current = await readSettings(userId, true, true);
        // Removals count against the room the document has: the oldest go first (2.7).
        const next = settingsThatFit(await change(structuredClone(current.settings)));
        const { envelope } = await authClient.rpc('settingsSeal', {
            userId,
            settingsVersion: current.version + 1,
            settings: next,
        });
        await beforeSend?.(current.version);
        try {
            const saved = await authClient.saveSettings({
                expectedVersion: current.version,
                version: 2,
                nonce: envelope.nonce,
                ciphertext: envelope.ciphertext,
            });
            await rememberSettingsSeen(userId, saved.settingsVersion);
            await rememberSettingsDocumentSeen(userId);
            queryClient?.setQueryData(contactKeys.settings(userId), {
                settings: next,
                version: saved.settingsVersion,
            });
            return next;
        } catch (error) {
            const conflict = /another device/.test(String((error as Error).message));
            if (conflict) onConflict?.();
            // The next attempt reads afresh: forgetSettingsRead below, before it starts.
            if (attempt === 0 && conflict) continue;
            throw error;
        } finally {
            // Landed, refused or unknown: the next reader reads the settings again.
            forgetSettingsRead();
            settingsChanges++;
        }
    }
    throw new Error(CHANGING_ELSEWHERE);
}

/*
 * First use (docs/optional-verification.md 2): someone added, or met through
 * something they shared, is remembered with the keys the server serves then
 * (a first-seen pin), and shared with at once. Comparing twelve words, any
 * time, makes the pin verified. A later change is followed only along a
 * succession chain signed by keys this device holds; any other change pauses
 * that one person (new shares, re-sealing, opening anything new from them)
 * until the person continues or checks, and nothing is ever sealed to keys
 * nobody pinned, followed or accepted.
 *
 * The settings pin is used only if it agrees with the guard this device keeps
 * (lib/trust/contact-guard.ts, 2.8): a settings document replaced by a newer copy
 * that drops or swaps a pin is met as a change, never taken as first use.
 */

/* A served identity, with the keys statement first-seen pins are written over. */
type Served = ServedIdentity;

/*
 * The guard's store, and how the browser is asked to keep it. Tests hand in
 * their own (setContactGuard); the app opens IndexedDB on first use, sealed by
 * this account's worker under a key from the settings key (lib/trust/contact-guard.ts).
 */
type Guard = { store: ContactGuardStore; persist: () => Promise<boolean> };
let guard: Guard | undefined;
export const guardSealer: GuardSealer = {
    ready: (userId) => settingsKeyFor(userId),
    ids: async (userId, contactIds) =>
        (await authClient.rpc('contactGuardIds', { userId, contactIds })).ids,
    seal: async (userId, rows) => (await authClient.rpc('contactGuardSeal', { userId, rows })).rows,
    open: async (userId, kind, rows) =>
        (await authClient.rpc('contactGuardOpen', { userId, kind, rows })).rows,
};
let appStore: ReturnType<typeof createIndexedDbContactGuard> | undefined;
function contactGuard(): Guard {
    guard ??= {
        store: (appStore = createIndexedDbContactGuard(guardSealer, undefined, deviceSession)),
        persist: askPersistentStorage,
    };
    return guard;
}
export function setContactGuard(next: Guard | undefined) {
    guard = next;
    guardMoved(null);
}

/*
 * The family guard on this browser (2.8, "per family"): sealed as the contact
 * guard is, in a database of its own, and deleted on sign-out.
 * lib/groups/client.ts reads and merges it per family.
 */
let familyStore: FamilyGuardStore | undefined;
export function familyGuardStore(): FamilyGuardStore {
    familyStore ??= createIndexedDbFamilyGuard(guardSealer, undefined, deviceSession);
    return familyStore;
}

/*
 * The settings key in the worker, for the guard sealed under it: the one
 * opened since this unlock, else the one the server keeps. Never created
 * here: a guard with rows always has a key behind it, and an act that writes
 * the first row saves the settings (which creates one) before it.
 */
async function settingsKeyFor(userId: string) {
    requireUnlocked(userId);
    if (settingsKeyOpened?.userId === userId) return settingsKeyOpened.promise;
    const { settingsKey } = await authClient.settings();
    await settingsKeyReady(userId, settingsKey, false);
    if (settingsKeyOpened?.userId !== userId) throw new Error('Open your settings first.');
}
/* The same, made and stored when the account has none yet: before an act's first guard write. */
async function settingsKeyMade(userId: string) {
    requireUnlocked(userId);
    if (settingsKeyOpened?.userId === userId) return settingsKeyOpened.promise;
    const { settingsKey } = await authClient.settings();
    await settingsKeyReady(userId, settingsKey, true);
}

/*
 * Every guard write, in this tab or another of this browser: verdicts and
 * standings built over older entries are built again. Another tab's write
 * (a Continue, a check, an add) arrives on a BroadcastChannel, with its
 * settings save: both are read again here, and a change this tab noted for
 * that person is cleared, so the next act finds where it stands afresh.
 */
let guardWrites = 0;
const GUARD_CHANNEL = 'hushos-contact-guard';
/*
 * What else is judged over the guard and must be judged again when another
 * tab moves it: the catalogue's verdicts behind Home, search and tags
 * (lib/drive/drive.ts registers its recheck here, as afterTrustChanged runs it).
 */
const movedElsewhere = new Set<() => void>();
export function onGuardMovedElsewhere(listener: () => void) {
    movedElsewhere.add(listener);
    return () => void movedElsewhere.delete(listener);
}
// None on the server, which loads this module to render: an open channel would keep its process
// from ending.
const guardChannel =
    typeof window === 'undefined' || typeof BroadcastChannel === 'undefined'
        ? null
        : new BroadcastChannel(GUARD_CHANNEL);
guardChannel?.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { userId?: unknown; contactId?: unknown } | null;
    guardWrites++;
    settingsChanges++;
    // Before the queries below fetch again: they must not be handed the copy read before it.
    forgetSettingsRead();
    if (typeof data?.userId !== 'string') return;
    if (typeof data.contactId === 'string') clearChange(data.userId, data.contactId);
    void boundQueryClient?.invalidateQueries({ queryKey: contactKeys.settings(data.userId) });
    void boundQueryClient?.invalidateQueries({ queryKey: ['contacts', 'standing'] });
    void boundQueryClient?.invalidateQueries({ queryKey: ['contacts', 'sharee'] });
    drawnJudgedAgain();
});
/*
 * What Drive drew was judged over the guard, or this account's own keys, as they were
 * (lib/trust/integrity.ts afterTrustChanged): every listing, and the catalogue behind Home,
 * search and tags.
 */
function drawnJudgedAgain() {
    void boundQueryClient?.invalidateQueries({
        predicate: (query) => query.queryKey[0] === 'drive' && query.queryKey[1] !== 'open',
    });
    for (const listener of movedElsewhere) listener();
}
/* Another identity of this account opened than the one before it in this session: its words, and what it signed. */
function ownKeysChanged(userId: string) {
    void boundQueryClient?.invalidateQueries({ queryKey: contactKeys.own(userId) });
    drawnJudgedAgain();
}
function guardMoved(moved: { userId: string; contactId: string } | null) {
    guardWrites++;
    forgetSettingsRead();
    if (moved) guardChannel?.postMessage(moved);
}
/* The guard's revision as this tab knows it, for queries built over it. */
export function guardRevision() {
    return guardWrites;
}

/* On unlock: a guard written before it was sealed is sealed now and its plaintext deleted. */
function sealOlderGuard(userId: string) {
    if (guard && !appStore) return;
    contactGuard();
    void appStore
        ?.migrate(userId)
        .catch((error: unknown) =>
            console.error('The contacts this device remembers could not be sealed yet.', error),
        );
}

/*
 * Someone whose keys changed with no chain from the keys this device holds:
 * paused until the person continues or checks (2.4). Said calmly wherever it
 * is met, as the same notice (components/drive/account-changed.tsx).
 */
/* A verdict on the person (GranteeRefusedError): a rotation leaves them out, an act shows the notice. */
export class AccountChangedError extends GranteeRefusedError {
    override name = 'AccountChangedError';
    constructor(
        readonly contactId: string,
        readonly person: string,
    ) {
        super(`${firstNameOf(person)}’s account changed.`);
    }
}
function firstNameOf(name: string) {
    return name.trim().split(/\s+/)[0] || name;
}
export const notUpgradedWords = (name: string) =>
    `${firstNameOf(name)} needs to sign in to HushOS again first.`;

/*
 * The people this tab found changed, so every place that shows them (Contacts,
 * the share sheet, Shared with me) says so until Continue or a check. A
 * session's knowledge only: the settings never carry it, and the next act
 * finds the change again.
 */
export type AccountChange = { contactId: string; name: string; email: string };
const changes = new Map<string, AccountChange>();
const changeListeners = new Set<() => void>();
let changeVersion = 0;
const changeKey = (userId: string, contactId: string) => `${userId}:${contactId.toLowerCase()}`;
function noteChange(userId: string, change: AccountChange) {
    changes.set(changeKey(userId, change.contactId), change);
    changeVersion++;
    for (const listener of changeListeners) listener();
    return change;
}
function clearChange(userId: string, contactId: string) {
    if (!changes.delete(changeKey(userId, contactId))) return;
    changeVersion++;
    for (const listener of changeListeners) listener();
}
export function accountChangeOf(userId: string, contactId: string) {
    return changes.get(changeKey(userId, contactId)) ?? null;
}
/* Re-renders when this tab finds or clears a change; read with accountChangeOf. */
export function useAccountChanges() {
    return useSyncExternalStore(
        (listener) => {
            changeListeners.add(listener);
            return () => changeListeners.delete(listener);
        },
        () => changeVersion,
        () => 0,
    );
}

/* This device's entry for a person; a read that fails is never first use. */
async function readGuard(userId: string, contactId: string) {
    const { store } = contactGuard();
    try {
        return await Promise.all([
            store.entry(userId, contactId),
            store.pending(userId, contactId),
        ]);
    } catch (error) {
        throw new GuardUnreadableError(error);
    }
}

async function commitGuard(
    userId: string,
    contactId: string,
    entry: GuardEntry,
    revision: number,
    keep?: PendingAct | null,
): Promise<GuardEntry> {
    try {
        await contactGuard().store.commit(userId, contactId, entry, revision, keep ?? undefined);
    } catch (error) {
        if (error instanceof GuardRacedError) throw error;
        throw new GuardUnsavedError(error);
    }
    guardMoved({ userId, contactId });
    return entry;
}

/*
 * The guard entry for a person, with an act left pending settled first (2.8),
 * given the settings pin and the stored sequence (`at`) read under the lock:
 * one whose target the settings pin reached, over the entry's current
 * revision, is finished silently. One whose save could still land is kept,
 * and the entry is judged as it is: the settings are still at the sequence
 * its save was sent over (`base`), which the server's compare-and-set needs
 * to land it, so a save whose answer this device stopped waiting for may yet
 * arrive. Any other is dropped: the settings moved past its base without its
 * target, or the entry moved since, and that act was never done. Under the
 * account's lock. `kept` is an act kept that way: whatever this device then
 * remembers for the person in the same turn under the lock (a first entry
 * for a pin that came with the settings, a followed succession) keeps it,
 * moved to the entry's new revision, so the late save still finishes it.
 */
async function guardFor(
    userId: string,
    contactId: string,
    pin: Pin | null,
    at: number,
): Promise<{ entry: GuardEntry | null; kept: PendingAct | null }> {
    const [entry, pending] = await readGuard(userId, contactId);
    if (!pending) return { entry, kept: null };
    const revision = entry?.revision ?? 0;
    if (pending.revision === revision) {
        if (pin !== null && (await keyCommitment(pin)) === pending.target) {
            const noted = noting(pin, pending.onlyVersion2);
            const next = await nextGuardEntry(entry, noted).catch(() => null);
            if (next)
                return { entry: await commitGuard(userId, contactId, next, revision), kept: null };
        }
        if (pending.base !== undefined && at <= pending.base) return { entry, kept: pending };
    }
    try {
        await contactGuard().store.dropPending(userId, contactId);
    } catch (error) {
        throw new GuardUnsavedError(error);
    }
    return { entry, kept: null };
}

/*
 * Whether the settings pin agrees with this device's guard, by key commitment
 * (never by `fingerprint`, which every first-seen pin holds as ""): first use
 * when this device has no entry, else agrees or changed. A pin missing from
 * the settings while the guard holds the person is a change too.
 */
type Agreement = 'first-use' | 'agrees' | 'changed';
async function agreement(entry: GuardEntry | null, pin: Pin | null): Promise<Agreement> {
    if (entry === null) return 'first-use';
    if (pin === null) return 'changed';
    const trust = await pinTrust(pin);
    if (trust !== 'verified' && trust !== 'seen') return 'changed';
    const [held, keys] = await Promise.all([keyCommitment(entry), keyCommitment(pin)]);
    return held !== null && held === keys ? 'agrees' : 'changed';
}

/* The key commitment of a served identity, or null for one that cannot be pinned. */
async function servedCommitment(served: Served) {
    if (!served.mlDsaPublicKey || !served.kemPublicKey) return null;
    try {
        return await keyCommitment(
            await pinOfServed({
                ...served,
                mlDsaPublicKey: served.mlDsaPublicKey,
                kemPublicKey: served.kemPublicKey,
            }),
        );
    } catch {
        return null;
    }
}

/*
 * A guard entry for keys this device acts on with nothing in the settings to
 * change: a pin met here for the first time, or one now seen verified.
 */
async function rememberKeys(
    userId: string,
    contactId: string,
    entry: GuardEntry | null,
    pin: Pin,
    keep?: PendingAct | null,
): Promise<GuardEntry> {
    void contactGuard().persist();
    return commitGuard(
        userId,
        contactId,
        await nextGuardEntry(entry, pin),
        entry?.revision ?? 0,
        keep,
    );
}

/* By account and contact, the settings whose note this browser couldn't write, and judges by already. */
const notesUnsaved = new Map<string, number>();
/*
 * The same for an entry of these keys that only learns a note (withOnlyVersion2). Nobody waits for
 * one: where this browser can't write it, it is missing, and the next look tries again. What was
 * judged without it is judged again all the same, once until the settings change (`at`). An entry
 * that can't be read any more either is another matter, and stops the caller.
 */
async function rememberNotes(
    userId: string,
    contactId: string,
    entry: GuardEntry,
    pin: Pin,
    at: number,
    keep: PendingAct | null,
): Promise<GuardEntry> {
    try {
        return await rememberKeys(userId, contactId, entry, pin, keep);
    } catch (error) {
        if (!(error instanceof GuardUnsavedError)) throw error;
        const [stored] = await readGuard(userId, contactId);
        if (stored === null) throw error;
        const looked = `${userId} ${contactId}`;
        if (notesUnsaved.get(looked) !== at) {
            notesUnsaved.set(looked, at);
            guardMoved(null);
        }
        return stored;
    }
}

/*
 * The settings pins and this device's guard entries as one view, both read
 * under the account's lock, for the readers that judge from them (who wrote
 * what, and Verified on Contacts). Nothing is judged from a pin read before
 * the lock: a contact removed or moved on another device meanwhile is judged
 * as the settings are now. Under the lock, every act left pending (by an
 * interrupted Continue, add or check, in any tab) is settled as `stand`
 * settles it (guardFor, 2.8): finished when the settings pin is exactly its
 * target over the entry's revision, else dropped. And a pin that came with
 * the settings with nothing for it in the guard yet (a new device, a browser
 * signed back into) is written to the guard before it is used, so a later
 * change made on another device is met here as a change, never as first
 * use; what the settings note of keys an entry holds is written to it as well
 * (withOnlyVersion2), and where it can't be, holds for this view all the same.
 * A guard that cannot be read, or not written for a pin it holds nothing for,
 * fails the caller, so nothing is judged or shown as theirs.
 */
async function guardedView(userId: string) {
    return withGuardLock(userId, async () => {
        const loaded = await loadSettingsNow(userId);
        const { settings, version: at } = loaded;
        const { store } = contactGuard();
        const read = async () => {
            try {
                return await Promise.all([store.entries(userId), store.pendingAll(userId)]);
            } catch (error) {
                throw new GuardUnreadableError(error);
            }
        };
        const [held, pending] = await read();
        let entries = held;
        const due = new Set(pending.keys());
        for (const pin of Object.values(settings.contacts)) {
            const id = pin.userId.toLowerCase();
            const entry = entries.get(id);
            if (entry && !notesLeft(entry, pin.onlyVersion2)) continue;
            const trust = await pinTrust(pin);
            if (trust === 'verified' || trust === 'seen') due.add(id);
        }
        if (due.size) {
            for (const contactId of due) {
                const pin = pinOf(settings.contacts, contactId)?.pin ?? null;
                const { entry, kept } = await guardFor(userId, contactId, pin, at);
                if (pin === null) continue;
                const trust = await pinTrust(pin);
                if (trust !== 'verified' && trust !== 'seen') continue;
                if (entry === null) await rememberKeys(userId, contactId, entry, pin, kept);
                // Never from a pin of other keys: those the entry holds stay, and so do its notes.
                else if (
                    notesLeft(entry, pin.onlyVersion2) &&
                    (await agreement(entry, pin)) === 'agrees'
                )
                    await rememberNotes(userId, contactId, entry, pin, at, kept);
            }
            [entries] = await read();
        }
        return { loaded, contacts: settings.contacts, entries };
    });
}

/*
 * One act that changes whom this device trusts (2.8, "Committing an act"): a
 * pending record naming the exact keys it moves to, the settings saved, then
 * the guard entry at the next revision with the pending record deleted, in
 * one transaction. Only then is the act done; a lost answer, a crash or a
 * failed write between leaves the pending record for the next attempt to
 * settle. `change` must write a pin of `target`'s keys, or the act stops. What
 * `target` notes of them (withOnlyVersion2) the guard takes also where the
 * settings had no room for it.
 * Where another device saved meanwhile and this save then came to nothing, for
 * whatever reason, the act has to be decided again (TrustMovedError).
 * Under the account's lock.
 */
async function commitTrust(
    queryClient: QueryClient | undefined,
    userId: string,
    contactId: string,
    entry: GuardEntry | null,
    target: Pin,
    change: (
        settings: LoadedSettings['settings'],
    ) => LoadedSettings['settings'] | Promise<LoadedSettings['settings']>,
): Promise<{ pin: Pin; entry: GuardEntry }> {
    const { store, persist } = contactGuard();
    void persist();
    const keys = await keyCommitment(target);
    if (keys === null) throw new Error('These keys can’t be remembered.');
    const revision = entry?.revision ?? 0;
    // The pending record is sealed under the settings key: the account's first act makes one.
    await settingsKeyMade(userId);
    // Written again before every attempt, naming the stored sequence that attempt lands over
    // (`base`, what the server's compare-and-set compares): until the settings move past it,
    // the save may still land, even after this tab gave up waiting for its answer.
    const pending = async (base: number) => {
        try {
            await store.putPending(userId, contactId, {
                target: keys,
                revision,
                at: new Date().toISOString(),
                base,
                ...(target.onlyVersion2 ? { onlyVersion2: target.onlyVersion2 } : {}),
            });
        } catch (error) {
            throw new GuardUnsavedError(error);
        }
    };
    let conflicted = false;
    const saved = await saveSettings(
        queryClient ?? boundQueryClient,
        userId,
        change,
        pending,
        () => (conflicted = true),
    ).catch((error: unknown) => {
        throw conflicted ? new TrustMovedError(error) : error;
    });
    const stored = pinOf(saved.contacts, contactId)?.pin ?? null;
    if (!stored || (await keyCommitment(stored)) !== keys) throw new TrustMovedError();
    const pin = noting(stored, target.onlyVersion2);
    return {
        pin,
        entry: await commitGuard(userId, contactId, await nextGuardEntry(entry, pin), revision),
    };
}

/*
 * A pin from before post-quantum identities, or a malformed one, as a
 * first-seen pin of the served keys (2.5, the crypto core's
 * firstSeenOfLegacy): only when its X25519 and Ed25519 keys are the served
 * ones, or the ones their upgrade leads on from, and the keys statement holds,
 * so the new keys are signed by the very Ed25519 key pinned before. Never
 * verified. Null when the rule does not apply.
 */
async function firstSeenOfLegacy(pin: Pin, served: Served): Promise<Pin | null> {
    const trust = await pinTrust(pin);
    if (trust !== 'legacy' && trust !== 'invalid') return null;
    const same =
        pin.encryptionPublicKey === served.encryptionPublicKey &&
        pin.signingPublicKey === served.signingPublicKey;
    if (!same) {
        // The pin has no ML-DSA key to hold against the link, so its own word is taken for that one.
        const mlDsaPublicKeyHash =
            served.upgrade && (await servedKeyDigest(served.upgrade.oldMlDsaPublicKey));
        if (
            !mlDsaPublicKeyHash ||
            !(await chainTo(pin.userId, { ...pin, mlDsaPublicKeyHash }, served, false))
        )
            return null;
    }
    if (!(await keysHold(pin.userId, served))) return null;
    try {
        return {
            ...pin,
            ...(await pinOfServed({
                ...served,
                mlDsaPublicKey: served.mlDsaPublicKey!,
                kemPublicKey: served.kemPublicKey!,
            })),
            fingerprint: '',
            // What was shared with them is still sealed to the keys the upgrade replaced.
            ...(same ? {} : { keysUpgradedAt: new Date().toISOString(), resealShares: true }),
        };
    } catch {
        return null;
    }
}

/*
 * The links that lead from `from` to the served keys, checked in the worker, and whether the person
 * replaced their keys on the way; null when none do. The link of an upgrade comes with the served
 * keys and is taken on sight (docs/identity-v3-design.md 2). Any others are asked for only when the
 * person's own act may `follow`, and then whole, from the first key version, so that the request
 * doesn't say where the pin is. No pin moves on to an identity that isn't of version 2 or 3 with a
 * keys statement that holds (keysHold), whatever links come with it.
 */
type KeysHeld = Pick<
    Pin,
    'keyVersion' | 'encryptionPublicKey' | 'signingPublicKey' | 'mlDsaPublicKeyHash'
>;
async function chainTo(contactId: string, from: KeysHeld, served: Served, follow: boolean) {
    const { mlDsaPublicKeyHash } = from;
    const { mlDsaPublicKey, kemPublicKey } = served;
    if (!mlDsaPublicKey || !kemPublicKey || !mlDsaPublicKeyHash) return null;
    if (!(await keysHold(contactId, served))) return null;
    const along = async (links: MemberLink[]) => {
        if (!links.length) return null;
        const { valid, replaced } = await authClient.rpc('identityVerifyChain', {
            userId: contactId,
            pinned: {
                keyVersion: from.keyVersion ?? null,
                encryptionPublicKey: from.encryptionPublicKey,
                signingPublicKey: from.signingPublicKey,
                mlDsaPublicKeyHash,
            },
            served: {
                keyVersion: served.keyVersion,
                encryptionPublicKey: served.encryptionPublicKey,
                signingPublicKey: served.signingPublicKey,
                mlDsaPublicKey,
                kemPublicKey,
            },
            links,
        });
        return valid ? { links, replaced } : null;
    };
    try {
        const upgraded = served.upgrade && (await along([served.upgrade]));
        if (upgraded || !follow) return upgraded ?? null;
        return await along((await authClient.contactSuccession(contactId, 1)).links);
    } catch {
        return null;
    }
}

/*
 * Where this device stands with one person, given the keys the server serves
 * for them now (2.3, 2.4, 2.8):
 * - ok: the settings pin agrees with the guard (or this device has none) and
 *   holds the served keys, or follows them along a chain from the guard's
 *   keys (`followed`);
 * - new: nobody pinned: first use, or a contact removed from the settings
 *   whose guard holds the served keys, or the ones their upgrade replaced
 *   (`removed`: the settings record that this account removed them, so nothing
 *   adds them back on its own);
 * - succession: a signed succession not looked up (a background pass);
 * - changed: anything else, a pin missing from the settings included;
 * - not-upgraded: a pin from before post-quantum identities whose person has
 *   not signed in since, so their new keys cannot be pinned yet.
 * `act` writes what the person's act needs (a first guard entry, a legacy pin
 * made first-seen, a followed succession); `follow` looks a succession up,
 * only ever on the person's act, so the server cannot learn whom this device
 * pins by watching it look people up. The link of an upgrade comes with their
 * keys, so it is followed either way. Under the account's lock. `settings`: read
 * for this one person, unless the caller judges several in one turn (trustGranters).
 */
type Standing =
    | { kind: 'ok'; pin: Pin; entry: GuardEntry | null; followed: boolean }
    | { kind: 'new'; entry: GuardEntry | null; removed: boolean }
    | { kind: 'succession'; pin: Pin }
    | { kind: 'changed'; pin: Pin | null; entry: GuardEntry | null; wasVerified: boolean }
    | { kind: 'not-upgraded'; pin: Pin };
type SettingsReader = () => Promise<LoadedSettings>;
async function stand(
    userId: string,
    contactId: string,
    served: Served,
    { act, follow, sealUnsaved = false }: { act: boolean; follow: boolean; sealUnsaved?: boolean },
    settings: SettingsReader = () => loadSettingsNow(userId),
): Promise<Standing> {
    const loaded = await settings();
    const found = pinOf(loaded.settings.contacts, contactId);
    let pin = found?.pin ?? null;
    let { entry, kept } = await guardFor(userId, contactId, pin, loaded.version);
    let trust = pin ? await pinTrust(pin) : null;
    const changed = async (): Promise<Standing> => ({
        kind: 'changed',
        pin,
        entry,
        // Whether this device had these people checked: the notice then leads with a check.
        wasVerified:
            Boolean(entry?.verified) ||
            (trust === 'verified' && (await agreement(entry, pin)) !== 'changed'),
    });
    if (pin === null) {
        const removed = contactRemoved(loaded.settings, contactId);
        if (entry === null) return { kind: 'new', entry, removed };
        const keys = await servedCommitment(served);
        return keys !== null &&
            (keys === (await keyCommitment(entry)) ||
                (await chainTo(contactId, entry, served, false)) !== null)
            ? { kind: 'new', entry, removed }
            : changed();
    }
    if (trust === 'legacy' || trust === 'invalid') {
        // A legacy pin over a guard is settings older than this device has acted on.
        if (entry !== null) return changed();
        const upgraded = await firstSeenOfLegacy(pin, served);
        if (!upgraded)
            return pin.encryptionPublicKey === served.encryptionPublicKey &&
                pin.signingPublicKey === served.signingPublicKey
                ? { kind: 'not-upgraded', pin }
                : changed();
        if (!act) return { kind: 'ok', pin: upgraded, entry, followed: false };
        const before = pin;
        // Only over the pin it was worked out from, by every key: another device may have moved
        // first, and a pin of these keys it saved meanwhile (checked, say) is kept as it is.
        try {
            ({ pin, entry } = await commitTrust(
                boundQueryClient,
                userId,
                contactId,
                entry,
                upgraded,
                (settings) => withPinIf(settings, upgraded, before),
            ));
        } catch (error) {
            // A rotation (`sealUnsaved`) that can't save the migration for room seals to the keys
            // the legacy pin already holds, as before first-seen pins, saving and remembering
            // nothing: no new trust. Left out, the server would revoke them for the owner's full
            // settings; stopped, the rotation would never finish.
            if (!sealUnsaved || !(error instanceof Error) || error.message !== CONTACTS_FULL)
                throw error;
            const [mine, theirs] = await Promise.all([
                keyCommitment(upgraded),
                servedCommitment(served),
            ]);
            if (mine === null || mine !== theirs) throw error;
            return { kind: 'ok', pin: upgraded, entry, followed: false };
        }
        trust = 'seen';
    }
    if ((await agreement(entry, pin)) === 'changed') {
        // The settings moved away from what this device holds: taken only along a chain this
        // device verifies from the guard's keys to the served ones, which must be the pin's.
        if (entry === null) return changed();
        const keys = await servedCommitment(served);
        if (keys === null || keys !== (await keyCommitment(pin))) return changed();
        const chain = await chainTo(contactId, entry, served, follow);
        if (!chain) return changed();
        // The keys alone don't say what the chain shows of them, and the entry it led from goes.
        const onlyVersion2 = withOnlyVersion2(
            pin.onlyVersion2,
            await onlyVersion2Along(entry, chain.links),
        );
        if (act)
            entry = await rememberKeys(userId, contactId, entry, { ...pin, onlyVersion2 }, kept);
    }
    const comparison = await comparePin(pin, served);
    if (comparison === 'same') {
        // Never over an act whose save may still land (`kept`): the next look notes it.
        if (act && !kept)
            ({ pin, entry } = await withNotes(
                userId,
                contactId,
                pin,
                entry,
                served,
                loaded.version,
            ));
        if (act) {
            if (entry === null || (trust === 'verified' && !entry.verified))
                entry = await rememberKeys(userId, contactId, entry, pin, kept);
            else if (notesLeft(entry, pin.onlyVersion2))
                entry = await rememberNotes(userId, contactId, entry, pin, loaded.version, kept);
        }
        return { kind: 'ok', pin, entry, followed: false };
    }
    if (comparison !== 'succession') return changed();
    const chain = await chainTo(contactId, pin, served, follow);
    if (!chain) return follow ? changed() : { kind: 'succession', pin };
    const from = pin;
    const at = new Date();
    const passed = await keysPassedThrough(from, chain.links);
    const noted = await onlyVersion2Along(from, chain.links);
    const after = (current: Pin) =>
        pinAfterSuccession(
            current,
            {
                ...served,
                mlDsaPublicKey: served.mlDsaPublicKey!,
                kemPublicKey: served.kemPublicKey!,
            },
            at,
            passed,
            chain.replaced,
            noted,
        );
    const next = await after(from);
    const looked = `${userId} ${contactId}`;
    const noRoom = !chain.replaced && withoutRoom.get(looked) === loaded.version;
    if (!act || noRoom) return { kind: 'ok', pin: next, entry, followed: true };
    try {
        ({ pin, entry } = await commitTrust(
            boundQueryClient,
            userId,
            contactId,
            entry,
            next,
            async (settings) => {
                const current = pinOf(settings.contacts, contactId)?.pin ?? null;
                // Another device followed it first: its pin is kept as it is, a check included.
                if (current !== null && (await sameKeys(current, next)))
                    return keptPin(settings, current, next);
                // Only from the keys the chain was checked from, by every key.
                if (current === null || !(await sameKeys(current, from)))
                    throw new TrustMovedError();
                // What the chain carries over is the source pin's standing as it is now: a check
                // another device made of these keys meanwhile stays a check after the succession.
                return withPinOnce(settings, await after(current));
            },
        ));
    } catch (error) {
        // An upgrade with no room to note it holds all the same: its link is served, and checked,
        // every time. A replacement isn't, and one was never followed without being saved.
        if (chain.replaced || !(error instanceof Error) || error.message !== CONTACTS_FULL)
            throw error;
        withoutRoom.set(looked, loaded.version);
        return { kind: 'ok', pin: next, entry, followed: true };
    }
    return { kind: 'ok', pin, entry, followed: true };
}

/* `pin` with these keys noted beside its own (withOnlyVersion2). */
function noting(pin: Pin, more: unknown): Pin {
    const onlyVersion2 = withOnlyVersion2(pin.onlyVersion2, more);
    return onlyVersion2.length ? { ...pin, onlyVersion2 } : pin;
}

/* Whether any of these keys isn't noted there yet (withOnlyVersion2), and there is room to. */
const notesLeft = (held: { onlyVersion2?: string[] }, more: unknown) =>
    withOnlyVersion2(held.onlyVersion2, more).length > withOnlyVersion2(held.onlyVersion2).length;

/*
 * A pin of the served keys that doesn't say yet that they never signed version 1 (onlyVersion2Keys), with that
 * noted: one an older app made. And with what this device's entry for the same keys notes, for the other devices, and
 * what the pin noted when it was read, for an older app may save it without that meanwhile.
 * Only once their keys statement holds: a pin's digests don't cover the key version, and a server could call an
 * upgraded key somebody's first. Nobody waits for a note that can't be saved: it is missing, which reads as before,
 * and the next look tries again. In full settings it is tried once until they change (`at`), and this device's
 * guard alone keeps it. Settings that moved meanwhile are another matter (TrustMovedError): the pin may be gone, or
 * of other keys, so whoever asked decides again from them.
 */
async function withNotes(
    userId: string,
    contactId: string,
    pin: Pin,
    entry: GuardEntry | null,
    served: Served,
    at: number,
): Promise<{ pin: Pin; entry: GuardEntry | null }> {
    const held = withOnlyVersion2(pin.onlyVersion2, entry?.onlyVersion2);
    const keys = withOnlyVersion2(held, onlyVersion2Keys([served]));
    const looked = `${userId} ${contactId}`;
    if (!notesLeft(pin, keys) || withoutRoom.get(looked) === at) return { pin, entry };
    try {
        if (!(await keysHold(contactId, served))) return { pin, entry };
        return await commitTrust(
            boundQueryClient,
            userId,
            contactId,
            entry,
            pin,
            async (settings) => {
                const current = pinOf(settings.contacts, contactId)?.pin ?? null;
                if (current === null || !(await sameKeys(current, pin)))
                    throw new TrustMovedError();
                const onlyVersion2 = withOnlyVersion2(current.onlyVersion2, keys);
                return settingsWithPin(settings, { ...current, onlyVersion2 });
            },
        );
    } catch (error) {
        if (error instanceof TrustMovedError) throw error;
        if (error instanceof GuardRacedError) throw new TrustMovedError(error);
        if (!(error instanceof Error) || error.message !== CONTACTS_FULL) return { pin, entry };
        withoutRoom.set(looked, at);
        return {
            pin: { ...pin, onlyVersion2: withOnlyVersion2(pin.onlyVersion2, keys) },
            entry,
        };
    }
}

/*
 * "Check again" on a mark: looks a pinned contact's served keys up and follows
 * a succession to them when a signed chain holds. Says what came of it: the
 * same keys, followed to new ones, a change with no chain (the notice), a pin
 * whose person has not signed in since post-quantum keys, or nobody pinned.
 */
export async function followServedKeys(
    userId: string,
    signer: { id: string },
): Promise<'same' | 'followed' | 'recheck' | 'changed' | 'not-pinned'> {
    const { settings } = await loadSettingsNow(userId);
    const held = pinOf(settings.contacts, signer.id)?.pin;
    if (!held) return 'not-pinned';
    const { contact } = await authClient.lookupContact(held.email);
    if (contact.userId.toLowerCase() !== held.userId.toLowerCase()) return 'changed';
    const standing = await withGuardLock(userId, () =>
        stand(userId, contact.userId, contact, { act: true, follow: true }),
    );
    switch (standing.kind) {
        case 'ok':
            return standing.followed ? 'followed' : 'same';
        case 'not-upgraded':
            return 'recheck';
        case 'new':
            return 'not-pinned';
        default:
            noteChange(userId, { contactId: held.userId, name: held.name, email: held.email });
            return 'changed';
    }
}

export type Lookup = {
    contact: ContactIdentity;
    /* The version 3 fingerprint over their four keys; null until their identity is upgraded. */
    fingerprint: string | null;
    /* The pin held for this person, after any succession it followed just now. */
    pinned: Pin | null;
    /* The served keys are not the ones this device holds and no signed chain explains it: the notice, never a silent update. */
    changed: boolean;
    /* The pin is not verified (first-seen, or from before post-quantum keys) and nothing changed. */
    stale: boolean;
    /* The pin is verified and agrees with this device: "Verified", and Check again. */
    verified: boolean;
    /* For a change: whether this device had them checked, so the notice leads with a check. */
    wasVerified: boolean;
    /* For a change: the key commitment of the keys this device held, for Technical details. */
    heldFingerprint: string | null;
    /* The pin followed their signed succession to the keys looked up just now. */
    followed: boolean;
    /*
     * Whether their identity is version 2 or 3 with a keys statement that holds: the
     * only kind that can be pinned or checked. False for someone who has not
     * signed in since the post-quantum release.
     */
    upgraded: boolean;
};

/* Whether a served identity has all four keys and its keys statement holds; not by itself a reason to trust it. */
async function keysHold(contactUserId: string, served: Served) {
    if (!served.mlDsaPublicKey || !served.kemPublicKey || !served.keysSignature) return false;
    const { valid } = await authClient.rpc('identityVerifyKeys', {
        userId: contactUserId,
        identityVersion: served.identityVersion ?? null,
        identity: {
            keyVersion: served.keyVersion,
            encryptionPublicKey: served.encryptionPublicKey,
            signingPublicKey: served.signingPublicKey,
            mlDsaPublicKey: served.mlDsaPublicKey,
            kemPublicKey: served.kemPublicKey,
            keysSignature: served.keysSignature,
        },
    });
    return valid;
}

/*
 * Looks a person up by email and says where this device stands with them:
 * for Check it's Maya, the changed-account notice and letting someone into a
 * family. A followed succession is saved; nobody is added here.
 */
export async function lookupContact(
    _queryClient: QueryClient,
    userId: string,
    email: string,
): Promise<Lookup> {
    return standingWith(userId, await contactAt(email));
}

/* Whoever HushOS says has this address, and their keys now: asked only, and nothing here moves by it. */
export async function contactAt(email: string): Promise<ContactIdentity> {
    return (await authClient.lookupContact(email)).contact;
}

/* The rest of `lookupContact`, for keys looked up already: the pin and this device's guard may move. */
export async function standingWith(userId: string, contact: ContactIdentity): Promise<Lookup> {
    const upgraded = await keysHold(contact.userId, contact);
    const print = upgraded
        ? await fingerprintOfKeys(
              publicKeyBytes(contact.encryptionPublicKey),
              publicKeyBytes(contact.signingPublicKey),
              publicKeyBytes(contact.mlDsaPublicKey!),
              publicKeyBytes(contact.kemPublicKey!),
          )
        : null;
    const standing = await withGuardLock(userId, () =>
        stand(userId, contact.userId, contact, { act: true, follow: true }),
    );
    const pinned = standing.kind === 'new' ? null : standing.pin;
    const changed = standing.kind === 'changed';
    if (changed)
        noteChange(userId, { contactId: contact.userId, name: contact.name, email: contact.email });
    else clearChange(userId, contact.userId);
    const verified = pinned !== null && !changed && (await pinTrust(pinned)) === 'verified';
    const held = standing.kind === 'changed' ? (standing.entry ?? standing.pin) : null;
    return {
        contact,
        fingerprint: print,
        pinned,
        changed,
        stale: pinned !== null && !changed && !verified,
        verified,
        wasVerified: standing.kind === 'changed' && standing.wasVerified,
        heldFingerprint: held ? await keyCommitment(held) : null,
        followed: standing.kind === 'ok' && standing.followed,
        upgraded,
    };
}

/*
 * Adding someone (6.2): looked up by email and, when the keys statement holds,
 * remembered at once as a first-seen pin of the keys the server serves now. No
 * words. Someone already added is said so; a change from the keys this device
 * holds for them (a contact removed and added again over other keys included)
 * is the notice instead. `writer`, from a mark: the account that wrote an
 * item, which the address must be. `trustChanged` on someone already added:
 * the add itself moved whom this device trusts (a legacy pin made first-seen,
 * a succession followed, a first guard entry), so what is drawn is judged
 * again, as after a new contact.
 */
export type Added =
    | { outcome: 'added'; pin: Pin }
    | { outcome: 'already'; pin: Pin; trustChanged: boolean }
    | { outcome: 'changed'; change: AccountChange };
export async function addContact(
    queryClient: QueryClient,
    userId: string,
    email: string,
    writer?: string,
    /* Where they were first met (Technical details only; no rule reads it): `family` when let in. */
    firstSeen: 'added' | 'family' = 'added',
): Promise<Added> {
    const { contact } = await authClient.lookupContact(email);
    if (writer !== undefined && contact.userId.toLowerCase() !== writer.toLowerCase())
        throw new Error('This isn’t the account that wrote it. Check the address, then try again.');
    if (!(await keysHold(contact.userId, contact))) throw new Error(notUpgradedWords(contact.name));
    // Every guard write moves this revision: one during the add is a change in trust, even for
    // someone already there.
    const before = guardRevision();
    const added = await withGuardLock(userId, () =>
        decidedAgain(userId, (settings) =>
            addDecided(queryClient, userId, contact, firstSeen, settings),
        ),
    );
    return added.outcome === 'already'
        ? { ...added, trustChanged: guardRevision() !== before }
        : added;
}

/*
 * An act decided over what the settings held, run again once when another
 * device moved the person's pin before it saved (TrustMovedError): the second
 * decision meets what that device saved, as a change when the keys differ.
 * `act` decides over the settings it is handed the reader of, and never over
 * others: a caller's own copy (`settings`) serves the first decision alone, for
 * the second is never made from what the first one was. Settings that can't be
 * read then decide nothing, and the act fails.
 */
async function decidedAgain<T>(
    userId: string,
    act: (settings: SettingsReader) => Promise<T>,
    settings?: SettingsReader,
): Promise<T> {
    const now = () => loadSettingsNow(userId);
    try {
        return await act(settings ?? now);
    } catch (error) {
        if (!(error instanceof TrustMovedError)) throw error;
        return act(now);
    }
}

async function addDecided(
    queryClient: QueryClient,
    userId: string,
    contact: ContactIdentity,
    firstSeen: 'added' | 'family',
    settings: SettingsReader,
): Promise<Added> {
    const standing = await stand(
        userId,
        contact.userId,
        contact,
        { act: true, follow: true },
        settings,
    );
    if (standing.kind === 'ok')
        return { outcome: 'already', pin: standing.pin, trustChanged: false };
    if (standing.kind === 'not-upgraded') throw new Error(notUpgradedWords(contact.name));
    if (standing.kind !== 'new')
        return {
            outcome: 'changed',
            change: noteChange(userId, {
                contactId: contact.userId,
                name: standing.pin?.name ?? contact.name,
                email: contact.email,
            }),
        };
    const fresh: Pin = {
        userId: contact.userId,
        email: contact.email,
        name: contact.name,
        ...(await pinOfServed(
            {
                ...contact,
                mlDsaPublicKey: contact.mlDsaPublicKey!,
                kemPublicKey: contact.kemPublicKey!,
            },
            'seen',
        )),
        pinnedAt: new Date().toISOString(),
        firstSeen,
    };
    // Over nobody: a pin another device saved meanwhile is kept, or stops the add.
    const { pin } = await commitTrust(
        queryClient,
        userId,
        contact.userId,
        standing.entry,
        fresh,
        (settings) => withPinIf(settings, fresh, null),
    );
    return { outcome: 'added', pin };
}

/*
 * `pin` for its person, under the served id: a pin stored under the id in other letters goes. What another device
 * noted of their keys meanwhile stays, joined with what `pin` notes (withOnlyVersion2). Where there is no room for
 * a new note, the pin goes without it: nobody is refused for one.
 */
function withPinOnce(settings: LoadedSettings['settings'], pin: Pin) {
    const held = withOnlyVersion2(pinOf(settings.contacts, pin.userId)?.pin.onlyVersion2);
    const noting = (onlyVersion2: string[]) => {
        const noted = { ...pin, onlyVersion2 };
        if (!onlyVersion2.length) delete (noted as Partial<Pin>).onlyVersion2;
        return settingsWithPin(settings, noted);
    };
    const joined = withOnlyVersion2(held, pin.onlyVersion2);
    let next;
    try {
        next = noting(joined);
    } catch (error) {
        if (joined.length === held.length) throw error;
        next = noting(held);
    }
    for (const key of Object.keys(next.contacts))
        if (key !== pin.userId && key.toLowerCase() === pin.userId.toLowerCase())
            delete next.contacts[key];
    return next;
}

/* `current` kept as another device saved it, but for the notes `target` adds to it. */
const keptPin = (settings: LoadedSettings['settings'], current: Pin, target: Pin) =>
    notesLeft(current, target.onlyVersion2)
        ? withPinOnce(settings, { ...current, onlyVersion2: target.onlyVersion2 })
        : withoutRemoval(settings, target.userId);

/*
 * Another device moved this person's pin between the read an act was decided
 * over and its save: nothing was written, and the act is decided again from
 * what the settings hold now (for someone new, that is the changed-account
 * notice when the keys differ).
 */
export class TrustMovedError extends Error {
    override name = 'TrustMovedError';
    constructor(cause?: unknown) {
        super('Your contacts changed on another device. Try again.', { cause });
    }
}

/* Whether two pins hold the same keys: by key commitment, or for pins without one, by every key field. */
async function sameKeys(a: Pin | null, b: Pin | null) {
    if (a === null || b === null) return a === b;
    const [left, right] = await Promise.all([keyCommitment(a), keyCommitment(b)]);
    if (left !== null || right !== null) return left === right;
    return (
        a.encryptionPublicKey === b.encryptionPublicKey &&
        a.signingPublicKey === b.signingPublicKey &&
        (a.mlDsaPublicKeyHash ?? null) === (b.mlDsaPublicKeyHash ?? null) &&
        (a.kemPublicKeyHash ?? null) === (b.kemPublicKeyHash ?? null)
    );
}

/*
 * The save of an act that writes `target`, checked again on every attempt of
 * the compare-and-set (another device may have saved since the act was
 * decided): a pin of the target's own keys already there is kept exactly as
 * it is, its verified state included, unless `verify` asks for a verified one
 * over first-seen keys, or for this person's own check over a family's word
 * (`trustedVia` reads verified, but the manager rule and the Verified label
 * want a check of one's own, docs/optional-verification.md 3.4, 3.6, 3.8);
 * the target is written only over the pin the act was
 * decided from (`expected`, null for nobody); anything else stops the act.
 */
/*
 * A pin taken on a family's word (Trust as family, before 3.7) rather than this person's own
 * check; `trustedViaFamily` is only that family's name beside it.
 */
const familysWord = (pin: Pin) => pin.trustedVia !== undefined && pin.trustedVia !== null;

async function withPinIf(
    settings: LoadedSettings['settings'],
    target: Pin,
    expected: Pin | null,
    { verify = false }: { verify?: boolean } = {},
) {
    const current = pinOf(settings.contacts, target.userId)?.pin ?? null;
    if (
        current !== null &&
        (await sameKeys(current, target)) &&
        (!verify || ((await pinTrust(current)) === 'verified' && !familysWord(current)))
    )
        return keptPin(settings, current, target);
    if (await sameKeys(current, expected)) return withPinOnce(settings, target);
    throw new TrustMovedError();
}

/*
 * The pin a person moves to when they accept keys this device did not follow
 * there (Continue, or They match over new keys): the served keys, the signing
 * keys this device held kept as earlier ones (what they signed reads as theirs
 * with earlier keys), and what was shared with them waiting to be sealed to
 * the new keys. A family's word goes: the pin is this person's own now.
 */
function acceptedPin(
    before: Pin | null,
    base: (KeysHeld & Pick<Pin, 'previousSigningKeys' | 'onlyVersion2'>) | null,
    contact: ContactIdentity,
    keys: Awaited<ReturnType<typeof pinOfServed>>,
): Pin {
    const kept = { ...before } as Partial<Pin>;
    delete kept.trustedVia;
    delete kept.trustedViaFamily;
    delete kept.keysReplacedAt;
    delete kept.keysUpgradedAt;
    delete kept.replacementSeen;
    const previous: string[] = [];
    for (const key of [...(base?.previousSigningKeys ?? []), base?.signingPublicKey])
        if (key && key !== keys.signingPublicKey && !previous.includes(key)) previous.push(key);
    const onlyVersion2 = withOnlyVersion2(base?.onlyVersion2, keys.onlyVersion2);
    return {
        ...kept,
        userId: contact.userId,
        email: contact.email,
        name: contact.name,
        ...keys,
        pinnedAt: new Date().toISOString(),
        firstSeen: before?.firstSeen ?? 'added',
        ...(previous.length ? { previousSigningKeys: previous } : {}),
        ...(base
            ? { replacedKeys: withReplacedKeys(before?.replacedKeys, ...identityOf(base)) }
            : {}),
        ...(onlyVersion2.length ? { onlyVersion2 } : {}),
        resealShares: true,
    } as Pin;
}

/*
 * Continue on "Maya's account changed" (6.7): the keys the server serves now,
 * looked up afresh, become a first-seen pin, and what waited runs: what was
 * shared with them is sealed again, to these keys only. A verified pin loses
 * its verified state; Check it's Maya restores it.
 */
export async function continueWith(
    queryClient: QueryClient,
    userId: string,
    change: AccountChange,
): Promise<Pin> {
    const { contact } = await authClient.lookupContact(change.email);
    if (contact.userId.toLowerCase() !== change.contactId.toLowerCase())
        throw new Error('That address now belongs to a different account.');
    if (!(await keysHold(contact.userId, contact))) throw new Error(notUpgradedWords(contact.name));
    const pin = await withGuardLock(userId, async () => {
        const loaded = await loadSettingsNow(userId);
        const found = pinOf(loaded.settings.contacts, contact.userId);
        const before = found?.pin ?? null;
        const { entry } = await guardFor(userId, contact.userId, before, loaded.version);
        // What this device trusted: the settings pin where it agrees, else the guard's keys.
        const base = before && (await agreement(entry, before)) !== 'changed' ? before : entry;
        const keys = await pinOfServed(
            {
                ...contact,
                mlDsaPublicKey: contact.mlDsaPublicKey!,
                kemPublicKey: contact.kemPublicKey!,
            },
            'seen',
        );
        const target = acceptedPin(before, base, contact, keys);
        return (
            await commitTrust(queryClient, userId, contact.userId, entry, target, (settings) =>
                withPinIf(settings, target, before),
            )
        ).pin;
    });
    clearChange(userId, contact.userId);
    return pin;
}

/*
 * They match (6.6): the version 3 pin of the keys whose words were just
 * compared, verified. Over the keys this device held, it stays as it was in
 * every other way; over others, it is a Continue that is also a check. Only
 * for an upgraded identity whose keys statement held (`lookup.upgraded`).
 */
export async function pinContact(queryClient: QueryClient, userId: string, lookup: Lookup) {
    const { contact } = lookup;
    if (!lookup.upgraded || !contact.mlDsaPublicKey || !contact.kemPublicKey)
        throw new Error(`${contact.name} needs to sign in to HushOS again first.`);
    const keys = await pinOfServed({
        ...contact,
        mlDsaPublicKey: contact.mlDsaPublicKey,
        kemPublicKey: contact.kemPublicKey,
    });
    const pin = await withGuardLock(userId, async () => {
        const loaded = await loadSettingsNow(userId);
        const found = pinOf(loaded.settings.contacts, contact.userId);
        const before = found?.pin ?? null;
        const { entry } = await guardFor(userId, contact.userId, before, loaded.version);
        const base = before && (await agreement(entry, before)) !== 'changed' ? before : entry;
        const moved =
            base !== null &&
            (base.encryptionPublicKey !== contact.encryptionPublicKey ||
                base.signingPublicKey !== contact.signingPublicKey);
        let target: Pin;
        if (moved) target = acceptedPin(before, base, contact, keys);
        else {
            // Fields this version does not know are kept, and so are the keys a followed succession
            // left behind; the pin is the reader's own now, not a family's word.
            const kept = { ...before } as Partial<Pin>;
            delete kept.trustedVia;
            delete kept.trustedViaFamily;
            target = {
                ...kept,
                userId: contact.userId,
                email: contact.email,
                name: contact.name,
                ...keys,
                pinnedAt: new Date().toISOString(),
                ...(before?.keysReplacedAt ? { replacementSeen: before.keysReplacedAt } : {}),
            } as Pin;
        }
        return (
            await commitTrust(queryClient, userId, contact.userId, entry, target, (settings) =>
                withPinIf(settings, target, before, { verify: true }),
            )
        ).pin;
    });
    clearChange(userId, contact.userId);
    return pin;
}

/*
 * This device's guard entry for a person, with an act left pending settled
 * first, for a family check (groupPairMatch takes it): null for none, and a
 * read that fails is never none (GuardUnreadableError).
 */
export async function contactGuardEntry(userId: string, contactId: string) {
    return withGuardLock(userId, async () => {
        const loaded = await loadSettingsNow(userId);
        const pin = pinOf(loaded.settings.contacts, contactId)?.pin ?? null;
        return (await guardFor(userId, contactId, pin, loaded.version)).entry;
    });
}

/*
 * "They match" in a family check (docs/optional-verification.md 3.4): what
 * the worker allowed (groupPairMatch), saved in one settings write, then the
 * guard moved. `check` is the family's check record; `keys` the verified pin
 * keys of the other member, only when the worker found them the very keys
 * their entry names and the ones this device holds for them. With keys, the
 * act commits as every trust-changing act does (2.8: a pending record, the
 * save, the guard), from the guard entry it was decided over; a guard that
 * moved meanwhile stops it before anything is saved. With none, only the
 * check record is saved, and the pin and the guard stay as they were.
 * `familyChecks` and the first-use marker go in that same save (7.2).
 */
export async function saveFamilyCheck(
    queryClient: QueryClient | undefined,
    userId: string,
    input: {
        groupId: string;
        member: { userId: string; email: string; name: string };
        check: { rosterVersion: number; with: string; code: string[]; checkedAt: string };
        keys: Omit<Pin, 'userId' | 'email' | 'name' | 'pinnedAt'> | null;
        /* The guard entry groupPairMatch was given. */
        decidedOver: GuardEntry | null;
    },
): Promise<{ verified: boolean }> {
    const withCheck = (settings: LoadedSettings['settings']) => {
        const marked = withFamilyChecks(settings, input.check.checkedAt);
        return {
            ...marked,
            familyChecks: { ...marked.familyChecks, [input.groupId]: input.check },
        };
    };
    if (!input.keys) {
        await saveSettings(queryClient ?? boundQueryClient, userId, withCheck);
        return { verified: false };
    }
    const keys = input.keys;
    const contactId = input.member.userId;
    await withGuardLock(userId, async () => {
        const loaded = await loadSettingsNow(userId);
        const before = pinOf(loaded.settings.contacts, contactId)?.pin ?? null;
        const { entry } = await guardFor(userId, contactId, before, loaded.version);
        // Decided over this very entry, or not at all: a Continue or a check since is its own act.
        if ((entry?.revision ?? 0) !== (input.decidedOver?.revision ?? 0))
            throw new TrustMovedError();
        const kept = { ...before } as Partial<Pin>;
        delete kept.trustedVia;
        delete kept.trustedViaFamily;
        const target = {
            ...kept,
            userId: contactId,
            email: before?.email ?? input.member.email,
            name: before?.name ?? input.member.name,
            ...keys,
            pinnedAt: new Date().toISOString(),
            firstSeen: before?.firstSeen ?? 'family',
        } as Pin;
        await commitTrust(queryClient, userId, contactId, entry, target, async (settings) =>
            withCheck(await withPinIf(settings, target, before, { verify: true })),
        );
    });
    clearChange(userId, contactId);
    return { verified: true };
}

/*
 * Keys as a key change's work names them, which is without the link of the person's own upgrade:
 * with that link, for anybody they don't simply fit as they are (a pin with other keys, one from
 * before post-quantum keys, or none where this device's guard has other ones). The server ends the
 * share of whoever a key change leaves out, so nobody is, for a link it didn't bring. A link is
 * asked for once a person, and only about somebody the server knows this account shares with. A
 * server that can't be asked is no answer: that throws, and the key change stops with nothing sent.
 * Nor is a reply with a link in it that can't be read (readableLinks): nothing is picked out of one.
 */
async function withUpgrade(userId: string, contactId: string, served: Served): Promise<Served> {
    const asked = `${userId}/${contactId.toLowerCase()}/${served.keyVersion}`;
    const known = upgradesAsked.get(asked);
    let upgrade = known?.upgrade;
    if (!known || Date.now() >= known.until) {
        const { links } = await authClient.contactSuccession(contactId, 1);
        if (!readableLinks(links)) throw new Error('HushOS couldn’t check this right now.');
        // There is only ever one. Whether it leads to the served keys, the pin's own check says.
        upgrade = links.find((link) => link.kind === 'upgrade');
        const until = upgrade ? Infinity : Date.now() + NO_UPGRADE_LASTS_MS;
        upgradesAsked.set(asked, { upgrade, until });
    }
    return upgrade ? { ...served, upgrade } : served;
}

/*
 * The keys a share to a pinned contact is sealed to: behind the share dialog
 * (`follow`, the person's act, which follows a signed succession), and when
 * the server, not the person, names the grantee, on rotation and when
 * re-sealing older shares. The served keys must be the pinned ones, the pin
 * must agree with this device's guard, and a pin from before post-quantum
 * keys becomes first-seen first. Anything else shares nothing: a change is
 * the notice, and a guard that cannot be read or written stops it.
 */
export async function trustGrantee(
    userId: string,
    granteeUserId: string,
    served: Served,
    { follow = false, sealUnsaved = false }: { follow?: boolean; sealUnsaved?: boolean } = {},
): Promise<TrustedGrantee> {
    const decide = async (settings: SettingsReader): Promise<TrustedGrantee> => {
        const look = (keys: Served) =>
            stand(userId, granteeUserId, keys, { act: true, follow, sealUnsaved }, settings);
        let standing = await look(served);
        if (
            standing.kind !== 'ok' &&
            standing.kind !== 'new' &&
            served.identityVersion === 3 &&
            !served.upgrade
        )
            standing = await look(await withUpgrade(userId, granteeUserId, served));
        if (standing.kind === 'new' || (standing.kind === 'changed' && standing.pin === null))
            throw new GranteeRefusedError('Add them to Contacts first.');
        if (standing.kind === 'not-upgraded')
            throw new GranteeRefusedError(notUpgradedWords(standing.pin.name));
        if (standing.kind === 'succession')
            throw new GranteeRefusedError(
                `${firstNameOf(standing.pin.name)}’s account changed. Share with them again.`,
            );
        if (standing.kind === 'changed') {
            const pin = standing.pin!;
            noteChange(userId, { contactId: pin.userId, name: pin.name, email: pin.email });
            throw new AccountChangedError(pin.userId, pin.name);
        }
        // comparePin said `same` (or the pin followed to them): the served ML-KEM key is the one
        // the version 3 pin's digest names.
        if (!served.kemPublicKey)
            throw new GranteeRefusedError(notUpgradedWords(standing.pin.name));
        return {
            keyVersion: standing.pin.keyVersion ?? served.keyVersion,
            encryptionPublicKey: standing.pin.encryptionPublicKey,
            kemPublicKey: served.kemPublicKey,
        };
    };
    return withGuardLock(userId, () => decidedAgain(userId, decide));
}

/* Behind the share dialog: the pinned contact's served identity, checked against the pin. */
export async function granteeKeys(userId: string, pin: Pin) {
    const { contact } = await authClient.lookupContact(pin.email);
    if (contact.userId.toLowerCase() !== pin.userId.toLowerCase())
        throw new Error('That address now belongs to a different account.');
    // Every guard write moves this revision: one during the check (a legacy pin made first-seen,
    // a succession followed, a first guard entry) is a change in trust the caller refreshes for.
    const before = guardRevision();
    const keys = await trustGrantee(userId, pin.userId, contact, { follow: true });
    return { userId: pin.userId, ...keys, trustChanged: guardRevision() !== before };
}

/*
 * Where each contact stands on this device, from the settings and the guard
 * alone (no lookup): Verified only for a verified pin that agrees with the
 * guard (a check made on another device over the same keys counts); a pin
 * that disagrees with it is an account changed. A guard that cannot be read
 * fails the whole query: nothing is shown as verified then.
 */
export async function contactStandings(userId: string) {
    // Judged only from pins and entries read under the lock, acts left pending settled first.
    const { contacts, entries } = await guardedView(userId);
    const out = new Map<string, { verified: boolean; changed: boolean }>();
    for (const pin of Object.values(contacts)) {
        const held = await agreement(entries.get(pin.userId.toLowerCase()) ?? null, pin);
        const trust = await pinTrust(pin);
        out.set(pin.userId.toLowerCase(), {
            verified: held !== 'changed' && trust === 'verified',
            changed: held === 'changed',
        });
    }
    return out;
}
export const contactStandingsQueryOptions = (userId: string, settingsAt: number) =>
    queryOptions({
        queryKey: ['contacts', 'standing', userId, settingsAt, guardWrites],
        queryFn: () => contactStandings(userId),
        staleTime: Infinity,
        retry: false,
    });

/*
 * Where this device stands with someone the share sheet lists, from the keys
 * the server serves them now: the share sheet is one of the places a change is
 * met (2.4). Nothing is written here; sharing or Review does that.
 */
export async function shareeStanding(userId: string, pin: Pin): Promise<'ok' | 'changed'> {
    const { contact } = await authClient.lookupContact(pin.email);
    if (contact.userId.toLowerCase() !== pin.userId.toLowerCase()) return 'changed';
    const standing = await withGuardLock(userId, () =>
        stand(userId, pin.userId, contact, { act: false, follow: false }),
    );
    if (standing.kind !== 'changed') return 'ok';
    noteChange(userId, { contactId: pin.userId, name: pin.name, email: pin.email });
    return 'changed';
}

/*
 * Removing forgets the pin in the settings and records the removal there
 * (2.8), so no device adds them back on its own when they share something:
 * it waits until the person opens it, which adds them again on purpose.
 * This device's guard keeps what it saw.
 */
export async function removeContact(queryClient: QueryClient, userId: string, contactId: string) {
    const saved = await saveSettings(queryClient, userId, (settings) =>
        settingsWithoutContact(settings, contactId, new Date().toISOString()),
    );
    clearChange(userId, contactId);
    return saved;
}

/* The app's query client, so pins updated behind the share dialog reach the contacts page too. */
let boundQueryClient: QueryClient | undefined;
export function bindContactsToQueries(client: QueryClient) {
    boundQueryClient = client;
}

/* A share whose granter cannot be pinned yet: shown calmly, with why, never as broken. */
export class UnverifiedGranterError extends Error {
    override name = 'UnverifiedGranterError';
}
/*
 * A share that opens only when the person opens it (6.4, 2.3): from someone
 * this device has not pinned, or whose signed succession it has not followed.
 * Listing what was shared never pins anyone or follows anything.
 */
export class GranterWaitingError extends Error {
    override name = 'GranterWaitingError';
}

/*
 * Which keys to open a share with (6.4). From someone pinned, the pinned
 * keys, only when the server serves those same keys or a signed succession
 * from them leads to them, and the pin agrees with this device's guard (a
 * pin that came with the settings, with no guard entry here yet, is
 * remembered in the guard first, or nothing opens). Anything else waits for
 * the person: "Maya's account changed", Review.
 *
 * Listing what was shared opens it: from someone this account has never had
 * as a contact, the keys the share came with are pinned first-seen and it
 * opens. That is first use, and the server could make a share look as if
 * anyone sent it (docs/optional-verification.md 4.1). Two things wait for the
 * person's own open (`explicit`): following a signed succession (2.3), and
 * adding back someone this account removed (the settings record it) or this
 * device has acted on before (its guard holds them, their pin gone), so a
 * removal sticks.
 */
const removedWords = (first: string) => `You removed ${first}. Open this to add them again.`;

type Granter = { id: string; name: string; email: string } & Served;

/*
 * The people of one listing, each decided on their own, over a settings read taken under the
 * account's lock and so after the listing they came with. One read, and one turn of the lock, serve
 * everybody who needs nothing saved. Whatever may have changed the settings (a pin saved for one of
 * them, another tab, a lock) moves `settingsGeneration` and ends the turn: the next of them is
 * decided in a new one on a read of its own, and whoever waits for the lock goes first, so a listing
 * with many new people keeps no family's check and no other tab waiting for all of their saves.
 * Nothing is opened in here for the same reason.
 */
export async function trustGranters(
    asked: { granter: Granter; explicit: boolean }[],
): Promise<({ keys: TrustedGranter } | { error: unknown })[]> {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId) throw new Error('Unlock your account first.');
    const answers: ({ keys: TrustedGranter } | { error: unknown })[] = [];
    const turn = async () => {
        const generation = settingsGeneration;
        let read: LoadedSettings | undefined;
        const settings = async () => {
            // Never a copy older than this browser has seen, as for the shared one (readSettings):
            // another tab saved since, and its message isn't in yet, or a save here met what another
            // device had saved and is decided again.
            if (read && (await settingsSeen(userId)) > read.version) read = undefined;
            return (read ??= await loadSettingsNow(userId));
        };
        while (answers.length < asked.length && settingsGeneration === generation) {
            const { granter, explicit } = asked[answers.length]!;
            answers.push(
                await decidedAgain(
                    userId,
                    (current) => granterKeys(userId, granter, explicit, current),
                    settings,
                ).then(
                    (keys) => ({ keys }),
                    (error: unknown) => ({ error }),
                ),
            );
        }
    };
    while (answers.length < asked.length) await withGuardLock(userId, turn);
    return answers;
}

async function granterKeys(
    userId: string,
    granter: Granter,
    explicit: boolean,
    settings: SettingsReader,
): Promise<TrustedGranter> {
    const first = firstNameOf(granter.name);
    // Every open remembers the pin it uses in the guard; only the person's own open follows.
    let standing = await stand(
        userId,
        granter.id,
        granter,
        { act: true, follow: explicit },
        settings,
    );
    if (standing.kind === 'new' && !explicit && (standing.removed || standing.entry))
        throw new GranterWaitingError(
            standing.removed ? removedWords(first) : `Open this to add ${first} to your contacts.`,
        );
    if (standing.kind === 'succession')
        throw new GranterWaitingError(`${first} updated their account. Open this to carry on.`);
    if (standing.kind === 'new') {
        if (!(await keysHold(granter.id, granter)))
            throw new UnverifiedGranterError(
                `${first} needs to sign in to HushOS once more before this opens.`,
            );
        const fresh: Pin = {
            userId: granter.id,
            email: granter.email,
            name: granter.name,
            ...(await pinOfServed(
                {
                    ...granter,
                    mlDsaPublicKey: granter.mlDsaPublicKey!,
                    kemPublicKey: granter.kemPublicKey!,
                },
                'seen',
            )),
            pinnedAt: new Date().toISOString(),
            firstSeen: 'shared-with-me',
        };
        try {
            // Over nobody: a pin another device saved meanwhile is kept, or decided again.
            // Listing never undoes a removal: one recorded on any attempt of this save
            // (another device added and removed them meanwhile) stops the add, and the
            // share waits for the person's Open, the only act that clears it.
            const { pin, entry } = await commitTrust(
                boundQueryClient,
                userId,
                granter.id,
                standing.entry,
                fresh,
                (settings) => {
                    if (!explicit && contactRemoved(settings, granter.id))
                        throw new GranterWaitingError(removedWords(first));
                    return withPinIf(settings, fresh, null);
                },
            );
            standing = { kind: 'ok', pin, entry, followed: false };
        } catch (error) {
            if (error instanceof Error && error.message === CONTACTS_FULL)
                throw new UnverifiedGranterError(CONTACTS_FULL);
            throw error;
        }
    }
    if (standing.kind === 'not-upgraded')
        throw new UnverifiedGranterError(
            `${firstNameOf(standing.pin.name)} needs to sign in to HushOS once more before this opens.`,
        );
    if (standing.kind !== 'ok') {
        const name = standing.pin?.name ?? granter.name;
        noteChange(userId, {
            contactId: granter.id,
            name,
            email: standing.pin?.email ?? granter.email,
        });
        throw new AccountChangedError(granter.id, name);
    }
    // Both halves of the share's signature: the pinned Ed25519 key, and the served ML-DSA
    // key whose digest the pin holds.
    const pin = standing.pin;
    const keys = await granterKeysOf(pin, granter);
    if (!keys) {
        noteChange(userId, { contactId: granter.id, name: pin.name, email: pin.email });
        throw new AccountChangedError(granter.id, pin.name);
    }
    return {
        ...keys,
        // Keys the pin followed a succession from open nothing: a share sealed under one waits.
        ...(pin.previousSigningKeys?.length ? { replaced: { name: pin.name } } : {}),
    };
}

/*
 * Who may have written what Drive lists, beside this account: every contact
 * pinned, verified or first-seen, with the keys their pin followed a
 * succession from, as this device's guard allows (2.8): a settings pin that
 * disagrees with the guard vouches for nothing, and the keys the guard holds
 * stand in for it, never verified. Pins and entries are read under the
 * account's lock, with acts left pending settled and pins the guard holds
 * nothing for written to it first (guardedView). A guard that cannot be read
 * or written fails the set, so every item reads Couldn't check rather than as
 * anyone's.
 *
 * One settings read: the one under the lock, which the settings query then
 * holds, so the set is kept with it and with the guard's writes, and a
 * listing does not fetch them again. Callers that ask while it is worked out
 * share it.
 */
const signersCache = new WeakMap<
    object,
    { generation: number; writes: number; signers: Promise<DriveSigners> }
>();
let signersLoading:
    | { userId: string; generation: number; writes: number; signers: Promise<DriveSigners> }
    | undefined;
/* How many times a trust set superseded while it was worked out is worked out again before it fails. */
const SIGNERS_TRIES = 3;
export async function trustedSigners(userId: string) {
    const current = heldSettings(userId);
    const held = current && signersCache.get(current.settings);
    if (held && held.generation === settingsGeneration && held.writes === guardWrites)
        return held.signers;
    const loading = signersLoading;
    if (
        loading?.userId === userId &&
        loading.generation === settingsGeneration &&
        loading.writes === guardWrites
    )
        return loading.signers;
    const signers = (async () => {
        for (let attempt = 1; ; attempt++) {
            const changes = settingsChanges;
            // Judged only from pins and entries read under the lock, acts left pending settled first.
            const { loaded, contacts, entries } = await guardedView(userId);
            // What the read's own guard writes moved is counted in, never taken for news.
            const generation = settingsGeneration;
            const writes = guardWrites;
            const effective: Record<string, Pin> = {};
            for (const [key, pin] of Object.entries(contacts)) {
                const entry = entries.get(pin.userId.toLowerCase()) ?? null;
                if ((await agreement(entry, pin)) !== 'changed')
                    // What this device noted holds beside a copy of the settings without it.
                    effective[key] = {
                        ...pin,
                        onlyVersion2: allOnlyVersion2(pin.onlyVersion2, entry?.onlyVersion2),
                    };
                else if (entry)
                    effective[key] = {
                        userId: pin.userId,
                        email: pin.email,
                        name: pin.name,
                        pinnedAt: pin.pinnedAt,
                        keyVersion: entry.keyVersion,
                        encryptionPublicKey: entry.encryptionPublicKey,
                        signingPublicKey: entry.signingPublicKey,
                        mlDsaPublicKeyHash: entry.mlDsaPublicKeyHash,
                        kemPublicKeyHash: entry.kemPublicKeyHash,
                        fingerprint: '',
                        previousSigningKeys: entry.previousSigningKeys,
                        onlyVersion2: entry.onlyVersion2,
                    };
            }
            // Worked out before it is judged, and handed out with nothing left to wait for.
            const set = await signersFromPins(effective);
            // A settings save (a removal among them), another tab's guard move or save, a guard write
            // or a lock since the read began: what was read may be older than what is stored now,
            // and is neither used nor published over it. Worked out again; failing that, nothing is
            // checked against a guess.
            const published =
                changes === settingsChanges &&
                generation === settingsGeneration &&
                writes === guardWrites
                    ? holdSettings(userId, loaded)
                    : null;
            if (!published) {
                if (attempt < SIGNERS_TRIES) continue;
                throw new Error('HushOS couldn’t load the people you trust. Try again.');
            }
            signersCache.set(published.settings, {
                generation,
                writes,
                signers: Promise.resolve(set),
            });
            return set;
        }
    })();
    const record = { userId, generation: settingsGeneration, writes: guardWrites, signers };
    signersLoading = record;
    const done = () => {
        if (signersLoading === record) signersLoading = undefined;
    };
    signers.then(done, done);
    return signers;
}

/* The settings the query layer holds now, while they are fresh: what the trust set was worked out from. */
function heldSettings(userId: string): LoadedSettings | undefined {
    const state = boundQueryClient?.getQueryState<LoadedSettings>(contactKeys.settings(userId));
    if (!state?.data || state.isInvalidated) return undefined;
    return Date.now() - state.dataUpdatedAt < SETTINGS_STALE_MS ? state.data : undefined;
}
/*
 * A read made under the lock, handed to the settings query, so its readers don't fetch them again;
 * what it holds after. Null when the query already holds later settings (a save landed since).
 */
function holdSettings(userId: string, loaded: LoadedSettings): LoadedSettings | null {
    if (!boundQueryClient) return loaded;
    const key = contactKeys.settings(userId);
    const held = boundQueryClient.getQueryData<LoadedSettings>(key);
    if (held && held.version > loaded.version) return null;
    boundQueryClient.setQueryData(key, loaded);
    return boundQueryClient.getQueryData<LoadedSettings>(key) ?? loaded;
}

/* The settings as the query layer holds them, so a listing does not open them again. */
function cachedSettings(userId: string) {
    return boundQueryClient
        ? boundQueryClient.fetchQuery(settingsQueryOptions(userId))
        : loadSettings(userId);
}

/*
 * Whether this person vouched for a family (docs/optional-verification.md
 * 3.4, 7.2: a check record, or a pin from before first use), from the
 * settings as cached: what its folders' verdicts say of members' work (2.6).
 */
export async function familyCheckedOnAccount(userId: string, groupId: string) {
    return familyChecked((await cachedSettings(userId)).settings, groupId);
}

/*
 * This person's pins, as family folder verdicts take them (lib/groups/writers.ts).
 * The same object while the settings do not change, so what is built from it can be
 * kept until they do.
 */
export async function contactPins(userId: string) {
    return (await cachedSettings(userId)).settings.contacts;
}

/*
 * The keys each owed re-seal was asked for when a pass last read it (resealPending), by account
 * and lowercased contact id: a pass acknowledges only that request (resealedTo), never one a
 * Continue or a check made since over other keys, which it never sealed to.
 */
const resealRead = new Map<string, Map<string, string | null>>();

/* Grantees whose pin followed a succession: what was shared with them waits to be sealed again. */
export async function resealPending(userId: string) {
    const { settings } = await loadSettings(userId);
    const owed = Object.values(settings.contacts).filter((pin) => pin.resealShares);
    const read = new Map<string, string | null>();
    for (const pin of owed) read.set(pin.userId.toLowerCase(), await keyCommitment(pin));
    resealRead.set(userId, read);
    return owed.map((pin) => pin.userId);
}
export async function resealAll(userId: string) {
    return Boolean((await loadSettings(userId)).settings.resealOwnShares);
}
export async function resealedAll(userId: string) {
    await saveSettings(boundQueryClient, userId, (settings) => {
        delete settings.resealOwnShares;
        return settings;
    });
}
export async function resealedTo(userId: string, granteeUserIds: string[]) {
    const read = resealRead.get(userId);
    await saveSettings(boundQueryClient, userId, async (settings) => {
        for (const id of granteeUserIds) {
            const pin = settings.contacts[id];
            // Only the request the pass read: a pin moved to other keys since still owes its re-seal.
            if (!pin || !read?.has(id.toLowerCase())) continue;
            if ((await keyCommitment(pin)) === read.get(id.toLowerCase())) delete pin.resealShares;
        }
        return settings;
    });
}

/*
 * The sharing ledger (see SharingLedger in @hushos/drive/client), kept in the
 * settings document so every device of the person reads the same one.
 */
function ledgerOf(settings: LoadedSettings['settings']) {
    settings.sharing ??= { shares: {}, links: {} };
    return settings.sharing;
}
export function sharingLedger(userId: () => string | null): SharingLedger {
    const save = (change: (ledger: NonNullable<Settings['sharing']>) => void) => {
        const id = userId();
        if (!id) throw new Error('Unlock your account first.');
        return saveSettings(boundQueryClient, id, (settings) => {
            change(ledgerOf(settings));
            return settings;
        }).then(() => undefined);
    };
    return {
        async read({ fresh = false } = {}) {
            const id = userId();
            if (!id) return { shares: {}, links: {} };
            const { settings } = await (fresh ? loadSettingsNow(id) : loadSettings(id));
            return settings.sharing ?? { shares: {}, links: {} };
        },
        addShare: (nodeId, granteeUserId) =>
            save((ledger) => {
                const people = (ledger.shares[nodeId] ??= []);
                if (!people.includes(granteeUserId)) people.push(granteeUserId);
            }),
        removeShare: (nodeId, granteeUserId) =>
            save((ledger) => {
                const people = (ledger.shares[nodeId] ?? []).filter((id) => id !== granteeUserId);
                if (people.length) ledger.shares[nodeId] = people;
                else delete ledger.shares[nodeId];
            }),
        addLink: (linkId, nodeId) =>
            save((ledger) => {
                ledger.links[linkId] = nodeId;
            }),
        removeLink: (linkId) =>
            save((ledger) => {
                delete ledger.links[linkId];
            }),
    };
}
