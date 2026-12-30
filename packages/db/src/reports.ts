import { SIZES } from '@hushos/crypto/sizes';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { endAddLinks } from './add-links-end';
import { db } from './client';
import {
    goesWith,
    lockForRevocation,
    lockWorkspace,
    removeNodesIn,
    selectNodes,
    signerOf,
    walk,
    type NodeRow,
    type Signer,
    type VersionRow,
} from './drive';
import { visitedLocked, type Visit } from './sent-files';
import {
    accountIdentities,
    driveAddLinks,
    driveNodes,
    driveReportEvents,
    driveReportItems,
    driveReportRequests,
    driveReportKeys,
    driveReports,
    fileVersions,
    personalWorkspaces,
    users,
    type EvidenceStatus,
    type ReportCategory,
    type ReportStatus,
} from './schema';

/*
 * Reports, as the design fixes them: a row that outlives the tree, the node
 * key sealed to every operator, a bounded snapshot of the reported subtree,
 * and an audit trail. The server can open nothing here; it keeps the sealed
 * bodies, the framing, and the object keys the hold and the evidence copy work
 * from. Results are discriminated by `status` for the API layer.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/* How many nodes one report snapshots; past it the report says so and the operator asks for more by hand. */
export const REPORT_ITEM_CAP = 2000;

export type ReportRow = typeof driveReports.$inferSelect;
type RawReportItemRow = typeof driveReportItems.$inferSelect;
/* A snapshot row with the accounts its signatures name, by id. */
export type ReportItemRow = RawReportItemRow & {
    metadataSigner: Signer | null;
    versionSigner: Signer | null;
};
function withSigners(rows: RawReportItemRow[]): ReportItemRow[] {
    return rows.map((row) => ({
        ...row,
        metadataSigner: signerOf(row.metadataSignerId),
        versionSigner: signerOf(row.versionSignerId),
    }));
}
export type ReportEventRow = typeof driveReportEvents.$inferSelect;

/* Every operator a report must be sealed to: admins with a published identity. */
export async function listOperators(tx: Tx | typeof db = db) {
    return tx
        .select({
            userId: users.id,
            identityVersion: accountIdentities.version,
            encryptionPublicKey: accountIdentities.encryptionPublicKey,
            signingPublicKey: accountIdentities.signingPublicKey,
            mlDsaPublicKey: accountIdentities.mlDsaPublicKey,
            kemPublicKey: accountIdentities.kemPublicKey,
            keysSignature: accountIdentities.keysSignature,
            keyVersion: accountIdentities.keyVersion,
        })
        .from(users)
        .innerJoin(accountIdentities, eq(accountIdentities.userId, users.id))
        .where(and(eq(users.role, 'admin'), isNull(users.suspendedAt)))
        .orderBy(asc(users.id));
}

/*
 * Whether a report's key is sealed in the suite its operator's keys ask for: 3 for one on version 3
 * keys (docs/identity-v3-design.md 3), 2 for anybody else.
 */
const reportKeyHolds = (operator: { identityVersion: number }, envelope: Buffer) =>
    envelope.length === (operator.identityVersion < 3 ? SIZES.report[2] : SIZES.reportV3);

/* What every report says, whatever it is about. */
export type ReportFiling = {
    id: string;
    category: ReportCategory;
    reason: string;
    reporterUserId: string | null;
    reporterEmail: string | null;
    reporterAddressHash: Buffer | null;
    keys: { operatorUserId: string; keyEnvelope: Buffer }[];
};
export type CreateReport = ReportFiling & {
    workspaceId: string;
    nodeId: string;
    keyEpoch: number;
    linkId: string | null;
    shareId: string | null;
};

/* Whether every current operator can open it: a report is not filed otherwise. */
async function sealedToAll(tx: Tx, keys: ReportFiling['keys']) {
    const operators = await listOperators(tx);
    const sealedTo = new Map(keys.map((key) => [key.operatorUserId, key.keyEnvelope]));
    return (
        operators.length > 0 &&
        operators.length === keys.length &&
        operators.every((operator) => {
            const envelope = sealedTo.get(operator.userId);
            return envelope !== undefined && reportKeyHolds(operator, envelope);
        })
    );
}

/* The open report this reporter already filed about the same thing. */
async function openAlready(tx: Tx, input: ReportFiling, about: SQL) {
    const reporter = input.reporterUserId
        ? eq(driveReports.reporterUserId, input.reporterUserId)
        : input.reporterAddressHash
          ? eq(driveReports.reporterAddressHash, input.reporterAddressHash)
          : undefined;
    if (!reporter) return null;
    const [open] = await tx
        .select({ id: driveReports.id })
        .from(driveReports)
        .where(and(about, eq(driveReports.status, 'open'), reporter));
    return open?.id ?? null;
}

/* The row, its keys and the first line of its record; null when the id is taken. */
async function fileRow(
    tx: Tx,
    { keys, ...filing }: ReportFiling,
    about: Omit<typeof driveReports.$inferInsert, keyof ReportFiling>,
) {
    const [report] = await tx
        .insert(driveReports)
        .values({ ...filing, ...about })
        // The id is the client's (sealed into every key envelope): one already taken is
        // refused alike whoever filed it, before anything else is written.
        .onConflictDoNothing()
        .returning();
    if (!report) return null;
    await tx.insert(driveReportKeys).values(keys.map((key) => ({ reportId: filing.id, ...key })));
    await tx.insert(driveReportEvents).values({
        reportId: filing.id,
        actorUserId: filing.reporterUserId,
        action: 'reported',
        note: null,
    });
    return report;
}

