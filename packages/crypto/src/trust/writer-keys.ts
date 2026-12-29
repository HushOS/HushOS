import { linkEnds, readableLinks } from '../account/identity-links';
import { verifyLink, type MemberLink } from '../account/identity-v3';
import type { TrustedWriter } from '../drive/signed-records';
import { MAX_SUCCESSION_LINKS } from '../groups/succession-path';
import { digestHex } from '../primitives/fingerprint';
import { isMlDsa87PublicKey } from '../primitives/identity-signatures';
import { decode } from '../primitives/keys';
import { keysAt, servedKeyDigest, type ReplacedKeys } from './pins';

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

/*
 * The Ed25519 keys among `pairs` that never signed version 1: somebody's first keys, made for a version 3 identity,
 * and those made to replace a version 3 identity's. An upgrade keeps the Ed25519 key it had, and is always a later
 * version, so such a key may have signed version 1 before it.
 */
export function onlyVersion2({ current, retired }: SignerPairs) {
    const all = [...retired, ...(current ? [current] : [])];
    return all
        .filter(
            ({ keyVersion, signingPublicKey }) =>
                keyVersion === 1 ||
                all.some(
                    (before) =>
                        before.keyVersion === keyVersion - 1 &&
                        before.signingPublicKey !== signingPublicKey,
                ),
        )
        .map(({ signingPublicKey }) => signingPublicKey);
}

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
