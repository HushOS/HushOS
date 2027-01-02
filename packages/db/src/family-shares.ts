import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQLWrapper } from 'drizzle-orm';
import { parseRoster, rosterEntry, type Roster } from '@hushos/crypto/groups';
import { maySharePolicy, policyOf, standInOf } from '@hushos/crypto/policies';
import {
    granteeKeysDigest,
    parseShareRecord,
    shareRecordStatement,
} from '@hushos/crypto/family-shares';
import { digest } from '@hushos/crypto/signatures';
import { verifyIdentitySignature } from '@hushos/crypto/identity-signatures';
import { endAddLinks, shutSentFiles } from './add-links-end';
import { db } from './client';
import type { Tx } from './drive';
import { isFrozen, uuids } from './kept';
import { upgradedFrom } from './upgraded';
import {
    driveAddLinks,
    driveLinks,
    driveNodes,
    driveShares,
    familyRekeysDue,
    groupHolds,
    groupMemberships,
    groups,
    groupRosters,
    users,
    workspaces,
    type LinkChoice,
} from './schema';

/*
 * Sharing from family folders, on the server (docs/family-sharing-design.md).
 * The server holds no key, so it enforces what it can see: the family's
 * sharing policy on its latest stored member list (refusing a share or link
 * the setting does not allow this person, and ending, in the roster's own
 * transaction, every share and link a new setting no longer allows), and
 * the record beside each one, which it checks as clients will before storing
 * it. Clients enforce the rest at every key change.
 */

/*
 * The top folders of a family's live areas, to count what is shared of them
 * together: a member list that gives them new keys seals every one of those
 * shares and links again in a single request, which has a size.
 */
export function topFolders(tx: Tx, groupId: string) {
    return tx
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .innerJoin(workspaces, eq(workspaces.id, driveNodes.workspaceId))
        .where(
            and(
                eq(workspaces.groupId, groupId),
                eq(workspaces.ownerKind, 'group'),
                isNull(workspaces.deletedAt),
                isNull(driveNodes.parentId),
            ),
        );
}

/* A record as a client sends it beside a share or link. */
export type ShareRecordInput = { statement: Buffer; signature: Buffer; mlDsaKey: Buffer };

