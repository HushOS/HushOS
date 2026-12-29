import { bytesOf, digestOf, integer, uuid } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import {
    checkLatticePair,
    digestBase64url,
    digestHex,
    fingerprint,
    hexBytes,
    keyDigest,
    publicKeyBytes,
} from '../primitives/fingerprint';
import { SIZES } from '../primitives/sizes';
import type { Settings } from './contacts';

/*
 * The rules a device applies to the pins and settings the server hands back.
 * Web Crypto only, so the main thread can apply them without libsodium.
 */

/*
 * Whether a pin stands for a words check over the keys it holds: a version 3
 * pin (docs/identity-pq-design.md), carrying the X25519 and Ed25519 keys, the
 * digests of the ML-DSA and ML-KEM keys, and the version 3 fingerprint over
 * all four. Pins made before (version 2, over X25519 and Ed25519 alone, or
 * made automatically) trust nothing until the two people compare words again,
 * whatever the server serves for that contact.
 */
export async function pinVerified(pin: {
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKeyHash?: string | null;
    kemPublicKeyHash?: string | null;
    fingerprint: string;
}) {
    if (!pin.signingPublicKey || !pin.mlDsaPublicKeyHash || !pin.kemPublicKeyHash) return false;
    try {
        const print = await fingerprint(
            canonicalKey(pin.encryptionPublicKey),
            canonicalKey(pin.signingPublicKey),
            hexBytes(pin.mlDsaPublicKeyHash),
            hexBytes(pin.kemPublicKeyHash),
        );
        return print === pin.fingerprint;
    } catch {
        return false;
    }
}

/*
 * The key fields of a contact pin, as every rule below reads them. A pin
 * comes out of the settings document, so any field may be missing or of
 * another type; every rule treats that as not holding.
 */
export type PinKeys = {
    keyVersion?: number | null;
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKeyHash?: string | null;
    kemPublicKeyHash?: string | null;
    fingerprint: string;
};

/*
 * The key commitment (docs/optional-verification.md 1): the version 3
 * fingerprint over a pin's four keys, whether or not anyone compared it. It is
 * how two pins, a pin and a guard entry, or a pin and a staged admission are
 * compared; the pin's own `fingerprint` never is, since every first-seen pin
 * holds `""` there. Null when a key field is missing or not in canonical form
 * (base64url keys, 64 lowercase hex digests), so a malformed pin matches
 * nothing. The Rust core's `key_commitment` is its twin.
 */
export async function keyCommitment(pin: Omit<PinKeys, 'fingerprint'>) {
    if (!pin.mlDsaPublicKeyHash || !pin.kemPublicKeyHash) return null;
    try {
        return await fingerprint(
            canonicalKey(pin.encryptionPublicKey),
            canonicalKey(pin.signingPublicKey),
            hexBytes(pin.mlDsaPublicKeyHash),
            hexBytes(pin.kemPublicKeyHash),
        );
    } catch {
        return null;
    }
}

/*
 * The key commitment of the four keys a family roster entry names (its
 * lattice keys by their base64url digests), so a pin and an entry compare as
 * two pins do; null for an entry whose digests are malformed.
 */
export async function entryCommitment(entry: {
    keyVersion?: number | null;
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKeyDigest: string;
    kemPublicKeyDigest: string;
}) {
    let mlDsaPublicKeyHash: string;
    let kemPublicKeyHash: string;
    try {
        mlDsaPublicKeyHash = digestHex(entry.mlDsaPublicKeyDigest);
        kemPublicKeyHash = digestHex(entry.kemPublicKeyDigest);
    } catch {
        return null;
    }
    return keyCommitment({
        keyVersion: entry.keyVersion ?? null,
        encryptionPublicKey: entry.encryptionPublicKey,
        signingPublicKey: entry.signingPublicKey,
        mlDsaPublicKeyHash,
        kemPublicKeyHash,
    });
}

/*
 * An identity somebody had before the one a pin holds, noted when the pin
 * followed them on from it: the two keys they signed with, by the key version
 * they had them under. An upgrade is noted too: the Ed25519 key is the same
 * before and after it, and the version and the ML-DSA key are not.
 */
