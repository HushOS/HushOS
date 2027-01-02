import { linkEnds, readableLinks } from '../account/identity-links';
import { verifyLink, type MemberLink } from '../account/identity-v3';
import type { TrustedWriter } from '../drive/signed-records';
import { MAX_SUCCESSION_LINKS } from '../groups/succession-path';
import { digestHex } from '../primitives/fingerprint';
import { isMlDsa87PublicKey } from '../primitives/identity-signatures';
import { decode, encode } from '../primitives/keys';
import type { Writer } from '../primitives/signature-batch';
import type { TrustedSigner } from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import { keysAt, onlyVersion2Keys, servedKeyDigest, type ReplacedKeys } from './pins';

/*
 * The pairs of keys a contact signs version 2 statements with (docs/identity-v3-design.md 4). A pin holds an
 * ML-DSA key by its digest alone, so the key itself comes from the server, which decides nothing by that: a key
 * counts only where its digest is the pin's, or where a link signed by the pin's keys leads to it or comes from it.
 */

/* What a pin says of its contact's keys. */
export type SignerPin = {
    keyVersion?: number | null;
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKeyHash?: string | null;
    replacedKeys?: readonly ReplacedKeys[];
};
/* What the server says of somebody a record names (`POST /drive/workspaces/:id/writers`). */
export type ServedWriter = {
    id: string;
    mlDsaPublicKey: string | null;
    links: readonly MemberLink[];
};
/* One identity's signing keys, under its own key version. Always a version 3 identity's: no other signs version 2. */
export type SignerPair = { keyVersion: number; signingPublicKey: string; mlDsaPublicKey: string };
/* `current` null: the pin's present keys sign version 1 alone, or the server didn't bring the ML-DSA key. */
export type SignerPairs = { current: SignerPair | null; retired: SignerPair[] };

/*
 * - the pin's own identities, the present and the replaced ones, each under the version the pin has it by;
 * - the identity the pin's keys were upgraded to, before the pin has followed: a link both identities signed;
 * - those before the present one that the pin never knew, along replacements that lead to it.
 * A pair the pin can't place, or the server didn't bring, is left out: what names it is unchecked, and nobody's
 * fault. A link that leads anywhere else changes nothing, for reading never moves a pin, up or down.
 */
export async function pairsOf(
    userId: string,
    pinned: SignerPin,
    served: ServedWriter,
): Promise<SignerPairs> {
    const pin = { ...pinned, replacedKeys: pinned.replacedKeys?.map((one) => ({ ...one })) };
    const { mlDsaPublicKey } = served;
    const links =
        readableLinks(served.links) && served.links.length <= MAX_SUCCESSION_LINKS
            ? served.links.map((link) => ({ ...link }))
            : [];
    const steps = links.map((link) => ({ link, ...linkEnds(link) }));
    const byDigest = new Map<string, string>();
    for (const key of [
        mlDsaPublicKey,
        ...steps.flatMap(({ old, next }) => [old.mlDsaPublicKey, next.mlDsaPublicKey]),
    ])
        if (key && isMlDsa87PublicKey(key)) {
            const digest = await servedKeyDigest(key);
            if (digest) byDigest.set(digest, key);
        }
    /* The pair the pin has under `keyVersion`; null where it can't say, or the key isn't here. */
    const pinnedAt = (keyVersion: number): SignerPair | null => {
        const keys = keysAt(pin, keyVersion);
        const key = keys && byDigest.get(digestHex(keys.mlDsaPublicKeyDigest));
        return key
            ? { keyVersion, signingPublicKey: keys.signingPublicKey, mlDsaPublicKey: key }
            : null;
    };
    const known = (pin.replacedKeys ?? []).map((one) => one.keyVersion);
    const current =
        (pin.keyVersion ? pinnedAt(pin.keyVersion) : null) ?? (await upgradeOf(userId, pin, steps));
    const retired = [...new Set(known)]
        .filter((version) => version !== current?.keyVersion)
        .flatMap((version) => pinnedAt(version) ?? []);
    for (let at = current; at;) {
        const { signingPublicKey, mlDsaPublicKey: key, keyVersion } = at;
        at = null;
        for (const { link, old, next } of steps)
            if (
                link.kind === 'replacement' &&
                next.signingPublicKey === signingPublicKey &&
                next.mlDsaPublicKey === key &&
                next.keyVersion === keyVersion &&
                old.keyVersion < keyVersion &&
                (await verifyLink(userId, link, old))
            ) {
                at = {
                    keyVersion: old.keyVersion,
                    signingPublicKey: old.signingPublicKey,
                    mlDsaPublicKey: old.mlDsaPublicKey,
                };
                break;
            }
        // What the pin has under a version stands, whatever a link says of it.
        if (at && !known.includes(at.keyVersion)) retired.push(at);
    }
    return { current, retired };
}

type Step = { link: MemberLink } & ReturnType<typeof linkEnds>;
/* The one identity the pin's keys were upgraded to. An upgrade makes the same keys on every device: two are none. */
async function upgradeOf(userId: string, pin: SignerPin, steps: readonly Step[]) {
    let found: SignerPair | null = null;
    for (const { link, old, next } of steps) {
        if (
            link.kind !== 'upgrade' ||
            old.keyVersion < (pin.keyVersion ?? 1) ||
            old.encryptionPublicKey !== pin.encryptionPublicKey ||
            old.signingPublicKey !== pin.signingPublicKey ||
            (await servedKeyDigest(old.mlDsaPublicKey)) !== pin.mlDsaPublicKeyHash ||
            !(await verifyLink(userId, link, old))
        )
            continue;
        const { keyVersion, signingPublicKey, mlDsaPublicKey } = next;
        if (found && (found.mlDsaPublicKey !== mlDsaPublicKey || found.keyVersion !== keyVersion))
            return null;
        found = { keyVersion, signingPublicKey, mlDsaPublicKey };
    }
    return found;
}