/* The family whose folder a workspace is, with its latest stored member list; null for a personal workspace. */
async function familyOf(tx: Tx, workspaceId: string) {
    const [row] = await tx
        .select({ ownerKind: workspaces.ownerKind, groupId: workspaces.groupId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    if (!row || row.ownerKind !== 'group' || !row.groupId) return null;
    /*
     * The group's row under a key share lock before its latest member list is read: every roster
     * write takes it `for update` (groups.ts lockGroup) until it commits, and a roster that
     * narrows the setting ends what it no longer allows in that transaction. Without the lock a
     * share could pass the old setting and commit after that roster's scan, and outlive it.
     */
    await tx
        .select({ id: groups.id })
        .from(groups)
        .where(eq(groups.id, row.groupId))
        .for('key share');
    const [latest] = await tx
        .select({ version: groupRosters.version, statement: groupRosters.statement })
        .from(groupRosters)
        .where(eq(groupRosters.groupId, row.groupId))
        .orderBy(desc(groupRosters.version))
        .limit(1);
    return { groupId: row.groupId, roster: latest ? rosterOf(latest.statement) : null };
}

/*
 * A stored roster's statement, parsed; null when it does not parse. Every
 * roster the server stores was checked before it was stored
 * (checkNextRoster), so that happens only with the placeholder statements
 * this package's own tests store; refusing or ending nothing then is the
 * cautious answer either way.
 */
export function rosterOf(statement: Buffer) {
    try {
        return parseRoster(new Uint8Array(statement));
    } catch {
        return null;
    }
}

/* Who the family's list at `version` names as the stand-in (docs/groups-design.md 3.7). */
export async function namedStandIn(tx: Tx | typeof db, groupId: string, version: number) {
    const [row] = await tx
        .select({ statement: groupRosters.statement })
        .from(groupRosters)
        .where(and(eq(groupRosters.groupId, groupId), eq(groupRosters.version, version)));
    const roster = row && rosterOf(row.statement);
    return roster ? standInOf(roster) : null;
}

export type FamilySharing =
    | { kind: 'personal' }
    | { kind: 'refused' }
    | { kind: 'family'; groupId: string; roster: Roster };

/*
 * Whether `userId` may share from `workspaceId` now: always in a personal
 * workspace; in a family folder only when the family's latest member list
 * lists them active and its sharing policy allows them.
 */
export async function familySharing(
    tx: Tx,
    workspaceId: string,
    userId: string,
): Promise<FamilySharing> {
    const family = await familyOf(tx, workspaceId);
    if (!family) return { kind: 'personal' };
    if (
        !family.roster ||
        !maySharePolicy(family.roster, rosterEntry(family.roster, userId), { active: true })
    )
        return { kind: 'refused' };
    return { kind: 'family', groupId: family.groupId, roster: family.roster };
}

/*
 * Whether a record is the one a share or link in a family folder must carry:
 * its statement canonical and naming this family, folder, item, grantee and
 * role, made by the caller under a member list the server stored, where the
 * family let them share, at their entry's key version, and signed by them
 * under that entry. The server checks only so that a member's junk never
 * reaches other devices; every client checks again.
 */
export async function checkShareRecord(
    tx: Tx,
    input: {
        groupId: string;
        workspaceId: string;
        nodeId: string;
        grantee: string;
        role: 'viewer' | 'editor';
        granterUserId: string;
        record: ShareRecordInput;
    },
) {
    let record;
    try {
        record = parseShareRecord(new Uint8Array(input.record.statement));
        shareRecordStatement(record);
    } catch {
        return false;
    }
    if (
        record.groupId !== input.groupId ||
        record.workspaceId !== input.workspaceId ||
        record.nodeId !== input.nodeId ||
        record.grantee !== input.grantee ||
        record.role !== input.role ||
        record.granterUserId !== input.granterUserId
    )
        return false;
    const [stored] = await tx
        .select({ statement: groupRosters.statement })
        .from(groupRosters)
        .where(
            and(
                eq(groupRosters.groupId, input.groupId),
                eq(groupRosters.version, record.rosterVersion),
            ),
        );
    if (!stored) return false;
    const roster = parseRoster(new Uint8Array(stored.statement));
    const entry = rosterEntry(roster, record.granterUserId);
    if (
        !maySharePolicy(roster, entry, { active: true }) ||
        entry!.keyVersion !== record.granterKeyVersion ||
        (await digest(new Uint8Array(input.record.mlDsaKey))) !== entry!.mlDsaPublicKeyDigest
    )
        return false;
    try {
        return await verifyIdentitySignature(
            new Uint8Array(input.record.statement),
            new Uint8Array(input.record.signature),
            {
                signingPublicKey: new Uint8Array(Buffer.from(entry!.signingPublicKey, 'base64url')),
                mlDsaPublicKey: new Uint8Array(input.record.mlDsaKey),
            },
        );
    } catch {
        return false;
    }
}

/*
 * The keys a share's record names, where the person it is with has upgraded since: by share id, their
 * identity of version 2 that the upgrade replaced. A record is signed by whoever shared, over the
 * recipient's keys, and nothing the server holds can say to another manager's app that the new keys
 * are theirs too. So a key change goes on sealing such a share to the keys it was made to, which the
 * person's app keeps and opens (docs/identity-v3-design.md 3), until somebody who knows them shares
 * it again. Keys replaced in any other way are named here for nobody: those shares end.
 */
export async function recordedKeys(
    tx: Tx,
    shares: { id: string; granteeUserId: string; record: Buffer | null }[],
) {
    const out = new Map<string, Awaited<ReturnType<typeof upgradedFrom>>[number]>();
    const recorded = shares.filter((share) => share.record);
    if (!recorded.length) return out;
    const before = await upgradedFrom(tx, [...new Set(recorded.map((at) => at.granteeUserId))]);
    for (const identity of before) {
        if (!identity.kemPublicKey) continue;
        const digest = await granteeKeysDigest({
            encryptionPublicKey: new Uint8Array(identity.encryptionPublicKey),
            kemPublicKey: new Uint8Array(identity.kemPublicKey),
        });
        for (const share of recorded)
            if (
                share.granteeUserId === identity.userId &&
                namesKeys(share.record!, identity.userId, digest)
            )
                out.set(share.id, identity);
    }
    return out;
}
function namesKeys(statement: Buffer, grantee: string, granteeKeyDigest: string) {
    try {
        const record = parseShareRecord(new Uint8Array(statement));
        return record.grantee === grantee && record.granteeKeyDigest === granteeKeyDigest;
    } catch {
        return false;
    }
}
/*
 * Who made a share or link, or null once they have no account: with a record only `shared_by` says so,
 * since whoever sealed a share last is its granter; one from before records has nothing but that.
 */
export const makerOf = (table: typeof driveShares | typeof driveLinks) =>
    sql<
        string | null
    >`case when ${table.record} is null then coalesce(${table.sharedBy}, ${table.granterUserId}) else ${table.sharedBy} end`;
/*
 * Who made a link: whose it is to change, to stop and to note something about. One that lets people edit
 * goes on at another member's new address, whose record it then carries, so `shared_by` says who signed
 * for it last and its granter who made it; so too once it is a view link again. Its end puts who made it
 * back in `shared_by` (drive_links_end), since it leaves neither generation nor record.
 */
export const linkMaker = sql<
    string | null
>`case when ${driveLinks.generation} > 0 then ${driveLinks.granterUserId} else ${makerOf(driveLinks)} end`;
/* The record, only where nothing else says any more who made it. */
const goneRecord = (table: typeof driveShares | typeof driveLinks) =>
    sql<Buffer | null>`case when ${table.sharedBy} is null then ${table.record} end`.mapWith(
        table.record,
    );
/* The account a stored record names as its maker, checked when it came (checkShareRecord). */
function recordMaker(statement: Buffer) {
    try {
        return parseShareRecord(new Uint8Array(statement)).granterUserId;
    } catch {
        return null;
    }
}

/*
 * Ends, in the transaction that stores a roster, every live share and link in
 * the family's folders whose maker the roster's sharing policy no longer
 * allows, judged by the roles their entry keeps (a former member's included:
 * decision 3 keeps their shares only while the setting still allows what they
 * were). Ending deletes nothing a recipient already opened; it stops the
 * server serving the wrapped key. Returns how many were ended.
 */
export async function endDisallowedShares(tx: Tx, groupId: string, statement: Buffer) {
    const roster = rosterOf(statement);
    // Before format 3 sharing reads as off and no share with a record can exist; rows from before
    // records keep what departures and rotations already do with them (docs/groups-server.md 8).
    if (!roster || roster.format !== 3) return 0;
    const areas = tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.groupId, groupId), eq(workspaces.ownerKind, 'group')));
    const allowed = (userId: string | null) =>
        userId !== null && maySharePolicy(roster, rosterEntry(roster, userId), { active: false });
    /*
     * Each is judged by itself and ended by its id: a maker deleting their account between the two
     * steps leaves the row naming nobody. Of one gone before this only the record says who it was.
     */
    const disallowed: string[] = [];
    const judged = (row: { id: string; maker: string | null; record: Buffer | null }) => {
        if (!allowed(row.maker ?? (row.record && recordMaker(row.record)))) disallowed.push(row.id);
    };
    for (const row of await tx
        .select({
            id: driveShares.id,
            maker: makerOf(driveShares),
            record: goneRecord(driveShares),
        })
        .from(driveShares)
        .where(and(inArray(driveShares.workspaceId, areas), isNull(driveShares.revokedAt))))
        judged(row);
    for (const row of await tx
        .select({ id: driveLinks.id, maker: makerOf(driveLinks), record: goneRecord(driveLinks) })
        .from(driveLinks)
        .where(and(inArray(driveLinks.workspaceId, areas), isNull(driveLinks.revokedAt))))
        judged(row);
    /*
     * One that lets people add files is the managers' once whoever made it has gone, by this very roster
     * too, so it stays while the setting lets anybody share (docs/editable-links-design.md 19).
     */
    const off = policyOf(roster, 'sharing') === 'off';
    const listed = (userId: string) => rosterEntry(roster, userId)?.status === 'active';
    const ended: string[] = [];
    for (const row of await tx
        .select({
            id: driveAddLinks.id,
            maker: driveAddLinks.makerUserId,
            present: sql<boolean>`${groupMemberships.state} is not distinct from 'active'`,
        })
        .from(driveAddLinks)
        .leftJoin(
            groupMemberships,
            and(
                eq(groupMemberships.groupId, groupId),
                eq(groupMemberships.userId, driveAddLinks.makerUserId),
            ),
        )
        .where(and(inArray(driveAddLinks.workspaceId, areas), isNull(driveAddLinks.revokedAt))))
        if (off || (row.present && listed(row.maker!) && !allowed(row.maker))) ended.push(row.id);
    if (ended.length + disallowed.length === 0) return 0;
    const now = new Date();
    const shares = await tx
        .update(driveShares)
        .set({ revokedAt: now, updatedAt: now })
        .where(
            and(
                inArray(driveShares.workspaceId, areas),
                isNull(driveShares.revokedAt),
                sql`${driveShares.id} = any(${uuids(disallowed)})`,
            ),
        )
        .returning({ workspaceId: driveShares.workspaceId, nodeId: driveShares.nodeId });
    const links = await tx
        .update(driveLinks)
        .set({ revokedAt: now })
        .where(
            and(
                inArray(driveLinks.workspaceId, areas),
                isNull(driveLinks.revokedAt),
                sql`${driveLinks.id} = any(${uuids(disallowed)})`,
            ),
        )
        .returning({ workspaceId: driveLinks.workspaceId, nodeId: driveLinks.nodeId });
    // Each item they opened gets new keys, from the manager's device that changed the setting.
    await rekeyDue(tx, [...shares, ...links]);
    // A link that only lets people add files opened nothing, so its item keeps its keys. What it
    // brought waits on for the family: the setting is about giving out.
    const added = await endAddLinks(tx, sql`${driveAddLinks.id} = any(${uuids(ended)})`);
    return shares.length + links.length + added;
}