type Snapshot = NodeRow & { currentVersion: VersionRow | null; depth: number };

/*
 * The live subtree beneath a node, breadth first, bounded. Children come in id
 * order like a listing, so the operator's view is the visitor's view frozen.
 */
async function snapshotSubtree(tx: Tx, root: NodeRow & { currentVersion: VersionRow | null }) {
    const out: Snapshot[] = [{ ...root, depth: 0 }];
    let frontier = root.kind === 'folder' ? [{ id: root.id, depth: 0 }] : [];
    let truncated = false;
    while (frontier.length && !truncated) {
        const next: { id: string; depth: number }[] = [];
        for (const parent of frontier) {
            const ids = await tx
                .select({ id: driveNodes.id })
                .from(driveNodes)
                .where(
                    and(
                        eq(driveNodes.parentId, parent.id),
                        isNull(driveNodes.trashedAt),
                        isNull(driveNodes.purgedAt),
                        sql`${driveNodes.changeSeq} is not null`,
                    ),
                )
                .orderBy(asc(driveNodes.id))
                .limit(REPORT_ITEM_CAP - out.length + 1);
            const room = REPORT_ITEM_CAP - out.length;
            if (ids.length > room) truncated = true;
            const page = ids.slice(0, room).map((row) => row.id);
            const rows = await selectNodes(tx, page);
            rows.sort((a, b) => (a.id < b.id ? -1 : 1));
            for (const row of rows) {
                out.push({ ...row, depth: parent.depth + 1 });
                if (row.kind === 'folder') next.push({ id: row.id, depth: parent.depth + 1 });
            }
            if (truncated) break;
        }
        frontier = next;
    }
    return { items: out, truncated };
}

/*
 * Of the versions `which` names, those a link wrote: by item, and whether the item is as it came.
 * Somebody who shared a folder it is in, once it was there, has shared it too.
 */
async function throughLinks(tx: Tx | typeof db, which: SQL) {
    const rows = await tx
        .select({
            id: driveNodes.id,
            alone: sql<boolean>`${driveNodes.createdLink} is not null and ${driveNodes.othersSeq} is null
                and not exists (
                    with recursive up as (
                        select ${driveNodes.parentId} as id
                        union
                        select n.parent_id from up join drive_nodes n on n.id = up.id
                    )
                    select 1 from up join (
                        select node_id, workspace_id, created_at from drive_shares
                        union all
                        select node_id, workspace_id, created_at from drive_links
                    ) opened on opened.node_id = up.id
                    where opened.workspace_id = ${driveNodes.workspaceId}
                      and opened.created_at > ${driveNodes.createdAt}
                )`,
        })
        .from(fileVersions)
        .innerJoin(driveNodes, eq(driveNodes.id, fileVersions.nodeId))
        .where(and(isNotNull(fileVersions.writerLink), which));
    return new Map(rows.map(({ id, alone }) => [id, { alone }]));
}
/* Whether what a file holds now came through a link: then those whose Drive it is in may report it. */
export async function cameThroughLink(nodeId: string) {
    const which = and(eq(driveNodes.id, nodeId), eq(fileVersions.id, driveNodes.currentVersionId));
    return (await throughLinks(db, which!)).size > 0;
}

