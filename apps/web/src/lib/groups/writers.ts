import type { DriveSigners, GroupWriter } from '@hushos/crypto';
import { allOnlyVersion2, pinTrust } from '@hushos/crypto/pins';
import { signersFromPins, type Pin } from '@hushos/drive/trust';
import type { MemberIdentity } from './api';
import type { GroupContext } from './context';
import { pinsById } from '@/lib/families/family-pin';
import { fetchIdentities } from './sync';

const SERVED_KEYS = [
    'encryptionPublicKey',
    'signingPublicKey',
    'mlDsaPublicKey',
    'kemPublicKey',
] as const;
/*
 * Whether route 6 answered for this member: their identity and its links, or an explicit null,
 * which alone says their account is gone. A field left out or of another type is no answer.
 */
function answersFor({ identity, links }: MemberIdentity) {
    if (identity === null) return true;
    return (
        typeof identity === 'object' &&
        typeof identity.keyVersion === 'number' &&
        SERVED_KEYS.every((key) => typeof identity[key] === 'string') &&
        Array.isArray(links)
    );
}

/*
 * Who may have written what a family folder holds, as group verdicts take
 * them (design 2.8, groupVerify): every entry route 6 serves for the family
 * (their identity and succession links), each with this person's version 3
 * pin of them and where that pin came from, and the personal keys a record
 * the member list does not speak for is checked against. Contacts outside
 * the family come with their personal keys alone.
 *
 * Route 6 failing is not a refusal: the members then go without served keys
 * or links, which the worker reads as "did not load" (a signature none of
 * their known keys holds is `unchecked`, never bad). `loaded` is then false,
 * and nothing is signed by such a check: a key a member has replaced reads as
 * theirs still. The same goes while any member's entry is not an answer
 * (`answersFor`), and that member did not load.
 *
 * `noted`: this person's own signers (trustedSigners), for the keys this device's guard notes as never
 * having signed version 1: the same key reads the same in My files and in a family.
 */
export async function groupWriters(
    ctx: GroupContext,
    groupId: string,
    contacts: Record<string, Pin>,
    noted: DriveSigners,
): Promise<{ writers: GroupWriter[]; loaded: boolean }> {
    const page = await fetchIdentities(ctx, groupId).catch(() => null);
    const identities = [...(page ?? [])].filter(([, member]) => answersFor(member));
    // Ids compared without case on both sides: the worker finds a writer's roster entry by the
    // lowercased id, so a server serving a member's id in other letters must not lose their pin
    // (and with it the key-conflict warning a planted entry raises).
    // Two pins of one person in different case: the one from this person's own words check wins.
    const pins = pinsById(contacts);
    const chosen = Object.fromEntries([...pins.values()].map((pin) => [pin.userId, pin]));
    const guarded = new Map(
        Object.entries(noted).map(([id, signer]) => [id.toLowerCase(), signer.onlyVersion2]),
    );
    const personal = new Map(
        Object.entries(await signersFromPins(chosen)).map(([id, signer]) => {
            const onlyVersion2 = allOnlyVersion2(
                signer.onlyVersion2,
                guarded.get(id.toLowerCase()),
            );
            return [
                id.toLowerCase(),
                { ...signer, ...(onlyVersion2.length ? { onlyVersion2 } : {}) },
            ];
        }),
    );
    const out = new Map<string, GroupWriter>();
    const pinOf = async (userId: string): Promise<GroupWriter['pinned']> => {
        const pin = pins.get(userId.toLowerCase());
        if (!pin || !pin.mlDsaPublicKeyHash) return null;
        const trust = await pinTrust(pin);
        if (trust !== 'verified' && trust !== 'seen') return null;
        return {
            keyVersion: pin.keyVersion ?? null,
            encryptionPublicKey: pin.encryptionPublicKey,
            signingPublicKey: pin.signingPublicKey,
            mlDsaPublicKeyHash: pin.mlDsaPublicKeyHash,
            // Explicitly null for a pin from this person's own words check: the worker reads a
            // missing origin as no verdict at all (a caller must not drop it). A first-seen pin
            // (let in without words, 3.2) is no check of this person's own: it goes as the
            // family's word, so keys the member list puts in its place are a key conflict, and
            // what agrees with it reads as the family's word does (verified by a family this
            // person checked or made, `seen` in one taken on first use, asFirstUse), never as
            // this person's own check.
            trustedVia: trust === 'seen' ? groupId : (pin.trustedVia ?? null),
        };
    };
    for (const [userId, member] of identities)
        out.set(userId.toLowerCase(), {
            userId,
            pinned: await pinOf(userId),
            served: member.identity
                ? {
                      keyVersion: member.identity.keyVersion,
                      encryptionPublicKey: member.identity.encryptionPublicKey,
                      signingPublicKey: member.identity.signingPublicKey,
                      mlDsaPublicKey: member.identity.mlDsaPublicKey,
                      kemPublicKey: member.identity.kemPublicKey,
                      keysSignature: member.identity.keysSignature,
                  }
                : null,
            links: member.identity ? member.links : null,
            // Read afresh each time and kept nowhere: a server that said so wrongly is right next time.
            gone: member.identity === null,
            personal: personal.get(userId.toLowerCase()) ?? null,
        });
    for (const [userId, signer] of personal)
        if (!out.has(userId))
            out.set(userId.toLowerCase(), {
                userId,
                pinned: await pinOf(userId),
                served: null,
                links: null,
                personal: signer,
            });
    return { writers: [...out.values()], loaded: identities.length === page?.size };
}