/*
 * Somebody who could read every address in the family's folders went, so its managers owe a choice for
 * each link there (docs/editable-links-design.md 11): one that lets people edit goes on when they left by
 * themself, and only shows when they were removed, until a manager gives it a new address, keeps it or
 * turns it off. A view link is marked too, which counts from when somebody lets people edit through it.
 *
 * What a removal owes, no later leaving takes back, and neither changes what an 'old' link owes: a new
 * address, whoever else goes. `choiceSince` moves with every departure, to a time
 * after the one there was, so that a manager who chose while somebody else went is asked again.
 * `leftOnly`: only links already owed a choice for somebody who left, whose removal landed after that.
 *
 * Under the group's and its folders' locks, in the transaction of the departure.
 */
export async function oweLinkChoices(
    tx: Tx,
    groupId: string,
    choice: Exclude<LinkChoice, 'old'>,
    { leftOnly = false } = {},
) {
    const areas = tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.groupId, groupId));
    await tx
        .update(driveLinks)
        .set({
            choice:
                choice === 'removed'
                    ? sql`case ${driveLinks.choice} when 'old' then 'old' else 'removed' end`
                    : sql`coalesce(${driveLinks.choice}, 'left')`,
            // Later by a millisecond at least, which is as finely as an app sends it back.
            choiceSince: sql`greatest(clock_timestamp(), ${driveLinks.choiceSince} + interval '1 millisecond')`,
        })
        .where(
            and(
                inArray(driveLinks.workspaceId, areas),
                isNull(driveLinks.revokedAt),
                leftOnly ? eq(driveLinks.choice, 'left') : undefined,
            ),
        );
}

