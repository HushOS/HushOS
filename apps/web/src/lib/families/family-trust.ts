import type { AdmitInvitation, GroupRole, GroupView, PairCode } from '@hushos/crypto';
import { rosterDigest } from '@hushos/crypto/groups';
import { verifyServedIdentity, verifyUpgradeLink } from '@hushos/crypto/identity-v3';
import {
    entryCommitment,
    keyCommitment,
    pinKeysOfServed,
    pinTrust,
    servedKeyDigest,
} from '@hushos/crypto/pins';
import { sameKeyDigest } from '@hushos/crypto/fingerprint';
import { INVITATION_DAYS } from '@hushos/groups/protocol';
import type { QueryClient } from '@tanstack/react-query';
import {
    addContact,
    contactAt,
    contactGuardEntry,
    contactPins,
    contactStandings,
    continueWith,
    saveFamilyCheck,
    standingWith,
    type Pin,
} from '@/lib/trust/contacts';
import { pinOf } from '@/lib/families/family-pin';
import type { GroupContext } from '@/lib/groups/context';
import { memberJoinCode } from '@/lib/groups/join';
import type { PendingPerson } from '@/lib/families/families';
import type { MemberIdentity } from '@/lib/groups/api';
import { fromBase64url, letIn, listOwnKeys } from '@/lib/groups/outbox';
import { continueFoldIn, NotTheCheckedKeysError, whoComesBack } from '@/lib/groups/removal';
import { fetchIdentities, fetchServed, syncGroup } from '@/lib/groups/sync';

/*
 * Who in a family this person checked, and the acts that change it, for the
 * family page (docs/optional-verification.md 3.2, 3.4, 3.6, 3.8, 6.8 to 6.10).
 * Per viewer, never shared: everything here reads this account's own
 * settings pins and this device's guard, beside the member list this device
 * accepted.
 */

/*
 * How the member list reads a member (3.8): `verified` only when this
 * account's own verified pin of them (never a family's word) agrees with this
 * device's guard and names the very keys of their entry now; `changed` when
 * the pin disagrees with the guard; anything else `not-verified`.
 */
export type MemberStanding = 'verified' | 'not-verified' | 'changed';

export async function memberStandings(
    userId: string,
    view: Pick<GroupView, 'members'>,
    /* Members' identities as route 6 serves them, asked for only where an entry has keys from before an upgrade. */
    identities: () => Promise<ReadonlyMap<string, Pick<MemberIdentity, 'links'>>>,
): Promise<Map<string, MemberStanding>> {
    const [standings, pins] = await Promise.all([contactStandings(userId), contactPins(userId)]);
    const out = new Map<string, MemberStanding>();
    let served: ReturnType<typeof identities> | null = null;
    for (const entry of view.members) {
        if (entry.userId.toLowerCase() === userId.toLowerCase()) continue;
        const pin = pinOf(pins, entry.userId)?.pin ?? null;
        out.set(
            entry.userId,
            await memberStanding(
                entry,
                pin,
                standings.get(entry.userId.toLowerCase()),
                async () => {
                    // No answer leaves only whoever it was asked about unchecked.
                    served ??= identities();
                    return (await served.catch(() => null))?.get(entry.userId)?.links ?? [];
                },
            ),
        );
    }
    return out;
}

/* One member, from their entry, this account's pin of them and its standing on this device. */
export async function memberStanding(
    entry: GroupView['members'][number],
    pin: Pin | null,
    standing: { verified: boolean; changed: boolean } | undefined,
    links: () => Promise<MemberIdentity['links']> = async () => [],
): Promise<MemberStanding> {
    if (standing?.changed) return 'changed';
    if (!pin || !standing?.verified) return 'not-verified';
    if (pin.trustedVia) return 'not-verified';
    if ((await pinTrust(pin)) !== 'verified') return 'not-verified';
    const [held, named] = await Promise.all([keyCommitment(pin), entryCommitment(entry)]);
    if (held !== null && held === named) return 'verified';
    const served = await links();
    if (await beforeUpgrade(entry, held, served)) return 'verified';
    return (await afterUpgrade(entry, pin, served)) ? 'verified' : 'not-verified';
}

/*
 * Whether an entry names the keys a contact's own upgrade gave them, where the pin still holds the ones
 * it replaced: a manager's device put the list right before this one looked them up. The link leads
 * from the pinned keys to all of the entry's, and is signed with both.
 */