export type ReplacedKeys = {
    keyVersion: number;
    signingPublicKey: string;
    mlDsaPublicKeyHash: string;
};

/* The noted identities with `more` after them, each once. */
export function withReplacedKeys(
    held: readonly ReplacedKeys[] | undefined,
    ...more: ReplacedKeys[]
): ReplacedKeys[] {
    const all = [...(held ?? [])];
    for (const { keyVersion, signingPublicKey, mlDsaPublicKeyHash } of more)
        if (
            !all.some(
                (one) =>
                    one.keyVersion === keyVersion && one.mlDsaPublicKeyHash === mlDsaPublicKeyHash,
            )
        )
            all.push({ keyVersion, signingPublicKey, mlDsaPublicKeyHash });
    return all;
}

/*
 * The Ed25519 keys among these identities of one person that never signed version 1 (docs/identity-v3-design.md 4):
 * their first keys, made for a version 3 identity, and those made to replace a version 3 identity's. An upgrade keeps
 * the Ed25519 key it had, and is always a later version, so such a key may have signed version 1 before it. Only for
 * identities whose keys statement holds, or that a followed chain passed through: a server could claim the rest.
 */
export function onlyVersion2Keys(
    identities: readonly {
        keyVersion: number;
        signingPublicKey: string;
        mlDsaPublicKey?: string | null;
    }[],
) {
    const larger = identities.filter(({ mlDsaPublicKey }) => {
        try {
            const key = canonicalBytes(mlDsaPublicKey as string);
            return key.length === SIZES.mlDsa[87].publicKey;
        } catch {
            return false;
        }
    });
    return larger
        .filter(
            ({ keyVersion, signingPublicKey }) =>
                keyVersion === 1 ||
                larger.some(
                    (before) =>
                        before.keyVersion === keyVersion - 1 &&
                        before.signingPublicKey !== signingPublicKey,
                ),
        )
        .map(({ signingPublicKey }) => signingPublicKey);
}

/*
 * How many such keys are noted for one person, as many as a chain has links. One past it isn't noted, and what is
 * signed under it in version 1 reads as it does for a key nobody noted. No note is ever dropped for a newer one.
 */
export const ONLY_VERSION_2_MAX = 64;
/*
 * The keys noted for a person with `more` after them, each once, as they are stored: only ever added to, so what two
 * devices noted is joined. It is true of a key for good, whoever has it noted and whatever the pin moves on to.
 */
export const withOnlyVersion2 = (held: unknown, more: unknown = []): string[] =>
    allOnlyVersion2(held, more).slice(0, ONLY_VERSION_2_MAX);
/*
 * All that any of these lists notes, as a check goes by it: the room there is to store them drops none here. The
 * settings may hold anything: what is no key is left out.
 */
export function allOnlyVersion2(...lists: unknown[]): string[] {
    const all: string[] = [];
    for (const key of lists.flatMap((list) => (Array.isArray(list) ? list : []))) {
        try {
            canonicalKey(key);
        } catch {
            continue;
        }
        if (!all.includes(key)) all.push(key);
    }
    return all;
}

/*
 * The keys somebody signed with under exactly `keyVersion`, as this pin knows
 * them, the ML-DSA key by its SHA-256 in base64url; null when the pin doesn't
 * know. That is no verdict on anything signed under that version: it may be
 * from before the pin was made, from a change another app followed without
 * noting the version, or newer than what this device has followed. Two
 * identities under one version, which somebody who started over has, is not
 * knowing either. An app older than this field moves a pin on without noting
 * what it left, so a signature that fails under these keys may still be an
 * earlier identity's: look at the pin's previousSigningKeys before blaming.
 */
export function keysAt(
    pin: {
        keyVersion?: number | null;
        signingPublicKey: string;
        mlDsaPublicKeyHash?: string | null;
        replacedKeys?: readonly ReplacedKeys[];
    },
    keyVersion: number,
) {
    try {
        const [found, another] = [pin, ...(pin.replacedKeys ?? [])].filter(
            (one) => one.keyVersion === keyVersion,
        );
        if (!found?.mlDsaPublicKeyHash || another) return null;
        return {
            signingPublicKey: bytesOf(found.signingPublicKey, 32, 'signing key'),
            mlDsaPublicKeyDigest: digestBase64url(found.mlDsaPublicKeyHash),
        };
    } catch {
        return null;
    }
}