export async function createReport(input: CreateReport) {
    return db.transaction(async (tx) => {
        // Held to the end, so that of two filings at once the second finds the first.
        if (!(await lockForRevocation(tx, input.workspaceId)))
            return { status: 'not-found' as const };
        const chain = await walk(tx, input.nodeId);
        if (!chain || chain.purged || chain.node.workspace_id !== input.workspaceId)
            return { status: 'not-found' as const };
        if (chain.trashed) return { status: 'not-found' as const };
        if (chain.node.key_epoch !== input.keyEpoch) return { status: 'stale' as const };
        if (!(await sealedToAll(tx, input.keys))) return { status: 'operators-changed' as const };
        const already = await openAlready(tx, input, eq(driveReports.nodeId, input.nodeId));
        if (already) return { status: 'duplicate' as const, reportId: already };
        const [root] = await selectNodes(tx, [input.nodeId]);
        if (!root) return { status: 'not-found' as const };
        const [owner] = await tx
            .select({ id: users.id, email: users.email })
            .from(personalWorkspaces)
            .innerJoin(users, eq(users.id, personalWorkspaces.userId))
            .where(eq(personalWorkspaces.workspaceId, input.workspaceId));
        const { items, truncated } = await snapshotSubtree(tx, root);
        const { workspaceId, nodeId, keyEpoch, linkId, shareId, ...filing } = input;
        const report = await fileRow(tx, filing, {
            workspaceId,
            nodeId,
            nodeKind: root.kind,
            keyEpoch,
            linkId,
            shareId,
            uploaderUserId: owner?.id ?? null,
            uploaderEmail: owner?.email ?? null,
            itemCount: items.length,
            itemsTruncated: truncated,
        });
        if (!report) return { status: 'conflict' as const };
        for (let at = 0; at < items.length; at += 200) {
            const some = items.slice(at, at + 200);
            const links = await throughLinks(
                tx,
                inArray(
                    fileVersions.id,
                    some.flatMap(({ currentVersion }) => currentVersion?.id ?? []),
                ),
            );
            await tx.insert(driveReportItems).values(
                some.map((item) => ({
                    reportId: input.id,
                    nodeId: item.id,
                    parentId: item.depth === 0 ? null : item.parentId,
                    depth: item.depth,
                    kind: item.kind,
                    keyEpoch: item.keyEpoch,
                    parentKeyEpoch: item.parentKeyEpoch,
                    keyEnvelope: item.keyEnvelope!,
                    metadataVersion: item.metadataVersion,
                    metadataEnvelope: item.metadataEnvelope!,
                    metadataSignerId: item.metadataSignerId,
                    metadataSignature: item.metadataSignature,
                    versionSignerId: item.currentVersion?.signerId ?? null,
                    versionSignature: item.currentVersion?.signature ?? null,
                    // A re-keyed record's writer next to its re-keyer (D10), with all that shows it.
                    metadataOriginSignerId: item.metadataOriginSignerId,
                    metadataOriginEnvelope: item.metadataOriginEnvelope,
                    metadataOriginKeyEnvelope: item.metadataOriginKeyEnvelope,
                    metadataOriginSignature: item.metadataOriginSignature,
                    metadataRekeySignature: item.metadataRekeySignature,
                    versionOriginSignerId: item.currentVersion?.originSignerId ?? null,
                    versionOriginEnvelope: item.currentVersion?.originEnvelope ?? null,
                    versionOriginKeyEnvelope: item.currentVersion?.originKeyEnvelope ?? null,
                    versionOriginSignature: item.currentVersion?.originSignature ?? null,
                    versionRekeySignature: item.currentVersion?.rekeySignature ?? null,
                    metadataUnopened: item.metadataUnopened,
                    versionUnopened: item.currentVersion?.unopened ?? false,
                    versionId: item.currentVersion?.id ?? null,
                    objectId: item.currentVersion?.objectId ?? null,
                    objectKey: item.currentVersion ? objectKeyOf(item) : null,
                    contentKeyEnvelope: item.currentVersion?.contentKeyEnvelope ?? null,
                    contentNonce: item.currentVersion?.contentNonce ?? null,
                    contentSuite: item.currentVersion?.contentSuite ?? null,
                    contentRoot: item.currentVersion?.contentRoot ?? null,
                    chunkSize: item.currentVersion?.chunkSize ?? null,
                    chunkCount: item.currentVersion?.chunkCount ?? null,
                    plaintextSize: item.currentVersion?.plaintextSize ?? null,
                    ciphertextSize: item.currentVersion?.ciphertextSize ?? null,
                    linkWrote: links.has(item.id),
                    linkAlone: links.get(item.id)?.alone ?? false,
                })),
            );
        }
        return { status: 'ok' as const, report };
    });
}

/*
 * Reports the page of an "add files" link, by whoever is on a visit there. `title` is the sealed
 * title their page showed: the report keeps the server's own, and one that has changed since is
 * refused (`stale`), so the evidence is what they saw and what was put there. The report is about whoever put it, and
 * is never theirs to make (`own`): asked here, where nobody can change the title in between.
 */
export async function createPageReport(visit: Visit, input: ReportFiling & { title: Buffer }) {
    return db.transaction(async (tx) => {
        const found = await visitedLocked(tx, visit);
        if (found.status !== 'ok') return found;
        const { link } = found;
        const { title, ...filing } = input;
        if (!link.title.equals(title)) return { status: 'stale' as const };
        // Nobody signed in, and a title nobody is named for, are both null.
        if (input.reporterUserId !== null && input.reporterUserId === link.titleBy)
            return { status: 'own' as const };
        if (!(await sealedToAll(tx, input.keys))) return { status: 'operators-changed' as const };
        // An item's report names a link too, and a view link may have this one's id.
        const samePage = and(isNull(driveReports.nodeId), eq(driveReports.linkId, link.id));
        const already = await openAlready(tx, input, samePage!);
        if (already) return { status: 'duplicate' as const, reportId: already };
        // Not whoever made the link: a manager may have changed the title since. Nobody, where that isn't
        // known or their account is gone: the link can be ended, and no one suspended.
        const [by] = link.titleBy
            ? await tx.select({ email: users.email }).from(users).where(eq(users.id, link.titleBy))
            : [];
        const report = await fileRow(tx, filing, {
            workspaceId: link.workspaceId,
            linkId: link.id,
            pageTitle: link.title,
            uploaderUserId: link.titleBy,
            uploaderEmail: by?.email ?? null,
            // There are no bytes to copy.
            evidenceStatus: 'skipped',
        });
        if (!report) return { status: 'conflict' as const };
        return { status: 'ok' as const, report };
    });
}

/* Object keys are "ws/{workspaceId}/{objectId}" everywhere; the snapshot spells them out so it needs no join later. */
function objectKeyOf(item: NodeRow & { currentVersion: VersionRow | null }) {
    return `ws/${item.workspaceId}/${item.currentVersion!.objectId}`;
}

/* ------------------------------------------------------------------------- */
/* Triage                                                                     */
/* ------------------------------------------------------------------------- */