/*
 * The links that let people add files which whoever went had made in the family's folders, and no others
 * (docs/editable-links-design.md 19, "A link whose maker has gone"): each goes on when they left by
 * themself, and is shut when they were removed, until a manager keeps it, gives it a new address or turns it
 * off. A removal may bring those answers with it: `keep` and `stop` name links, and any it doesn't name are
 * shut, with what is on its way through them. A name that isn't one of theirs, or has ended, says nothing.
 *
 * As with the other links, no later leaving takes back what a removal owes; nor does either take back
 * 'lost', which only a new address mends.
 *
 * `when`: they go by themself, and their links are tied to that departure (`departed_user_id`) until the
 * member list has it (settleDepartures); they are removed; or they had gone before their removal landed.
 * Their links are then those tied to them, account or not, and only what nobody has answered yet is shut,
 * turned off or kept.
 */
export async function oweAddLinkChoices(
    tx: Tx,
    groupId: string,
    userId: string,
    how: 'left' | 'removed',
    when: 'going' | 'removal' | 'late-removal',
    { keep = [], stop = [] }: AddLinkAnswers = {},
) {
    const areas = tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.groupId, groupId));
    const late = when === 'late-removal';
    const { choice, choiceSince: since } = driveAddLinks;
    const theirs = and(
        inArray(driveAddLinks.workspaceId, areas),
        isNull(driveAddLinks.revokedAt),
        eq(late ? driveAddLinks.departedUserId : driveAddLinks.makerUserId, userId),
    )!;
    if (stop.length)
        await endAddLinks(
            tx,
            and(
                theirs,
                sql`${driveAddLinks.id} = any(${uuids(stop)})`,
                // One that a manager has kept since they went stays on: this was chosen before that.
                late ? isNotNull(choice) : undefined,
            )!,
        );
    if (keep.length)
        await tx
            .update(driveAddLinks)
            .set({ choice: null, choiceSince: null })
            .where(
                and(
                    theirs,
                    sql`${driveAddLinks.id} = any(${uuids(keep)})`,
                    sql`${choice} is distinct from 'lost'`,
                ),
            );
    const owed = await tx
        .update(driveAddLinks)
        .set({
            ...(when === 'going' ? { departedUserId: userId } : {}),
            choice:
                how === 'removed'
                    ? sql`case ${choice} when 'lost' then 'lost' else 'removed' end`
                    : sql`coalesce(${choice}, 'left')`,
            choiceSince: sql`greatest(clock_timestamp(), ${since} + interval '1 millisecond')`,
        })
        .where(
            and(
                theirs,
                late ? eq(choice, 'left') : undefined,
                sql`not (${driveAddLinks.id} = any(${uuids(keep)}))`,
            ),
        )
        .returning({ id: driveAddLinks.id, choice });
    const shut = owed.filter((link) => link.choice !== 'left').map(({ id }) => id);
    await shutSentFiles(tx, shut);
}
/* The member list has everybody who went: no link keeps whose going it was, as group_departures doesn't. */
export async function settleDepartures(tx: Tx, groupId: string) {
    const areas = tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.groupId, groupId));
    await tx
        .update(driveAddLinks)
        .set({ departedUserId: null })
        .where(
            and(inArray(driveAddLinks.workspaceId, areas), isNotNull(driveAddLinks.departedUserId)),
        );
}
/* What a removal says of the links its person made for adding files, by their ids. */
export type AddLinkAnswers = { keep?: readonly string[]; stop?: readonly string[] };