/*
 * What a contact pin stands for (docs/optional-verification.md 2.2), the one
 * rule every client applies, twinned by the Rust core's `pin_trust`:
 * - verified: pinVerified, a words check over its four keys;
 * - seen: a first-seen pin, `fingerprint` exactly `""` with every key field
 *   well formed: the keys this person's devices first saw, which nobody
 *   checked;
 * - legacy: no ML-DSA digest, a pin from before post-quantum identities;
 * - invalid: anything else (a fingerprint over other keys, a malformed key).
 *   Treated as legacy: it can become first-seen again, never verified.
 */
export type PinTrust = 'verified' | 'seen' | 'legacy' | 'invalid';
export async function pinTrust(pin: PinKeys): Promise<PinTrust> {
    if (!pin.mlDsaPublicKeyHash) return 'legacy';
    if (await pinVerified(pin)) return 'verified';
    if (pin.fingerprint === '' && (await keyCommitment(pin)) !== null) return 'seen';
    return 'invalid';
}

/*
 * The key fields of a version 3 pin of keys the server serves: the X25519 and
 * Ed25519 keys, the digests of the ML-DSA and ML-KEM keys, the key version,
 * and the fingerprint: the version 3 one when the two people just compared
 * words (`verified`), `""` for a first-seen pin (`seen`). Refused when the
 * keys would not make a pin of that kind, so nothing malformed is pinned.
 * The Rust core's `pin_of_served` is its twin.
 */
export async function pinKeysOfServed(
    served: {
        keyVersion: number;
        encryptionPublicKey: string;
        signingPublicKey: string;
        mlDsaPublicKey: string;
        kemPublicKey: string;
    },
    form: 'verified' | 'seen',
) {
    let keys;
    try {
        const mlDsa = canonicalBytes(served.mlDsaPublicKey);
        const kem = canonicalBytes(served.kemPublicKey);
        checkLatticePair(mlDsa, kem);
        keys = {
            encryptionPublicKey: served.encryptionPublicKey,
            signingPublicKey: served.signingPublicKey,
            mlDsaPublicKeyHash: await keyDigest(mlDsa),
            kemPublicKeyHash: await keyDigest(kem),
            keyVersion: integer(served.keyVersion, 'key version'),
        };
    } catch {
        throw new CryptoError('Invalid identity key.');
    }
    const commitment = await keyCommitment(keys);
    if (commitment === null) throw new CryptoError('Invalid identity key.');
    return { ...keys, fingerprint: form === 'verified' ? commitment : '' };
}

/*
 * Bytes in canonical base64url, as the Rust core's decode takes them: no padding, no other
 * alphabet, no spare bits set. Anything else throws, so a key written another way is never read as
 * the same key on one client and refused on another.
 */
function canonicalBytes(value: string) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value))
        throw new Error('Invalid key.');
    const bytes = publicKeyBytes(value);
    let again = '';
    for (let at = 0; at < bytes.length; at += 0x8000)
        again += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    again = btoa(again).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    if (again !== value) throw new Error('Invalid key.');
    return bytes;
}

/*
 * SHA-256 (hex) of a public key as the server serves it, or null when it is not canonical
 * base64url: how a pin's digests are compared with served keys, alike in both twins (the Rust
 * core's `digest_of` decodes canonically too).
 */
export async function servedKeyDigest(value: unknown) {
    try {
        return await keyDigest(canonicalBytes(value as string));
    } catch {
        return null;
    }
}

/*
 * A 32-byte key in canonical base64url (no padding, no other alphabet), as every
 * client writes it; anything else throws, so a pin verifies on every client or
 * on none (the Rust core refuses the same encodings).
 */
function canonicalKey(value: string) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value))
        throw new Error('Invalid key.');
    const bytes = publicKeyBytes(value);
    // The last character carries 2 spare bits, which must be zero in the canonical form.
    if (!/[AEIMQUYcgkosw048]$/.test(value) || bytes.length !== 32) throw new Error('Invalid key.');
    return bytes;
}