/* The Ed25519 keys among `pairs` that never signed version 1 (onlyVersion2Keys). */
export const onlyVersion2 = ({ current, retired }: SignerPairs) =>
    onlyVersion2Keys([...retired, ...(current ? [current] : [])]);

/* The pairs as a version 2 signature is checked with; null while the present one isn't known. */
export function writerOf(
    userId: string,
    { current, retired }: SignerPairs,
    seen = false,
): TrustedWriter | null {
    const keys = (pair: SignerPair) => ({
        writer: { kind: 'account' as const, userId, keyVersion: pair.keyVersion },
        signingPublicKey: decode(pair.signingPublicKey, 32),
        mlDsaPublicKey: decode(pair.mlDsaPublicKey),
    });
    return (
        current && {
            current: keys(current),
            retired: retired.map(keys),
            ...(seen ? { seen: true } : {}),
        }
    );
}

/*
 * One person's identities as a reader knows them, each under its own key version, whichever version it signs:
 * `mlDsaPublicKey` null where the reader has that key by its digest alone, and nobody brought it. `claimed`: the
 * key version is what others say of them, and no word of their own.
 */
export type IdentityKeys = {
    keyVersion: number;
    signingPublicKey: string;
    mlDsaPublicKey: string | null;
    claimed?: boolean;
};
export type PersonKeys = { current: IdentityKeys; retired: readonly IdentityKeys[] };
/*
 * Whether that this version of theirs signed something rests on what others say. A signature that fails under it is
 * then no sign of a wrong record: they may have signed with other keys, of the version that was really theirs.
 */
export const isClaimed = ({ current, retired }: PersonKeys, keyVersion: number | null) =>
    [current, ...retired].some((keys) => keys.claimed && keys.keyVersion === keyVersion);

/* Those a pin knows, with the pairs `served` lets it tell (pairsOf). Null for a pin without a key version. */
export async function keysOfPin(
    userId: string,
    pinned: SignerPin,
    served: Omit<ServedWriter, 'id'>,
): Promise<PersonKeys | null> {
    const pin = { ...pinned, replacedKeys: pinned.replacedKeys?.map((one) => ({ ...one })) };
    const { current, retired } = await pairsOf(userId, pin, { id: userId, ...served });
    const told = [current, ...retired].map((pair) => pair?.keyVersion);
    const versions = [
        pin.keyVersion ?? 0,
        ...(pin.replacedKeys ?? []).map((one) => one.keyVersion),
    ];
    const others = [...new Set(versions)].flatMap((keyVersion): IdentityKeys[] => {
        const keys = told.includes(keyVersion) ? null : keysAt(pin, keyVersion);
        return keys
            ? [
                  {
                      keyVersion,
                      signingPublicKey: keys.signingPublicKey,
                      mlDsaPublicKey: null,
                  },
              ]
            : [];
    });
    const present = current ?? others.find(({ keyVersion }) => keyVersion === pin.keyVersion);
    return present
        ? { current: present, retired: [...retired, ...others.filter((keys) => keys !== present)] }
        : null;
}

/* The pairs of a person's identities that sign version 2; null while the present one isn't known to. */
export function pairsIn(userId: string, { current, retired }: PersonKeys, seen = false) {
    const pair = (keys: IdentityKeys): SignerPair[] =>
        keys.mlDsaPublicKey && isMlDsa87PublicKey(keys.mlDsaPublicKey)
            ? [{ ...keys, mlDsaPublicKey: keys.mlDsaPublicKey }]
            : [];
    const [present = null] = pair(current);
    return writerOf(userId, { current: present, retired: retired.flatMap(pair) }, seen);
}

/* Keys as they are for a check by the Ed25519 half alone: one that isn't here stands as any, and is never looked at. */
const ANY_LARGER = encode(new Uint8Array(SIZES.mlDsa[87].publicKey));
export const withAnyLarger = ({ current, retired }: PersonKeys): PersonKeys => {
    const whole = (keys: PersonKeys['current']) => ({
        ...keys,
        mlDsaPublicKey: keys.mlDsaPublicKey ?? ANY_LARGER,
    });
    return { current: whole(current), retired: retired.map(whole) };
};

/*
 * The keys a kept version 1 signature is checked with: those of the key version the change names, whichever version
 * that identity is. An upgrade keeps the Ed25519 key, so one from before it is under the present key still. Null where
 * nobody of that version is known.
 */
export function versionOnePair(
    writer: Writer,
    { current, retired }: PersonKeys,
    { seen, onlyVersion2: never }: Pick<TrustedSigner, 'seen' | 'onlyVersion2'> = {},
): TrustedWriter | null {
    if (writer.kind !== 'account') return null;
    const at = [current, ...retired].find((keys) => keys.keyVersion === writer.keyVersion);
    if (!at) return null;
    const pair = (keys: IdentityKeys) => ({
        writer: { ...writer, keyVersion: keys.keyVersion },
        signingPublicKey: decode(keys.signingPublicKey, 32),
        // Version 1 has no such half.
        mlDsaPublicKey: new Uint8Array(),
    });
    const present = at.signingPublicKey === current.signingPublicKey;
    return {
        current: pair(present ? at : current),
        retired: present ? [] : [pair(at)],
        seen,
        onlyVersion2: never,
    };
}
