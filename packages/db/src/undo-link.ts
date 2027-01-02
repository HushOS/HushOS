import { and, count, eq, inArray, isNull, lte, max, sql } from 'drizzle-orm';
import { dropSentFiles, endAddLinks } from './add-links-end';
import { db } from './client';
import { lockWorkspace, markTrashed, MAX_NODE_BATCH, moreChangeSeqs, type Tx } from './drive';
import { mayEnd } from './family-shares';
import { driveAddLinks, driveNodes, driveSentFiles } from './schema';

/*
 * "Turn off and undo" of a link that lets people add files (docs/editable-links-design.md 8): what
 * was taken in and is still the link's alone goes to the Trash, and what waits is deleted. What
 * somebody has done something with since is theirs, and stays.
 */

/*
 * The files these links brought that are in the drive and outside the Trash, and whether each is
 * still its link's alone: nobody else has changed, moved, shared or linked it since (`others_seq`,
 * drive_nodes) or is uploading onto it now. Files only: a link that adds files makes no folders.
 *
 * One in a folder that is in the Trash isn't counted. It would come back with the folder, and can
 * be undone then.
 */
const brought = (linkIds: string[]) => sql`
    with recursive brought as (
        select distinct v.writer_link as link, n.id, n.parent_id,
               n.others_seq is null and not exists (
                   select 1 from drive_uploads u
                   where u.node_id = n.id and u.status in ('open', 'completing', 'conflicted')
               ) as alone
        from file_versions v join drive_nodes n on n.id = v.node_id
        where v.writer_link in ${linkIds} and v.status = 'ready' and n.created_link = v.writer_link
          and n.trashed_at is null and n.purged_at is null
    ),
    above as (
        select distinct parent_id as folder, parent_id as at from brought
        union all
        select above.folder, up.parent_id from above join drive_nodes up on up.id = above.at
        where up.parent_id is not null
    ),
    gone as (
        select above.folder from above join drive_nodes up on up.id = above.at
        where up.trashed_at is not null or up.purged_at is not null
    ),
    there as (select * from brought where parent_id not in (select folder from gone))`;

const SNAPSHOT = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

export type LinkUndo = {
    linkId: string;
    /* Null once their account is gone, in a family's folder. */
    makerUserId: string | null;
    /* Null while it is live, and past its date until the worker has ended it. */
    endedAt: Date | null;
    /* The choice it waits for, as an undo names it: past its date too, until it is ended. */
    since: Date | null;
    /* What would go to the Trash, */
    files: number;
    /* what somebody has changed since and stays, */
    changed: number;
    /* and what waits to be taken in, which is deleted: */
    waiting: number;
    /* when the last of those came, for the undo to delete none that came after. Null without one. */
    waitingUntil: Date | null;
};

/*
 * The links of a folder, live or ended, with something to undo that `userId` may undo: its maker's,
 * or a family manager's, as for turning one off. Always in the same order. All of it from one look:
 * a file taken in meanwhile is counted once, where it was.
 */
export async function listUndo(workspaceId: string, nodeId: string, userId: string) {
    return db.transaction(async (tx): Promise<LinkUndo[]> => {
        const links = await tx
            .select({
                linkId: driveAddLinks.id,
                makerUserId: driveAddLinks.makerUserId,
                endedAt: driveAddLinks.revokedAt,
                since: driveAddLinks.choiceSince,
            })
            .from(driveAddLinks)
            .where(
                and(eq(driveAddLinks.workspaceId, workspaceId), eq(driveAddLinks.nodeId, nodeId)),
            )
            .orderBy(driveAddLinks.createdAt, driveAddLinks.id);
        if (!links.length) return [];
        const { rows } = await tx.execute<{ link: string; files: number; changed: number }>(sql`
            ${brought(links.map(({ linkId }) => linkId))}
            select link, (count(*) filter (where alone))::int as files,
                   (count(*) filter (where not alone))::int as changed
            from there group by link`);
        const counts = new Map(rows.map(({ link, files, changed }) => [link, { files, changed }]));
        const waits = await tx
            .select({
                link: driveSentFiles.linkId,
                waiting: count(),
                waitingUntil: max(driveSentFiles.receivedAt),
            })
            .from(driveSentFiles)
            .where(
                and(
                    inArray(
                        driveSentFiles.linkId,
                        links.map(({ linkId }) => linkId),
                    ),
                    eq(driveSentFiles.status, 'waiting'),
                ),
            )
            .groupBy(driveSentFiles.linkId);
        const waitingOf = new Map(waits.map(({ link, ...at }) => [link, at]));
        const found: LinkUndo[] = [];
        for (const link of links) {
            const { files, changed } = counts.get(link.linkId) ?? { files: 0, changed: 0 };
            const waits = waitingOf.get(link.linkId) ?? { waiting: 0, waitingUntil: null };
            if (!files && !waits.waiting) continue;
            if (await mayEnd(tx, workspaceId, userId, link.makerUserId))
                found.push({ ...link, files, changed, ...waits });
        }
        return found;
    }, SNAPSHOT);
}