/*
 * Whether settings the server served are older than this device has seen: an
 * older version, or none at all after one was seen. The server keeps the
 * settings and could otherwise bring back a pin the person replaced or drop
 * one they made.
 */
export function settingsRolledBack(served: number | null, seen: number) {
    return served === null ? seen > 0 : served < seen;
}

/*
 * What the settings document keeps per group (docs/groups-design.md 2.7): the
 * version 1 group key whose words were checked (the ML-DSA key by its
 * SHA-256, base64url, since the document has no room for the key), when, and
 * the marks a server must never take back: the latest roster this person's
 * devices accepted (version and digest), the group key at that point
 * (version and the digest of both halves), and per area the highest
 * workspace key version opened. Every device verifies the roster chain from
 * version 1; the pin is never a starting point, only a mark the served chain
 * must reach (else a rollback) and pass through (else a fork).
 */
export type GroupPin = {
    firstEd25519PublicKey: string;
    firstMlDsaPublicKeyDigest: string;
    checkedAt: string;
    keyVersion: number;
    groupKeyDigest: string;
    rosterVersion: number;
    rosterDigest: string;
    areas: Record<string, number>;
};

/*
 * A group pin as the settings document holds it, or refused: canonical
 * base64url keys and digests, versions from 1 to 2^53 - 1, lowercase area
 * ids, and nothing else. A pin that does not pass is not a pin, and nothing
 * is trusted through it.
 */
/*
 * A check time as pins carry it: the 24 ASCII characters of an ISO 8601 UTC
 * time to the millisecond (`Date.prototype.toISOString`), so every client
 * orders check times alike, byte by byte.
 */
const CHECK_TIME =
    /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
export function checkTime(value: unknown) {
    if (typeof value !== 'string' || !CHECK_TIME.test(value))
        throw new CryptoError('Invalid group pin.');
    return value;
}

export function checkGroupPin(groupId: string, value: unknown): GroupPin {
    uuid(groupId, 'group id');
    if (typeof value !== 'object' || value === null) throw new CryptoError('Invalid group pin.');
    const pin = value as GroupPin;
    checkTime(pin.checkedAt);
    if (typeof pin.areas !== 'object' || pin.areas === null || Array.isArray(pin.areas))
        throw new CryptoError('Invalid group pin.');
    // Every id, then every version: the refusal names the same field whatever order the keys are
    // in (the Rust core's `group_pin_check` holds the same order).
    for (const workspaceId of Object.keys(pin.areas)) uuid(workspaceId, 'workspace id');
    const areas: Record<string, number> = {};
    for (const [workspaceId, version] of Object.entries(pin.areas))
        areas[workspaceId] = integer(version, 'workspace key version');
    return {
        firstEd25519PublicKey: bytesOf(pin.firstEd25519PublicKey, 32, 'group key'),
        firstMlDsaPublicKeyDigest: digestOf(pin.firstMlDsaPublicKeyDigest, 'key digest'),
        checkedAt: pin.checkedAt,
        keyVersion: integer(pin.keyVersion, 'group key version'),
        groupKeyDigest: digestOf(pin.groupKeyDigest, 'key digest'),
        rosterVersion: integer(pin.rosterVersion, 'roster version'),
        rosterDigest: digestOf(pin.rosterDigest, 'roster digest'),
        areas,
    };
}

/*
 * An area this device opened (groupOpenArea's `pinArea`), with the family it
 * was opened under: what mergePin folds in from `opened`. The chain's or the
 * server's list of areas never adds one. `current` and `next` are plain pins,
 * though: areas written into them by hand would only raise an area's mark (and
 * the next acceptance then needs that key version), which is the limit of
 * this rule; the only `next` is an acceptance's `pin`.
 */
export type OpenedArea = { groupId: string; workspaceId: string; version: number };

/*
 * The accepted chain a pin is of: the digest of every roster and of every
 * group key it verified, version 1 first (group-trust.ts, pinHistoryOf). A
 * pin holds digests at its own versions only, so whether an earlier one is of
 * the same family's history is the chain's to say.
 */