async function afterUpgrade(
    entry: GroupView['members'][number],
    pin: Pin,
    links: MemberIdentity['links'],
) {
    for (const link of links) {
        if (!('kind' in link) || link.kind !== 'upgrade') continue;
        const { signingPublicKey, oldMlDsaPublicKey: mlDsaPublicKey } = link;
        const newMlDsa = await servedKeyDigest(link.newMlDsaPublicKey);
        const newKem = await servedKeyDigest(link.newKemPublicKey);
        if (
            signingPublicKey === pin.signingPublicKey &&
            link.oldEncryptionPublicKey === pin.encryptionPublicKey &&
            (await servedKeyDigest(mlDsaPublicKey)) === pin.mlDsaPublicKeyHash &&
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
async function beforeUpgrade(
    entry: GroupView['members'][number],
    held: string | null,
    links: MemberIdentity['links'],
) {
    if (held === null) return false;
    for (const link of links) {
        if (!('kind' in link) || link.kind !== 'upgrade' || !link.replaced) continue;
        const { signingPublicKey, oldMlDsaPublicKey: mlDsaPublicKey, replaced } = link;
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

/*
 * The family check's words with `member` (6.10, "Getting the latest" first):
 * the family synced to the server's head, then the pair code over this
 * device's committed chain, with the roster's version and digest for
 * Technical details.
 */
export async function familyCheckCode(
    ctx: GroupContext,
    groupId: string,
    memberUserId: string,
): Promise<PairCode & { rosterDigest?: string }> {
    const synced = await syncGroup(ctx, groupId);
    if (synced.status === 'fork')
        throw new Error(
            'This family looks different on this device. Check it from the family page.',
        );
    if (synced.status !== 'accepted') throw new Error('HushOS couldn’t check this right now.');
    const { served } = await fetchServed(ctx, groupId, 0);
    const code = await ctx.rpc('groupPairCode', {
        groupId,
        userId: memberUserId,
        rosters: served.rosters,
    });
    if (code.status === 'not-admitted') return code;
    const at = served.rosters[code.rosterVersion - 1];
    return {
        ...code,
        ...(at ? { rosterDigest: await rosterDigest(fromBase64url(at.statement)) } : {}),
    };
}

/*
 * "They match" in a family check: what the worker allows, saved. `checked`
 * when the check record was saved (the codes matched on this device),
 * `verified` when a verified pin of them was too (their keys are the ones
 * their entry named when they joined, and the ones this device holds).
 */
export async function familyCheckMatch(
    queryClient: QueryClient,
    userId: string,
    ctx: GroupContext,
    groupId: string,
    member: { userId: string; email: string; name: string },
    shown: { rosterVersion: number; code: string[] },
) {
    // Read first (now, as every act reads them), so the worker holds the settings pin of them it compares with.
    await ctx.settings.read({ fresh: true });
    const guard = await contactGuardEntry(userId, member.userId);
    const { served } = await fetchServed(ctx, groupId, 0);
    const match = await ctx.rpc('groupPairMatch', {
        groupId,
        userId: member.userId,
        rosters: served.rosters,
        rosterVersion: shown.rosterVersion,
        code: shown.code,
        guard,
        now: ctx.now().toISOString(),
    });
    if (!match.check) return { checked: false, verified: false };
    const saved = await saveFamilyCheck(queryClient, userId, {
        groupId,
        member,
        check: match.check,
        keys: match.pin,
        decidedOver: guard,
    });
    return { checked: true, verified: saved.verified };
}

/* The older-app path (6.10): the old join code, read to a 0.10.0 phone. Saves nothing. */
export async function olderAppCode(ctx: GroupContext, groupId: string, memberUserId: string) {
    return (await memberJoinCode(ctx, groupId, memberUserId)).code;
}

/*
 * This account's pin of someone it is about to put in a family entry, from the
 * keys HushOS serves now: the pin it holds when they agree, else a first-seen
 * pin written now (`firstSeen: family`). A change from what this device holds
 * is the changed-account notice, never a silent new pin.
 */
export async function pinForFamily(
    queryClient: QueryClient,
    userId: string,
    person: { userId: string; email: string },
) {
    const added = await addContact(queryClient, userId, person.email, person.userId, 'family');
    if (added.outcome === 'changed') return added;
    return { outcome: 'pinned' as const, pin: added.pin };
}

/*
 * A waiting person's invitation as the worker checks it (docs/groups-design.md
 * 3.2): the inviter's signed statement route 16 serves with them, the
 * inviter's ML-DSA key as route 6 serves it, and the address this page shows
 * for them. Null for an invitation nobody signed (an older client's), or one
 * whose inviter the family no longer lists: either lets them in as a plain
 * member.
 */
export async function admitInvitationOf(
    ctx: GroupContext,
    groupId: string,
    person: Pick<PendingPerson, 'email' | 'invitation'>,
): Promise<AdmitInvitation | null> {
    const signed = person.invitation;
    if (!signed?.invitedBy) return null;
    const inviter = (await fetchIdentities(ctx, groupId)).get(signed.invitedBy)?.identity;
    if (!inviter) return null;
    return {
        invitationId: signed.id,
        statement: signed.statement,
        signature: signed.signature,
        inviterMlDsaPublicKey: inviter.mlDsaPublicKey,
        email: person.email,
        // A statement past its expiry gives nothing (an earlier invitation's, served again).
        now: Math.floor(ctx.now().getTime() / 1000),
    };
}

/*
 * What Let them in will give `person` (6.8): the roles their invitation's
 * statement gives on the family's member list, synced for this question (whoever
 * signed it may manage no more), the worker's check, which the admission makes again. `refused` for a statement that does
 * not hold (signed by no manager, for another family, invitation or address,
 * or changed after signing): they go in as a plain member, nothing alarming is
 * said, and it is reported as the integrity failure it is.
 */
export async function invitedRolesFor(
    ctx: GroupContext,
    groupId: string,
    person: Pick<PendingPerson, 'email' | 'invitation'>,
): Promise<{ roles: GroupRole[]; refused: boolean }> {
    // An admission confirmed here before and kept is settled by this sync too.
    const synced = await syncGroup(ctx, groupId);
    if (synced.status !== 'accepted') throw new Error('HushOS couldn’t check this right now.');
    const invitation = await admitInvitationOf(ctx, groupId, person);
    if (!invitation) {
        // Signed, but by someone route 6 doesn't serve (their account is gone, or they are no
        // longer in the family): nothing it says can be checked, so it is refused, not unsigned.
        if (!person.invitation) return { roles: [], refused: false };
        console.warn(
            'An invitation’s signer could not be found on this family: let in as a plain member.',
            { groupId, invitationId: person.invitation.id },
        );
        return { roles: [], refused: true };
    }
    const { roles } = await ctx.rpc('groupInvitedRoles', { groupId, invitation });
    if (roles === null)
        console.warn(
            'An invitation’s statement did not check out on this device: let in as a plain member.',
            { groupId, invitationId: invitation.invitationId },
        );
    return { roles: roles ?? [], refused: roles === null };
}

/*
 * "Let them in" (6.8): the newcomer pinned first-seen when this account has
 * no pin of them (or the one it holds), then the admission signed over that
 * pin and sent (letIn) with their invitation's signed statement: the roles the
 * inviter asked for (managing the family) go in with this admission, and the
 * family's key is sealed to a new manager in the same call. The roles the
 * server keeps for an invitation are only its word: the worker applies only
 * what a manager on the committed chain signed, and a statement that does not
 * hold is a plain member.
 */
export async function letInWithoutWords(
    queryClient: QueryClient,
    userId: string,
    ctx: GroupContext,
    groupId: string,
    person: {
        userId: string;
        email: string;
        identity: Parameters<typeof letIn>[2]['served'];
        invitation?: PendingPerson['invitation'];
        /* The roles the Let them in dialog said they get: an admission giving others is not sent. */
        expectRoles?: readonly GroupRole[];
    },
) {
    const pinned = await pinForFamily(queryClient, userId, person);
    if (pinned.outcome === 'changed') return pinned;
    const invitation = await admitInvitationOf(ctx, groupId, {
        email: person.email,
        invitation: person.invitation ?? null,
    });
    const staged = await letIn(
        ctx,
        groupId,
        {
            kind: 'admit',
            userId: person.userId,
            served: person.identity,
            roles: [],
            ...(invitation ? { invitation } : {}),
        },
        pinned.pin,
        person.expectRoles,
    );
    return { outcome: 'staged' as const, staged };
}

/*
 * Invite someone (6.8): the invitation's id chosen here and the inviter's
 * statement for it signed in the worker (groupInviteSign), as a manager on the
 * committed chain, so whoever lets them in applies the roles asked for.
 */
export async function signedInvitation(
    ctx: GroupContext,
    groupId: string,
    email: string,
    roles: GroupRole[],
) {
    const id = crypto.randomUUID();
    // The invitation lasts INVITATION_DAYS; route 11 makes it expire the second the statement names.
    const expiresAt = Math.floor(ctx.now().getTime() / 1000) + INVITATION_DAYS * 24 * 60 * 60;
    const input = { groupId, invitationId: id, email, roles, expiresAt };
    // Signed on the member list this device committed: a tab that hasn't synced the family yet
    // (opened on Invite someone straight away) syncs it first, as the Let them in check does.
    // It counts under this account's present keys alone, which another device may have replaced
    // since they were opened here, and which go on the list before it.
    await ctx.openIdentity();
    const signed = await ctx.rpc('groupInviteSign', input).catch(async (error: unknown) => {
        const synced = await syncGroup(ctx, groupId);
        if (synced.status !== 'accepted') throw error;
        await listOwnKeys(ctx, groupId);
        return ctx.rpc('groupInviteSign', input);
    });
    return { id, ...signed };
}

/*
 * Continue on members' account changes (6.9): for each of them who is still in
 * the family, the keys HushOS serves now pinned (Continue on the contact, or
 * first-seen when this account had no pin of them), then one roster that writes
 * them all into their entries and gives every family folder new keys in the same
 * change (3.3). A manager among them keeps the role only over a verified pin; any
 * manager can give it back afterwards with Let them manage the family. A lookup
 * that fails holds nobody up whose pin is right already; where one that isn't is
 * why no roster could be signed, it says why that lookup failed. A pin that
 * couldn't be moved, in the settings and on this device, stops all of it.
 */
export async function continueMembers(
    queryClient: QueryClient,
    userId: string,
    ctx: GroupContext,
    groupId: string,
    members: readonly { userId: string; email: string; name: string }[],
    /* First names by user id, to name another member whose account changed too. */
    names: Record<string, string> = {},
) {
    const userIds = members.map((member) => member.userId);
    const { back } = await whoComesBack(ctx, groupId, userIds);
    const failed = new Map<string, unknown>();
    for (const member of members.filter(({ userId: id }) => back.includes(id))) {
        const lookup = await pinServed(queryClient, userId, member);
        if (lookup) failed.set(member.userId, lookup.failed);
    }
    try {
        return await continueFoldIn(ctx, groupId, userIds, names);
    } catch (cause) {
        const lookup = await unpinned(ctx, groupId, failed, cause);
        throw lookup ? lookup.failed : cause;
    }
}

/*
 * They match on the words of the only member whose account changed: back in as on Continue, over the
 * keys just checked and no others. Null when HushOS serves other ones by now: nothing moved, and the
 * family page still asks to Continue.
 */
export async function continueChecked(
    ctx: GroupContext,
    groupId: string,
    checked: Pin,
    names: Record<string, string> = {},
) {
    const keys = await keyCommitment(checked);
    if (keys === null) return null;
    const { userId } = checked;
    try {
        return await continueFoldIn(ctx, groupId, [userId], names, { userId, keys });
    } catch (cause) {
        if (cause instanceof NotTheCheckedKeysError) return null;
        throw cause;
    }
}

/* The worker's refusal of a member whose pin is missing, or isn't of the keys HushOS serves. */
const PIN_REFUSED = /^(Check their words first|These are not the keys whose words were checked)\.$/;

/* The failed lookup that left a pin the roster was refused for; null when it was refused for something else. */
async function unpinned(
    ctx: GroupContext,
    groupId: string,
    failed: ReadonlyMap<string, unknown>,
    refusal: unknown,
) {
    if (!(refusal instanceof Error) || !PIN_REFUSED.test(refusal.message)) return null;
    const [{ settings }, identities] = await Promise.all([
        ctx.settings.read(),
        fetchIdentities(ctx, groupId),
    ]);
    for (const [userId, cause] of failed) {
        const pin = pinOf(settings.contacts, userId)?.pin;
        const served = identities.get(userId)?.identity;
        const fits =
            pin &&
            served &&
            (await keyCommitment(pin)) ===
                (await keyCommitment(await pinKeysOfServed(served, 'seen')));
        if (!fits) return { failed: cause };
    }
    return null;
}

/*
 * The keys HushOS serves for a member now, made this account's pin of them unless it is already.
 * A lookup that failed is handed back, and the pin stays as it is, unless this device holds other
 * keys for them than that pin names: that, and anything that stops the pin's move, is thrown.
 */
async function pinServed(
    queryClient: QueryClient,
    userId: string,
    member: { userId: string; email: string; name: string },
) {
    let contact: Awaited<ReturnType<typeof contactAt>>;
    try {
        contact = await contactAt(member.email);
        if (contact.userId.toLowerCase() !== member.userId.toLowerCase())
            throw new Error('That address now belongs to a different account.');
    } catch (failed) {
        const standings = await contactStandings(userId);
        if (standings.get(member.userId.toLowerCase())?.changed) throw failed;
        return { failed };
    }
    const found = await standingWith(userId, contact);
    if (found.changed)
        await continueWith(queryClient, userId, {
            contactId: member.userId,
            name: member.name,
            email: member.email,
        });
    else if (!found.pinned) {
        const added = await pinForFamily(queryClient, userId, member);
        if (added.outcome === 'changed') await continueWith(queryClient, userId, added.change);
    }
    return null;
}