/*
 * Turns the link off if it is on, so that nothing races this, deletes what waits and came by
 * `waitingUntil` (what the person was told of; null for none), and moves up to MAX_NODE_BATCH of its files to the Trash. `more` says to ask again. Everything is looked at anew
 * each time, under the lock every write to the drive takes: broken off it goes on where it stopped,
 * and done twice it does nothing more. `since` is the choice it was shown with, as `stopAddLink` has it; one that
 * has ended waits for none.
 */
export async function undoLink(
    workspaceId: string,
    linkId: string,
    userId: string,
    waitingUntil: Date | null,
    since: Date | null,
) {
    return db.transaction(async (tx) => {
        const seq = await lockWorkspace(tx, workspaceId, userId);
        const [link] = await tx
            .select({
                makerUserId: driveAddLinks.makerUserId,
                revokedAt: driveAddLinks.revokedAt,
                since: driveAddLinks.choiceSince,
            })
            .from(driveAddLinks)
            .where(and(eq(driveAddLinks.id, linkId), eq(driveAddLinks.workspaceId, workspaceId)))
            .for('update');
        if (!link) return { status: 'not-found' as const };
        if (!(await mayEnd(tx, workspaceId, userId, link.makerUserId)))
            return { status: 'forbidden' as const };
        if (!link.revokedAt && link.since?.getTime() !== since?.getTime())
            return { status: 'stale' as const };
        await endAddLinks(tx, eq(driveAddLinks.id, linkId));
        // One still on its way is the worker's to close, as for every link that ends.
        const deleted = waitingUntil
            ? await dropSentFiles(
                  tx,
                  and(
                      eq(driveSentFiles.linkId, linkId),
                      eq(driveSentFiles.status, 'waiting'),
                      lte(driveSentFiles.receivedAt, waitingUntil),
                  )!,
              )
            : 0;
        const found = await alone(tx, linkId);
        const ids = found.length ? await stillAlone(tx, found) : [];
        if (ids.length) {
            await moreChangeSeqs(tx, workspaceId, ids.length);
            await markTrashed(tx, ids, seq + 1, new Date());
        }
        return {
            status: 'ok' as const,
            deleted,
            trashed: ids.length,
            more: found.length === MAX_NODE_BATCH,
        };
    });
}
async function alone(tx: Tx, linkId: string) {
    const { rows } = await tx.execute<{ id: string }>(sql`
        ${brought([linkId])}
        select id from there where alone order by id limit ${MAX_NODE_BATCH}`);
    return rows.map(({ id }) => id);
}
/*
 * Asked again of each row once it is held, for a writer that took no lock on the drive: until this
 * commits, nobody else can change one of these. Before their numbers are taken, so that none is spare.
 */
async function stillAlone(tx: Tx, ids: string[]) {
    const rows = await tx
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(
            and(
                inArray(driveNodes.id, ids),
                isNull(driveNodes.othersSeq),
                isNull(driveNodes.trashedAt),
            ),
        )
        .orderBy(driveNodes.id)
        .for('no key update');
    return rows.map(({ id }) => id);
}