export type PinHistory = {
    readonly groupId: string;
    readonly rosterDigests: readonly string[];
    readonly groupKeyDigests: readonly string[];
};

/* What a merge says of a history its pin is not the head of. */
export const NOT_THIS_CHAIN = 'This pin is not of the accepted member list.';

/*
 * `next`, with the opened areas folded in, as it may be saved over `current`
 * (docs/groups-design.md 2.7; apps/web/src/lib/groups/pins.ts settles it):
 * - null when `current` is ahead of it (a later roster or group key), so it
 *   must not be written;
 * - 'conflict' when the two name other first keys, or other rosters or group
 *   keys at one version, or cross (one ahead on its roster version and behind
 *   on its group key version, which no one history holds: roster and key
 *   versions only ever advance together along a chain), or when `current` is
 *   earlier and `history` holds another roster or group key at its versions
 *   (stored by another device or tab since the acceptance read its marks, so
 *   never checked against this chain): never saved over, and acceptance (run
 *   again with that pin as a mark) says what it is.
 * `history` is the chain `next` is the head of; another family's, or one that
 * ends elsewhere, is refused, as is an opened area of another family than
 * `groupId`. Pure: the Rust core's `merge_pin` is its twin.
 */
export function mergePin(
    groupId: string,
    current: GroupPin | null,
    next: GroupPin,
    history: PinHistory,
    opened: readonly OpenedArea[] = [],
): GroupPin | null | 'conflict' {
    if (opened.some((area) => area.groupId !== groupId))
        throw new CryptoError('This folder is not one of this family’s.');
    const { rosterDigests, groupKeyDigests } = history;
    if (
        history.groupId !== groupId ||
        rosterDigests.length !== next.rosterVersion ||
        rosterDigests.at(-1) !== next.rosterDigest ||
        groupKeyDigests.length !== next.keyVersion ||
        groupKeyDigests.at(-1) !== next.groupKeyDigest
    )
        throw new CryptoError(NOT_THIS_CHAIN);
    if (current) {
        if (
            current.firstEd25519PublicKey !== next.firstEd25519PublicKey ||
            current.firstMlDsaPublicKeyDigest !== next.firstMlDsaPublicKeyDigest
        )
            return 'conflict';
        if (
            (current.rosterVersion === next.rosterVersion &&
                current.rosterDigest !== next.rosterDigest) ||
            (current.keyVersion === next.keyVersion &&
                current.groupKeyDigest !== next.groupKeyDigest)
        )
            return 'conflict';
        const rosterAhead = current.rosterVersion > next.rosterVersion;
        const keyAhead = current.keyVersion > next.keyVersion;
        if (
            (rosterAhead && current.keyVersion < next.keyVersion) ||
            (keyAhead && current.rosterVersion < next.rosterVersion)
        )
            return 'conflict';
        if (rosterAhead || keyAhead) return null;
        // Not ahead on either, so `next`'s chain holds a roster and a group key at both versions.
        if (
            rosterDigests[current.rosterVersion - 1] !== current.rosterDigest ||
            groupKeyDigests[current.keyVersion - 1] !== current.groupKeyDigest
        )
            return 'conflict';
    }
    const areas: Record<string, number> = { ...current?.areas };
    for (const [workspaceId, version] of Object.entries(next.areas))
        areas[workspaceId] = Math.max(areas[workspaceId] ?? 0, version);
    for (const { workspaceId, version } of opened)
        areas[workspaceId] = Math.max(areas[workspaceId] ?? 0, version);
    return {
        ...next,
        // The earliest words check stands, whichever side made it.
        checkedAt:
            current && current.checkedAt < next.checkedAt ? current.checkedAt : next.checkedAt,
        areas,
    };
}