export async function listReports(input: {
    /* 'held' is any report under a hold, whatever its status. */
    status?: ReportStatus | 'all' | 'held';
    category?: ReportCategory;
    limit?: number;
}) {
    const status = input.status ?? 'open';
    const query = db
        .select()
        .from(driveReports)
        .where(
            and(
                status === 'all'
                    ? undefined
                    : status === 'held'
                      ? isNotNull(driveReports.heldAt)
                      : eq(driveReports.status, status),
                input.category ? eq(driveReports.category, input.category) : undefined,
            ),
        )
        .orderBy(status === 'open' ? asc(driveReports.createdAt) : desc(driveReports.updatedAt))
        .limit(Math.min(input.limit ?? 200, 500));
    return query;
}

export async function countReports() {
    const [row] = await db
        .select({
            open: sql<number>`count(*) filter (where ${driveReports.status} = 'open')`.mapWith(
                Number,
            ),
            held: sql<number>`count(*) filter (where ${driveReports.heldAt} is not null)`.mapWith(
                Number,
            ),
            total: sql<number>`count(*)`.mapWith(Number),
        })
        .from(driveReports);
    return row ?? { open: 0, held: 0, total: 0 };
}

export async function getReport(reportId: string) {
    const [report] = await db.select().from(driveReports).where(eq(driveReports.id, reportId));
    if (!report) return null;
    const events = await db
        .select()
        .from(driveReportEvents)
        .where(eq(driveReportEvents.reportId, reportId))
        .orderBy(asc(driveReportEvents.createdAt), asc(driveReportEvents.id));
    const [uploader] = report.uploaderUserId
        ? await db
              .select({ suspendedAt: users.suspendedAt })
              .from(users)
              .where(eq(users.id, report.uploaderUserId))
        : [];
    /* What the review page says of single items: what came through a link, and what was removed. */
    const marked = await db
        .select({
            nodeId: driveReportItems.nodeId,
            linkWrote: driveReportItems.linkWrote,
            linkAlone: driveReportItems.linkAlone,
            removedAt: driveReportItems.removedAt,
        })
        .from(driveReportItems)
        .where(
            and(
                eq(driveReportItems.reportId, reportId),
                sql`(link_wrote or removed_at is not null)`,
            ),
        )
        .orderBy(asc(driveReportItems.nodeId));
    return { report, events, uploader: uploader ?? null, marked };
}

/*
 * What removing these items of a report would take (goesWith). Null when one of them isn't in its
 * snapshot: nobody names what no operator was shown.
 */
export async function countRemoval(reportId: string, nodeIds: string[]) {
    return db.transaction(async (tx) => {
        const report = await lockReport(tx, reportId);
        if (!report || !(await inSnapshot(tx, reportId, nodeIds))) return null;
        return goesWith(tx, report.workspaceId, nodeIds, reportId);
    });
}
/*
 * Says of each item of the snapshot that went with these: one of them, or in one, there and then. Not
 * of one that was deleted for good before, or had been moved out.
 */
async function markRemoved(tx: Tx, reportId: string, nodeIds: string[]) {
    await tx.execute(sql`
        with recursive up as (
            select n.id as item, n.id, n.parent_id, n.purged_at, n.removed_at
            from drive_report_items i join drive_nodes n on n.id = i.node_id
            where i.report_id = ${reportId}
            union all
            select up.item, n.id, n.parent_id, n.purged_at, n.removed_at
            from up join drive_nodes n on n.id = up.parent_id
        ), went as (
            select item from up group by item
            having bool_and(purged_at is null)
               and bool_or(removed_at is not null and id in ${nodeIds})
        )
        update drive_report_items set removed_at = now()
        from went where report_id = ${reportId} and node_id = went.item`);
}
async function inSnapshot(tx: Tx, reportId: string, nodeIds: string[]) {
    const found = await tx.$count(
        driveReportItems,
        and(eq(driveReportItems.reportId, reportId), inArray(driveReportItems.nodeId, nodeIds)),
    );
    return found === new Set(nodeIds).size;
}

/* The envelope sealed to one operator, or null when the report predates them. */
export async function getReportKey(reportId: string, operatorUserId: string) {
    const [row] = await db
        .select({ keyEnvelope: driveReportKeys.keyEnvelope })
        .from(driveReportKeys)
        .where(
            and(
                eq(driveReportKeys.reportId, reportId),
                eq(driveReportKeys.operatorUserId, operatorUserId),
            ),
        );
    return row?.keyEnvelope ?? null;
}

/* Which operators hold a key for the report, against who the operators are now. */
export async function listReportKeyHolders(reportId: string) {
    const [operators, holders] = await Promise.all([
        listOperators(),
        db
            .select({ operatorUserId: driveReportKeys.operatorUserId })
            .from(driveReportKeys)
            .where(eq(driveReportKeys.reportId, reportId)),
    ]);
    const held = new Set(holders.map((row) => row.operatorUserId));
    return operators.map((operator) => ({ ...operator, sealed: held.has(operator.userId) }));
}

/*
 * Keys sealed later by an operator who could open the report, for operators
 * promoted after it was filed. Only current operators are accepted and an
 * existing key is never replaced, so a compromised later seal cannot swap out
 * the one the reporter made.
 */
