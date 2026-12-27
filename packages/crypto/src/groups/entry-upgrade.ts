import { readableLinks } from '../account/identity-links';
import { verifyServedIdentity, verifyUpgradeLink, type MemberLink } from '../account/identity-v3';
import { sameKeyDigest } from '../primitives/fingerprint';
import { keyCommitment, servedKeyDigest, type PinKeys } from '../trust/pins';
import type { RosterMember } from './groups';

/*
 * A member list's entry and a contact's pin, one with the keys from before the member's own upgrade
 * and one with those from after it (docs/identity-v3-design.md 3): whether the two are of the same
 * person's keys. The core's twins are `upgraded_from_read` and AreaLedger's `entry_before_upgrade`
 * and `entry_after_upgrade`; the `pins` fuzz kind `entry_upgrade` holds them to one another.
 */

/* What an upgrade's link doesn't name of the keys it replaced, as route 6 serves it beside the link. */
export type UpgradedFrom = { kemPublicKey: string; keysSignature: string };
export type ServedMemberLink = MemberLink & { replaced?: UpgradedFrom | null };

/* None of a reply with a link in it that can't be read (readableLinks): nothing is picked out of one. */
const readable = (links: readonly ServedMemberLink[]): readonly ServedMemberLink[] =>
    readableLinks(links) ? links : [];

/* The ML-KEM key the member's upgrade replaced, and the statement its keys were published with. */
export function upgradedFrom(links: readonly ServedMemberLink[]): UpgradedFrom | null {
    const replaced = readable(links).find((link) => link.kind === 'upgrade')?.replaced;
    return typeof replaced?.kemPublicKey === 'string' && typeof replaced.keysSignature === 'string'
        ? { kemPublicKey: replaced.kemPublicKey, keysSignature: replaced.keysSignature }
        : null;
}

/*
 * Whether an entry names the keys a contact's own upgrade gave them, where the pin still holds the ones
 * it replaced: a manager's device put the list right before this one looked them up. The link leads
 * from the pinned keys to all of the entry's, and is signed with both.
 */
export async function entryAfterUpgrade(
    entry: RosterMember,
    pin: PinKeys,
    links: readonly ServedMemberLink[],
) {
    for (const link of readable(links)) {
        if (link.kind !== 'upgrade') continue;
        const { signingPublicKey, oldMlDsaPublicKey: mlDsaPublicKey } = link;
        const newMlDsa = await servedKeyDigest(link.newMlDsaPublicKey);
        const newKem = await servedKeyDigest(link.newKemPublicKey);
        const oldMlDsa = await servedKeyDigest(mlDsaPublicKey);
        if (
            signingPublicKey === pin.signingPublicKey &&
            link.oldEncryptionPublicKey === pin.encryptionPublicKey &&
            oldMlDsa !== null &&
            oldMlDsa === pin.mlDsaPublicKeyHash &&
            link.newKeyVersion === entry.keyVersion &&
            signingPublicKey === entry.signingPublicKey &&
            link.newEncryptionPublicKey === entry.encryptionPublicKey &&
            sameKeyDigest(newMlDsa, entry.mlDsaPublicKeyDigest) &&
            sameKeyDigest(newKem, entry.kemPublicKeyDigest) &&
            (await verifyUpgradeLink(entry.userId, link, { signingPublicKey, mlDsaPublicKey }))
        )
            return true;
    }
    return false;
}

/*
 * Whether an entry still names the keys a contact's own upgrade replaced, which a manager's device
 * hasn't put right yet: the upgrade's link leads from those to the ones the pin holds (`held`, its
 * key commitment), and is signed with both. It names no ML-KEM key it replaced: that one is theirs by
 * the statement the replaced keys were published with, and without it the entry stays unchecked.
 */
export async function entryBeforeUpgrade(
    entry: RosterMember,
    held: string | null,
    links: readonly ServedMemberLink[],
) {
    const replaced = upgradedFrom(links);
    if (held === null || replaced === null) return false;
    for (const link of readable(links)) {
        if (link.kind !== 'upgrade') continue;
        const { signingPublicKey, oldMlDsaPublicKey: mlDsaPublicKey } = link;
        const upgraded = await keyCommitment({
            encryptionPublicKey: link.newEncryptionPublicKey,
            signingPublicKey,
            mlDsaPublicKeyHash: await servedKeyDigest(link.newMlDsaPublicKey),
            kemPublicKeyHash: await servedKeyDigest(link.newKemPublicKey),
        });
        if (
            link.oldKeyVersion === entry.keyVersion &&
            link.oldEncryptionPublicKey === entry.encryptionPublicKey &&
            signingPublicKey === entry.signingPublicKey &&
            sameKeyDigest(await servedKeyDigest(mlDsaPublicKey), entry.mlDsaPublicKeyDigest) &&
            sameKeyDigest(await servedKeyDigest(replaced.kemPublicKey), entry.kemPublicKeyDigest) &&
            upgraded === held &&
            (await verifyServedIdentity(entry.userId, {
                keyVersion: link.oldKeyVersion,
                encryptionPublicKey: link.oldEncryptionPublicKey,
                signingPublicKey,
                mlDsaPublicKey,
                ...replaced,
            })) &&
            (await verifyUpgradeLink(entry.userId, link, { signingPublicKey, mlDsaPublicKey }))
        )
            return true;
    }
    return false;
}