/*
 * The family guard after an acceptance, or over a wipe's floor
 * (docs/optional-verification.md 2.8), from the held guard and `pin` with the
 * folders opened on this device (mergePin):
 * - the merged pin, to store, when that records anything new (pinAhead);
 * - null when the guard covers `pin`: the same roster and group key at the
 *   same versions (so the same digests), with areas and a check time at least
 *   as far, so nothing is written and a wipe may drop what `pin` is;
 * - 'ahead' when the guard is past `pin` (a later roster or group key): never
 *   lowered, but no coverage either, since the guard holds digests only at its
 *   own versions and cannot say that `pin` is on its history; a wipe catches
 *   up through acceptance first;
 * - 'conflict' when the two disagree (mergePin's): nothing is written, and a
 *   wipe drops nothing over it.
 * The Rust core's `guard_after` is its twin.
 */
export function guardAfter(
    groupId: string,
    guard: GroupPin | null,
    pin: GroupPin,
    history: PinHistory,
    opened: readonly OpenedArea[] = [],
): GroupPin | null | 'ahead' | 'conflict' {
    const merged = mergePin(groupId, guard, pin, history, opened);
    if (merged === 'conflict') return merged;
    if (merged === null) return 'ahead';
    return pinAhead(guard, merged) ? merged : null;
}

/* Whether saving `next` over `current` records anything new (the core's `pin_ahead`). */
export function pinAhead(current: GroupPin | null, next: GroupPin) {
    if (!current) return true;
    if (next.rosterVersion > current.rosterVersion || next.keyVersion > current.keyVersion)
        return true;
    if (next.checkedAt < current.checkedAt) return true;
    return Object.entries(next.areas).some(
        ([workspaceId, version]) => version > (current.areas[workspaceId] ?? 0),
    );
}

/* What a settings document may hold once sealed (contacts.ts sealSettings). */
export const SETTINGS_MAX_BYTES = 64 * 1024;

/* What adding someone says when the settings have no room for one more pin (docs/optional-verification.md 2.7). */
export const CONTACTS_FULL = 'Your contacts are full. Remove someone you no longer share with.';

const settingsBytes = (settings: Settings) =>
    new TextEncoder().encode(JSON.stringify({ ...settings, version: 2 })).length;

/*
 * The removals a document records (`removedContacts`), oldest first: each a
 * lowercased account id and when it was removed. Anything malformed is left
 * out, so an odd value from another client never stops a save.
 */