export async function addReportKeys(
    reportId: string,
    actorUserId: string,
    keys: { operatorUserId: string; keyEnvelope: Buffer }[],
) {
    return db.transaction(async (tx) => {
        const report = await lockReport(tx, reportId);
        if (!report) return { status: 'not-found' as const };
        if (isReleased(report)) return { status: 'released' as const };
        const operators = new Map((await listOperators(tx)).map((o) => [o.userId, o]));
        const accepted = keys.filter((key) => operators.has(key.operatorUserId));
        if (
            accepted.some(
                (key) => !reportKeyHolds(operators.get(key.operatorUserId)!, key.keyEnvelope),
            )
        )
            return { status: 'operators-changed' as const };
        if (!accepted.length) return { status: 'ok' as const, added: 0 };
        const inserted = await tx
            .insert(driveReportKeys)
            .values(
                accepted.map((key) => ({
                    reportId,
                    operatorUserId: key.operatorUserId,
                    keyEnvelope: key.keyEnvelope,
                })),
            )
            .onConflictDoNothing()
            .returning({ operatorUserId: driveReportKeys.operatorUserId });
        if (inserted.length)
            await tx.insert(driveReportEvents).values({
                reportId,
                actorUserId,
                action: 'resealed',
                note: `${inserted.length} more operator${inserted.length === 1 ? '' : 's'} can open it`,
            });
        return { status: 'ok' as const, added: inserted.length };
    });
}

export async function addReportEvent(
    reportId: string,
    actorUserId: string | null,
    action: string,
    note: string | null = null,
) {
    const [row] = await db
        .insert(driveReportEvents)
        .values({ reportId, actorUserId, action, note })
        .returning();
    return row!;
}

/* The snapshot as a listing: the folder, its chain up to the reported node, and its children. */
export async function listReportChildren(reportId: string, parentId: string) {
    const [folder] = await db
        .select()
        .from(driveReportItems)
        .where(and(eq(driveReportItems.reportId, reportId), eq(driveReportItems.nodeId, parentId)));
    if (!folder || folder.kind !== 'folder') return null;
    const children = await db
        .select()
        .from(driveReportItems)
        .where(
            and(eq(driveReportItems.reportId, reportId), eq(driveReportItems.parentId, parentId)),
        )
        .orderBy(asc(driveReportItems.nodeId));
    const ancestors: RawReportItemRow[] = [];
    let cursor = folder.parentId;
    while (cursor && ancestors.length < REPORT_ITEM_CAP) {
        const [row] = await db
            .select()
            .from(driveReportItems)
            .where(
                and(eq(driveReportItems.reportId, reportId), eq(driveReportItems.nodeId, cursor)),
            );
        if (!row) break;
        ancestors.unshift(row);
        cursor = row.parentId;
    }
    const signed = withSigners([folder, ...ancestors, ...children]);
    return {
        folder: signed[0]!,
        ancestors: signed.slice(1, 1 + ancestors.length),
        children: signed.slice(1 + ancestors.length),
    };
}

export async function getReportItem(reportId: string, nodeId: string) {
    const [row] = await db
        .select()
        .from(driveReportItems)
        .where(and(eq(driveReportItems.reportId, reportId), eq(driveReportItems.nodeId, nodeId)));
    return row ? withSigners([row])[0]! : null;
}

export async function getReportVersions(reportId: string, versionIds: string[]) {
    if (!versionIds.length) return [];
    return withSigners(
        await db
            .select()
            .from(driveReportItems)
            .where(
                and(
                    eq(driveReportItems.reportId, reportId),
                    inArray(driveReportItems.versionId, versionIds),
                ),
            ),
    );
}

/*
 * Closed without a hold: what the report held is released, for good. Its
 * operator keys are deleted, nothing serves its content any more, and no
 * operator can resolve, hold, reopen or re-seal it again; a report about the
 * same thing has to be filed anew. `released_at` records it, so a later write
 * to the status or the hold cannot quietly undo it.
 */
export function isReleased(report: { releasedAt: Date | null }) {
    return report.releasedAt !== null;
}

/*
 * The report row, locked for the rest of the transaction, so a release and
 * another operator's write to the same report happen one after the other.
 */
async function lockReport(tx: Tx, reportId: string) {
    const [report] = await tx
        .select({
            workspaceId: driveReports.workspaceId,
            nodeId: driveReports.nodeId,
            linkId: driveReports.linkId,
            status: driveReports.status,
            heldAt: driveReports.heldAt,
            releasedAt: driveReports.releasedAt,
        })
        .from(driveReports)
        .where(eq(driveReports.id, reportId))
        .for('update');
    return report ?? null;
}

/*
 * Deletes what lets anyone open a released report, and what it kept about
 * people: who reported it (the account, or the anonymous reporter's address
 * and email, and the share they saw it through, which names them too), their
 * reason in their own words, and the uploader's email. A page's title goes with
 * them. Its evidence requests go too, and the worker purges the evidence copy. The snapshot in
 * `drive_report_items` loses its envelopes, signatures and who wrote what;
 * what stays is the tree's shape and the object ids the evidence purge needs
 * to find the copies it deletes. The audit trail stays, without the reporter
 * as the actor of the "reported" entry.
 */