/* Whether anybody in the workspace's family is paused now: its links only show meanwhile. */
export const someonePaused = (workspaceId: SQLWrapper) => sql<boolean>`exists (
    select 1 from ${groupHolds} h join ${workspaces} area on area.group_id = h.group_id
    where area.id = ${workspaceId} and h.expires_at > statement_timestamp()
)`;

/* Marks items whose family share or link ended as due for new keys (once each). */
export async function rekeyDue(tx: Tx, items: readonly { workspaceId: string; nodeId: string }[]) {
    if (items.length === 0) return;
    await tx
        .insert(familyRekeysDue)
        .values(items.map((item) => ({ workspaceId: item.workspaceId, nodeId: item.nodeId })))
        .onConflictDoNothing();
}

/*
 * The items of a family folder still due for new keys, oldest first; any member may ask. One that is
 * frozen, or in something that is, stays due and isn't named: a change started for it has nothing to do.
 */
export async function listRekeysDue(workspaceId: string) {
    const due = await db.execute<{ node_id: string }>(sql`
        with recursive up as (
            select d.node_id as origin, n.id, n.parent_id, n.key_epoch, 1 as depth
            from family_rekeys_due d join drive_nodes n on n.id = d.node_id
            where d.workspace_id = ${workspaceId} and n.purged_at is null
            union all
            select up.origin, p.id, p.parent_id, p.key_epoch, up.depth + 1
            from drive_nodes p join up on p.id = up.parent_id where up.depth < 128
        )
        select d.node_id from family_rekeys_due d join drive_nodes n on n.id = d.node_id
        where d.workspace_id = ${workspaceId} and n.purged_at is null
          and not exists (select 1 from up where up.origin = d.node_id and ${isFrozen('up')})
        order by d.due_since`);
    return due.rows.map((row) => ({ nodeId: row.node_id }));
}

/* Whether `nodeId` is due for new keys in `workspaceId`: a member may start its key change. */
export async function isRekeyDue(workspaceId: string, nodeId: string) {
    const [row] = await db
        .select({ nodeId: familyRekeysDue.nodeId })
        .from(familyRekeysDue)
        .where(
            and(eq(familyRekeysDue.workspaceId, workspaceId), eq(familyRekeysDue.nodeId, nodeId)),
        );
    return row !== undefined;
}

/*
 * Who may end a share or link in `workspaceId`: in a personal workspace any
 * member (its owner); in a family folder the person who made it, or anyone
 * who manages the family (decision 3, design 4). `maker` as makerOf has it.
 */