function removalsOf(settings: Settings) {
    const removed = settings.removedContacts;
    if (typeof removed !== 'object' || removed === null || Array.isArray(removed)) return [];
    return Object.entries(removed)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/* Whether this account removed `userId` from its contacts and has not added them back. */
export function contactRemoved(settings: Settings, userId: string) {
    return removalsOf(settings).some(([id]) => id === userId.toLowerCase());
}

/* The settings with `userId`'s removal forgotten (they were added back), as a new document. */
export function withoutRemoval<S extends Settings>(settings: S, userId: string): S {
    const id = userId.toLowerCase();
    const kept = removalsOf(settings).filter(([each]) => each !== id);
    const next = { ...settings };
    if (kept.length) next.removedContacts = Object.fromEntries(kept);
    else delete next.removedContacts;
    return next;
}

/*
 * Removals count against the room a document has (docs/optional-verification.md
 * 2.7, 2.8): a document that would not seal with them all is kept by
 * forgetting the oldest removals first, one at a time, until it does. A
 * forgotten removal only means that person's next share is added on its own
 * again on a device that never acted on them; a device whose guard holds
 * them still waits for an Open. A document too large without any removal is
 * returned as it is, for the caller to refuse.
 */
export function settingsThatFit<S extends Settings>(settings: S): S {
    if (settingsBytes(settings) <= SETTINGS_MAX_BYTES) return settings;
    const removals = removalsOf(settings);
    let next = settings;
    while (removals.length && settingsBytes(next) > SETTINGS_MAX_BYTES) {
        removals.shift();
        next = { ...next, removedContacts: Object.fromEntries(removals) };
        if (!removals.length) delete next.removedContacts;
    }
    return next;
}

/*
 * The settings with `pin` written for its person, as a new document: the one
 * given is never changed, so a pin that does not fit leaves nothing behind.
 * Writing a pin forgets that person's removal (they are a contact again).
 * Refused, with CONTACTS_FULL, when the document would no longer seal
 * (SETTINGS_MAX_BYTES, as sealSettings measures it) even with every removal
 * forgotten. A first-seen pin is about 500 bytes, so a document holds roughly
 * a hundred people.
 */
export function settingsWithPin<S extends Settings>(settings: S, pin: S['contacts'][string]): S {
    const next = settingsThatFit(
        withoutRemoval(
            { ...settings, contacts: { ...settings.contacts, [pin.userId]: pin } },
            pin.userId,
        ),
    );
    if (settingsBytes(next) > SETTINGS_MAX_BYTES) throw new CryptoError(CONTACTS_FULL);
    return next;
}

/*
 * The settings with `userId`'s pin removed and the removal recorded, at
 * `at`, so a share from them is never added again on its own (2.8): it waits
 * until the person opens it. A pin is far larger than a removal, so this
 * always fits.
 */
export function settingsWithoutContact<S extends Settings>(
    settings: S,
    userId: string,
    at: string,
): S {
    const id = userId.toLowerCase();
    const contacts = Object.fromEntries(
        Object.entries(settings.contacts).filter(([key]) => key.toLowerCase() !== id),
    ) as S['contacts'];
    const removals = removalsOf(settings).filter(([each]) => each !== id);
    removals.push([id, at]);
    return settingsThatFit({
        ...settings,
        contacts,
        removedContacts: Object.fromEntries(removals),
    });
}

/*
 * What one device keeps per contact, apart from the settings (2.8): the keys
 * it last acted on for them (the inputs of their key commitment, and the key
 * version), the signing keys it saw them replace, whether it saw these keys
 * verified, and a revision that only rises. Never written to the settings,
 * never cleared by anything the server answers.
 */
export type GuardEntry = {
    revision: number;
    keyVersion: number | null;
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKeyHash: string;
    kemPublicKeyHash: string;
    previousSigningKeys: string[];
    verified: boolean;
    /* The keys noted as never having signed version 1 (withOnlyVersion2), for a pin the guard overrules too. */
    onlyVersion2?: string[];
};

/*
 * The guard entry after this device acted on `pin` (adding, sharing,
 * opening, Continue, a check, a followed succession): the pin's keys at the
 * next revision. A signing key the guard held before and the pin does not is
 * kept as replaced; `verified` says whether this device saw these very keys
 * verified, through this pin or before; the notes of both are joined. Refused
 * for a pin that is neither verified nor first-seen, so a guard never holds
 * keys that match nothing.
 */
export async function nextGuardEntry(
    before: GuardEntry | null,
    given: PinKeys & { onlyVersion2?: string[] },
): Promise<GuardEntry> {
    // The caller may change either while a digest is awaited: what is remembered is what was handed in.
    const previous = before && {
        ...before,
        previousSigningKeys: [...before.previousSigningKeys],
    };
    const pin = { ...given };
    const onlyVersion2 = withOnlyVersion2(before?.onlyVersion2, given.onlyVersion2);
    const trust = await pinTrust(pin);
    if (trust !== 'verified' && trust !== 'seen')
        throw new CryptoError('Only a verified or first-seen pin is remembered.');
    const keys = (await keyCommitment(pin))!;
    const same = previous !== null && (await keyCommitment(previous)) === keys;
    const replaced = [...(previous?.previousSigningKeys ?? [])];
    if (
        previous &&
        previous.signingPublicKey !== pin.signingPublicKey &&
        !replaced.includes(previous.signingPublicKey)
    )
        replaced.push(previous.signingPublicKey);
    return {
        revision: (previous?.revision ?? 0) + 1,
        keyVersion: pin.keyVersion ?? null,
        encryptionPublicKey: pin.encryptionPublicKey,
        signingPublicKey: pin.signingPublicKey,
        mlDsaPublicKeyHash: pin.mlDsaPublicKeyHash!,
        kemPublicKeyHash: pin.kemPublicKeyHash!,
        previousSigningKeys: replaced.filter((key) => key !== pin.signingPublicKey),
        verified: trust === 'verified' || (same && previous?.verified === true),
        ...(onlyVersion2.length ? { onlyVersion2 } : {}),
    };
}