async function release(tx: Tx, reportId: string, now: Date) {
    await tx.delete(driveReportKeys).where(eq(driveReportKeys.reportId, reportId));
    // Pending ones would be answered with URLs to a copy the purge is about to delete.
    await tx.delete(driveReportRequests).where(eq(driveReportRequests.reportId, reportId));
    await tx
        .update(driveReportItems)
        .set({
            keyEnvelope: null,
            metadataEnvelope: null,
            contentKeyEnvelope: null,
            contentNonce: null,
            contentRoot: null,
            metadataSignerId: null,
            metadataSignature: null,
            versionSignerId: null,
            versionSignature: null,
            metadataOriginSignerId: null,
            metadataOriginEnvelope: null,
            metadataOriginKeyEnvelope: null,
            metadataOriginSignature: null,
            metadataRekeySignature: null,
            versionOriginSignerId: null,
            versionOriginEnvelope: null,
            versionOriginKeyEnvelope: null,
            versionOriginSignature: null,
            versionRekeySignature: null,
        })
        .where(eq(driveReportItems.reportId, reportId));
    await tx
        .update(driveReportEvents)
        .set({ actorUserId: null })
        .where(
            and(eq(driveReportEvents.reportId, reportId), eq(driveReportEvents.action, 'reported')),
        );
    const [report] = await tx
        .update(driveReports)
        .set({
            heldAt: null,
            releasedAt: now,
            reason: null,
            reporterUserId: null,
            reporterAddressHash: null,
            reporterEmail: null,
            uploaderEmail: null,
            shareId: null,
            pageTitle: null,
            updatedAt: now,
        })
        .where(eq(driveReports.id, reportId))
        .returning();
    return report!;
}

export type Resolution =
    | { status: 'dismissed'; hold: boolean }
    /*
     * Which items of the snapshot, the reported one or some in it, and what the operator was told
     * would go: how many that people put there, and the newest change among them (goesWith).
     */
    | { status: 'removed'; hold: boolean; nodeIds: string[]; peoples: number; latest: number }
    /* For a page, and only there: its link ends. */
    | { status: 'link-ended'; hold: boolean }
    | { status: 'filed'; filedWith: string; filedReference: string | null };

/*
 * Closes an open report; a filed one is always held, since someone else now
 * relies on the bytes. Removal takes what the operator named down in the same
 * transaction: trashed, unrestorable, every share and link on it revoked. It is
 * refused when what would go isn't what the operator was told of:
 * a stranger who can add to a folder, and then reports it, must not have
 * anybody's own files taken with what they added. A report that is
 * already closed is refused rather than closed again, so a second resolve can
 * neither turn a release back into a hold nor take content down after the fact.
 *
 * A page has nothing to remove but its link, which ends as when its maker turns it off: the folder,
 * what was added and what waits stay. So a page report never reaches the removal of items, nor an
 * item's the ending of one link (`other-kind`).
 */
export async function resolveReport(reportId: string, actorUserId: string, resolution: Resolution) {
    return db.transaction(async (tx) => {
        const current = await lockReport(tx, reportId);
        if (!current) return { status: 'not-found' as const };
        if (isReleased(current)) return { status: 'released' as const };
        if (current.status !== 'open') return { status: 'closed' as const };
        const page = current.nodeId === null;
        if (resolution.status === (page ? 'removed' : 'link-ended'))
            return { status: 'other-kind' as const };
        // What the record says of a link that wasn't there to end.
        let unended = '';
        if (resolution.status === 'link-ended') {
            if (!(await lockForRevocation(tx, current.workspaceId))) unended = 'the drive is gone';
            else if (!(await endAddLinks(tx, eq(driveAddLinks.id, current.linkId!))))
                unended = 'already off';
        }
        if (resolution.status === 'removed') {
            const { workspaceId } = current;
            const { nodeIds } = resolution;
            if (!(await inSnapshot(tx, reportId, nodeIds)))
                return { status: 'not-in-report' as const };
            // Before the count, so that nobody puts more there between it and the removal.
            await lockWorkspace(tx, workspaceId);
            const { peoples, latest } = await goesWith(tx, workspaceId, nodeIds, reportId);
            if (peoples > resolution.peoples || latest > resolution.latest)
                return { status: 'changed' as const };
            const { removed, shares, links } = await removeNodesIn(tx, workspaceId, nodeIds);
            await markRemoved(tx, reportId, nodeIds);
            // Two events in one transaction: the clock, not now(), keeps them in order.
            await tx.insert(driveReportEvents).values({
                reportId,
                actorUserId,
                createdAt: sql`clock_timestamp()`,
                action: 'content-removed',
                note: removed
                    ? `${removed} removed, ${shares} shares and ${links} links revoked`
                    : 'already gone',
            });
        }
        const now = new Date();
        const hold = resolution.status === 'filed' ? true : resolution.hold;
        let [report] = await tx
            .update(driveReports)
            .set({
                status: resolution.status === 'link-ended' ? 'removed' : resolution.status,
                heldAt: hold ? (current.heldAt ?? now) : null,
                filedWith: resolution.status === 'filed' ? resolution.filedWith : undefined,
                filedReference:
                    resolution.status === 'filed' ? resolution.filedReference : undefined,
                resolvedAt: now,
                resolvedBy: actorUserId,
                updatedAt: now,
            })
            .where(eq(driveReports.id, reportId))
            .returning();
        if (!hold) report = await release(tx, reportId, now);
        await tx.insert(driveReportEvents).values({
            reportId,
            actorUserId,
            createdAt: sql`clock_timestamp()`,
            action: resolution.status,
            note:
                resolution.status === 'filed'
                    ? [resolution.filedWith, resolution.filedReference].filter(Boolean).join(' · ')
                    : [unended, hold && 'kept on hold'].filter(Boolean).join(' · ') || null,
        });
        return { status: 'ok' as const, report: report! };
    });
}