export async function mayEnd(tx: Tx, workspaceId: string, userId: string, maker: string | null) {
    const [row] = await tx
        .select({ ownerKind: workspaces.ownerKind, groupId: workspaces.groupId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    if (!row || row.ownerKind !== 'group') return true;
    if (maker === userId) return true;
    return isManager(tx, row.groupId!, userId);
}

/* Whether `userId` is an active member of the family: one who opens its folders as theirs. */
export async function inFamily(tx: Tx, groupId: string, userId: string) {
    const [member] = await tx
        .select({ state: groupMemberships.state })
        .from(groupMemberships)
        .where(and(eq(groupMemberships.groupId, groupId), eq(groupMemberships.userId, userId)));
    return member?.state === 'active';
}

export async function isManager(tx: Tx | typeof db, groupId: string, userId: string) {
    const [member] = await tx
        .select({ roles: groupMemberships.roles, state: groupMemberships.state })
        .from(groupMemberships)
        .where(and(eq(groupMemberships.groupId, groupId), eq(groupMemberships.userId, userId)));
    return member?.state === 'active' && member.roles.includes('members');
}

/*
 * Every live share and link made from a family's folders, for its managers
 * (design 5): the item, who made it, to whom or by link, and when. Null when
 * `userId` does not manage the family.
 */
export async function listFamilyShares(groupId: string, userId: string) {
    return db.transaction(async (tx) => {
        if (!(await isManager(tx, groupId, userId))) return null;
        const areas = tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(
                and(
                    eq(workspaces.groupId, groupId),
                    eq(workspaces.ownerKind, 'group'),
                    isNull(workspaces.deletedAt),
                ),
            );
        const shares = await tx
            .select({
                id: driveShares.id,
                workspaceId: driveShares.workspaceId,
                nodeId: driveShares.nodeId,
                role: driveShares.role,
                createdAt: driveShares.createdAt,
                sharedBy: makerOf(driveShares),
                granteeUserId: driveShares.granteeUserId,
                record: driveShares.record,
                recordSignature: driveShares.recordSignature,
                recordMlDsaKey: driveShares.recordMlDsaKey,
            })
            .from(driveShares)
            .innerJoin(driveNodes, eq(driveNodes.id, driveShares.nodeId))
            .where(
                and(
                    inArray(driveShares.workspaceId, areas),
                    isNull(driveShares.revokedAt),
                    isNull(driveNodes.purgedAt),
                ),
            );
        const links = await tx
            .select({
                id: driveLinks.id,
                workspaceId: driveLinks.workspaceId,
                nodeId: driveLinks.nodeId,
                createdAt: driveLinks.createdAt,
                expiresAt: driveLinks.expiresAt,
                hasPassword: driveLinks.hasPassword,
                sharedBy: linkMaker,
                role: driveLinks.role,
                generation: driveLinks.generation,
                spaceLimit: driveLinks.spaceLimit,
                choice: driveLinks.choice,
                choiceSince: driveLinks.choiceSince,
                record: driveLinks.record,
                recordSignature: driveLinks.recordSignature,
                recordMlDsaKey: driveLinks.recordMlDsaKey,
            })
            .from(driveLinks)
            .innerJoin(driveNodes, eq(driveNodes.id, driveLinks.nodeId))
            .where(
                and(
                    inArray(driveLinks.workspaceId, areas),
                    isNull(driveLinks.revokedAt),
                    isNull(driveNodes.purgedAt),
                    or(isNull(driveLinks.expiresAt), sql`${driveLinks.expiresAt} > now()`),
                ),
            );
        const people = [
            ...new Set([
                ...shares.flatMap((s) => [s.sharedBy, s.granteeUserId]),
                ...links.map((l) => l.sharedBy),
            ]),
        ].filter((id) => id !== null);
        const named = people.length
            ? await tx
                  .select({ id: users.id, name: users.name, email: users.email })
                  .from(users)
                  .where(inArray(users.id, people))
            : [];
        const person = (id: string | null) => named.find((user) => user.id === id) ?? null;
        return {
            shares: shares.map((share) => ({
                ...share,
                sharedBy: person(share.sharedBy),
                grantee: person(share.granteeUserId),
            })),
            links: links.map((link) => ({ ...link, sharedBy: person(link.sharedBy) })),
        };
    });
}