/* Holds or lets go; letting go of a closed report releases it. */
export async function setReportHold(reportId: string, actorUserId: string, held: boolean) {
    return db.transaction(async (tx) => {
        const current = await lockReport(tx, reportId);
        if (!current) return { status: 'not-found' as const };
        if (isReleased(current)) return { status: 'released' as const };
        const now = new Date();
        let [report] = await tx
            .update(driveReports)
            .set({ heldAt: held ? (current.heldAt ?? now) : null, updatedAt: now })
            .where(eq(driveReports.id, reportId))
            .returning();
        if (!held && current.status !== 'open') report = await release(tx, reportId, now);
        await tx.insert(driveReportEvents).values({
            reportId,
            actorUserId,
            action: held ? 'held' : 'released',
        });
        return { status: 'ok' as const, report: report! };
    });
}

/* Reopens a closed report that is still held; an open one is left as it is. */
export async function reopenReport(reportId: string, actorUserId: string) {
    return db.transaction(async (tx) => {
        const current = await lockReport(tx, reportId);
        if (!current) return { status: 'not-found' as const };
        if (isReleased(current)) return { status: 'released' as const };
        if (current.status === 'open') {
            const [report] = await tx
                .select()
                .from(driveReports)
                .where(eq(driveReports.id, reportId));
            return { status: 'ok' as const, report: report! };
        }
        const [report] = await tx
            .update(driveReports)
            .set({ status: 'open', resolvedAt: null, resolvedBy: null, updatedAt: new Date() })
            .where(eq(driveReports.id, reportId))
            .returning();
        await tx.insert(driveReportEvents).values({ reportId, actorUserId, action: 'reopened' });
        return { status: 'ok' as const, report: report! };
    });
}

/* ------------------------------------------------------------------------- */
/* Holds and evidence                                                         */
/* ------------------------------------------------------------------------- */

/*
 * Objects an open or held report names: the deletion outbox leaves these where they are. By key, as an
 * outbox row may have an id of its own (the migration copy_marks). An item with a version always has
 * the key; the table doesn't ask that of one with an object alone, so there it is spelled out.
 */
export function heldObjectCondition(objectKeyColumn: { getSQL(): unknown }) {
    return sql`not exists (
        select 1 from ${driveReportItems} i
        join ${driveReports} r on r.id = i.report_id
        where coalesce(i.object_key, 'ws/' || r.workspace_id || '/' || i.object_id) = ${objectKeyColumn}
          and (r.status = 'open' or r.held_at is not null)
    )`;
}

/*
 * Workspaces no open or held report names: a deleted family folder's purge
 * leaves the others where they are, with everything in them (nodes, records,
 * origin drops), until the report lets go. The report of a page holds nothing.
 */
export function unheldWorkspaceCondition(workspaceIdColumn: { getSQL(): unknown }) {
    return sql`not exists (
        select 1 from ${driveReports} r
        where r.workspace_id = ${workspaceIdColumn} and r.node_id is not null
          and (r.status = 'open' or r.held_at is not null)
    )`;
}

export async function isObjectHeld(objectId: string) {
    const [row] = await db
        .select({ id: driveReportItems.reportId })
        .from(driveReportItems)
        .innerJoin(driveReports, eq(driveReports.id, driveReportItems.reportId))
        .where(
            and(
                eq(driveReportItems.objectId, objectId),
                or(eq(driveReports.status, 'open'), sql`${driveReports.heldAt} is not null`),
            ),
        )
        .limit(1);
    return Boolean(row);
}

/*
 * Reports whose evidence is not copied yet, oldest first: new ones, and ones a
 * run failed on, which are tried again. A released report is never copied.
 */
export async function listReportsAwaitingEvidence(limit = 20) {
    return db
        .select({ id: driveReports.id, evidenceStatus: driveReports.evidenceStatus })
        .from(driveReports)
        .where(
            and(
                inArray(driveReports.evidenceStatus, ['pending', 'failed']),
                isNull(driveReports.releasedAt),
            ),
        )
        .orderBy(asc(driveReports.createdAt))
        .limit(limit);
}

export async function listReportObjectsToCopy(reportId: string) {
    return db
        .select({
            nodeId: driveReportItems.nodeId,
            objectId: driveReportItems.objectId,
            objectKey: driveReportItems.objectKey,
        })
        .from(driveReportItems)
        .where(
            and(
                eq(driveReportItems.reportId, reportId),
                sql`${driveReportItems.objectKey} is not null`,
                isNull(driveReportItems.evidenceCopiedAt),
            ),
        )
        .orderBy(asc(driveReportItems.depth), asc(driveReportItems.nodeId));
}

export async function markReportItemCopied(reportId: string, nodeId: string) {
    await db
        .update(driveReportItems)
        .set({ evidenceCopiedAt: new Date() })
        .where(and(eq(driveReportItems.reportId, reportId), eq(driveReportItems.nodeId, nodeId)));
}

export async function setEvidenceStatus(reportId: string, status: EvidenceStatus) {
    await db
        .update(driveReports)
        .set({ evidenceStatus: status, updatedAt: new Date() })
        .where(eq(driveReports.id, reportId));
}

/*
 * Released, however it closed: the copy has no reason to exist and goes. A
 * copy that failed partway, or was cut short by the release, may have left some
 * objects behind, so anything not yet purged or skipped is listed.
 */
export async function listReportsForEvidencePurge(limit = 20) {
    return db
        .select({ id: driveReports.id })
        .from(driveReports)
        .where(
            and(
                isNotNull(driveReports.releasedAt),
                inArray(driveReports.evidenceStatus, ['pending', 'copied', 'failed']),
            ),
        )
        .orderBy(asc(driveReports.updatedAt))
        .limit(limit);
}

export async function listReportObjectsCopied(reportId: string) {
    return db
        .select({
            nodeId: driveReportItems.nodeId,
            objectId: driveReportItems.objectId,
            versionId: driveReportItems.versionId,
        })
        .from(driveReportItems)
        .where(
            and(
                eq(driveReportItems.reportId, reportId),
                sql`${driveReportItems.evidenceCopiedAt} is not null`,
            ),
        );
}

/*
 * Every object a report names, for the purge: whether it was copied or not. A worker that was stopped, or got no answer,
 * may have made a copy and told nobody, and deleting what isn't there does no harm.
 */
export async function listReportObjects(reportId: string) {
    const rows = await db
        .selectDistinct({ objectId: driveReportItems.objectId })
        .from(driveReportItems)
        .where(and(eq(driveReportItems.reportId, reportId), isNotNull(driveReportItems.objectId)));
    return rows.map(({ objectId }) => objectId!);
}

export async function clearReportItemCopies(reportId: string) {
    await db
        .update(driveReportItems)
        .set({ evidenceCopiedAt: null })
        .where(eq(driveReportItems.reportId, reportId));
}

/* ------------------------------------------------------------------------- */
/* Evidence requests                                                          */
/* ------------------------------------------------------------------------- */

export type EvidenceRequestRow = typeof driveReportRequests.$inferSelect;

export async function createEvidenceRequest(reportId: string, requestedBy: string) {
    return db.transaction(async (tx) => {
        const [report] = await tx
            .select({
                evidenceStatus: driveReports.evidenceStatus,
                releasedAt: driveReports.releasedAt,
            })
            .from(driveReports)
            .where(eq(driveReports.id, reportId))
            .for('update');
        if (!report) return { status: 'not-found' as const };
        if (isReleased(report)) return { status: 'released' as const };
        if (report.evidenceStatus !== 'copied')
            return { status: 'no-evidence' as const, evidenceStatus: report.evidenceStatus };
        const [request] = await tx
            .insert(driveReportRequests)
            .values({ reportId, requestedBy })
            .returning();
        await tx.insert(driveReportEvents).values({
            reportId,
            actorUserId: requestedBy,
            action: 'evidence-requested',
        });
        return { status: 'ok' as const, request: request! };
    });
}

/* A request of a report that is not released; a release deletes them, this only closes the gap. */
export async function getEvidenceRequest(reportId: string, requestId: string) {
    const [row] = await db
        .select({ request: driveReportRequests })
        .from(driveReportRequests)
        .innerJoin(driveReports, eq(driveReports.id, driveReportRequests.reportId))
        .where(
            and(
                eq(driveReportRequests.id, requestId),
                eq(driveReportRequests.reportId, reportId),
                isNull(driveReports.releasedAt),
            ),
        );
    return row?.request ?? null;
}

export async function listPendingEvidenceRequests(limit = 20) {
    const rows = await db
        .select({ request: driveReportRequests })
        .from(driveReportRequests)
        .innerJoin(driveReports, eq(driveReports.id, driveReportRequests.reportId))
        .where(and(eq(driveReportRequests.status, 'pending'), isNull(driveReports.releasedAt)))
        .orderBy(asc(driveReportRequests.createdAt))
        .limit(limit);
    return rows.map((row) => row.request);
}

export async function answerEvidenceRequest(
    requestId: string,
    answer:
        | { status: 'ready'; urls: Record<string, string>; urlExpiresAt: Date }
        | { status: 'failed'; error: string },
) {
    const [row] = await db
        .update(driveReportRequests)
        .set({
            status: answer.status,
            urls: answer.status === 'ready' ? answer.urls : null,
            urlExpiresAt: answer.status === 'ready' ? answer.urlExpiresAt : null,
            error: answer.status === 'failed' ? answer.error : null,
            answeredAt: new Date(),
        })
        .where(
            and(
                eq(driveReportRequests.id, requestId),
                eq(driveReportRequests.status, 'pending'),
                // Released while the worker was presigning: the answer is dropped, not served.
                sql`not exists (select 1 from ${driveReports} r where r.id = ${driveReportRequests.reportId} and r.released_at is not null)`,
            ),
        )
        .returning();
    return row ?? null;
}

/* Answered requests older than a day carry expired URLs and go. */
export async function deleteStaleEvidenceRequests() {
    const rows = await db
        .delete(driveReportRequests)
        .where(sql`${driveReportRequests.createdAt} < now() - interval '1 day'`)
        .returning({ id: driveReportRequests.id });
    return rows.length;
}
