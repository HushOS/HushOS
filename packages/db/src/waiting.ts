import { and, count, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import { mayDelete } from './deletes';
import { pathOf, staysSince, walkAll, type Tx } from './drive';
import { heldBy } from './membership';
import { driveAddLinks, driveSentFiles } from './schema';

/*
 * What waits, sent through links that let people add files, where somebody deletes for good
 * (docs/editable-links-design.md 19): it goes with the folder, whoever made the link. So they are told how
 * many there are, from everybody's links, and send that back, link by link; a delete that would take more is
 * refused whole, and asked again with the number there is.
 */

/*
 * What somebody is told of one link: how many wait, and when the last of them came, the database's own text, to the
 * microsecond and in UTC, so two compare as text. By link, so that each is compared with itself. The
 * moment is the link's last use as that file came (sent-files.ts, finishReceiving), and the next one's is later,
 * whatever a clock says and whatever was taken in or deleted since. A link that ended takes none again. So no later moment means no other file.
 */
export type WaitingTold = { linkId: string; files: number; until: string };
export type WaitingLink = WaitingTold & {
    workspaceId: string;
    nodeId: string;
    /* The link's folder first, then every folder above it, and which of those are in the Trash. */
    path: string[];
    trashed: string[];
};

/*
 * Every link with some, of those on folders that `goes` says go. Not of a folder that was deleted for good, whose
 * contents are still to follow. The files are counted last, for those links alone: emptying the Trash asks this of
 * each item, and a link holds up to a thousand.
 */
async function waitingLinks(
    tx: Tx,
    which: SQL,
    goes: (at: Pick<WaitingLink, 'path' | 'trashed'>) => boolean = () => true,
): Promise<WaitingLink[]> {
    const links = await tx
        .select({
            linkId: driveAddLinks.id,
            workspaceId: driveAddLinks.workspaceId,
            nodeId: driveAddLinks.nodeId,
        })
        .from(driveAddLinks)
        .where(and(gt(driveAddLinks.waiting, 0), which));
    if (!links.length) return [];
    const walks = await walkAll(tx, [...new Set(links.map(({ nodeId }) => nodeId))]);
    const going = links.flatMap((link) => {
        const walk = walks.get(link.nodeId);
        if (!walk || walk.purged) return [];
        const own = walk.node.trashed_at ? [link.nodeId] : [];
        const at = { path: pathOf(walk), trashed: [...own, ...walk.trashedAncestors] };
        return goes(at) ? [{ ...link, ...at }] : [];
    });
    if (!going.length) return [];
    const counts = await tx
        .select({
            linkId: driveSentFiles.linkId,
            files: count(),
            until: sql<string>`to_char(max(${driveSentFiles.receivedAt}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(driveSentFiles)
        .where(
            and(
                eq(driveSentFiles.status, 'waiting'),
                inArray(
                    driveSentFiles.linkId,
                    going.map(({ linkId }) => linkId),
                ),
            ),
        )
        .groupBy(driveSentFiles.linkId);
    const of = new Map(counts.map((each) => [each.linkId, each]));
    return going.flatMap((link) => {
        const some = of.get(link.linkId);
        return some ? [{ ...link, ...some }] : [];
    });
}

/*
 * Those in the Trash, but for what `staying` says stays of the folders put there by themselves.
 */
async function waitingInTrash(
    tx: Tx,
    which: SQL,
    staying: (ids: string[]) => Promise<ReadonlySet<string>>,
) {
    const links = await waitingLinks(tx, which, ({ trashed }) => trashed.length > 0);
    if (!links.length) return [];
    const stays = await staying([...new Set(links.flatMap(({ trashed }) => trashed))]);
    return links.filter(({ trashed }) => trashed.some((id) => !stays.has(id)));
}

/*
 * Every folder that files sent through a link of `which` wait for, and every folder above one: what the clean-up of
 * the Trash passes over, however old it is, until they are taken in or somebody deletes them. Up from the links, which
 * are few, and never down through the Trash; each folder looked up by its id (`limit`), or with some hundred links
 * all of drive_nodes is read for it, under the lock too. `waiting` is the count that drive_sent_files' trigger keeps.
 */
export const withWaiting = (which: SQL = sql`true`) => sql`
    with recursive up as (
        select l.node_id as id from drive_add_links l where l.waiting > 0 and ${which}
        union
        select above.parent_id from up cross join lateral (
            select n.parent_id from drive_nodes n where n.id = up.id limit 1
        ) above where above.parent_id is not null
    )
    select id from up`;

/* Whether any wait for the folder or for one in it, in the Trash too. */
export async function hasWaitingIn(tx: Tx, workspaceId: string, nodeId: string) {
    const { rows } = await tx.execute<{ has: boolean }>(
        sql`select ${nodeId}::uuid in (${withWaiting(sql`l.workspace_id = ${workspaceId}`)}) as has`,
    );
    return rows[0]!.has;
}

/*
 * What `userId` is told: each link with some on a folder they may delete for good, in every drive they hold. Those
 * are links they can read of anyway, with all that waits in the drives they hold (take-in.ts, `everyone`).
 * `trash`: only what emptying that drive's Trash takes, with the `upTo` the emptying is to have (emptyTrash).
 */
export async function waitingCounts(
    userId: string,
    trash?: { workspaceId: string; upTo: number | undefined },
) {
    return db.transaction(
        async (tx) => {
            const held = inArray(driveAddLinks.workspaceId, heldBy(tx, userId));
            const found = trash
                ? await waitingInTrash(
                      tx,
                      and(held, eq(driveAddLinks.workspaceId, trash.workspaceId))!,
                      staysSince(tx, trash.workspaceId, trash.upTo),
                  )
                : await waitingLinks(tx, held);
            const told: WaitingLink[] = [];
            for (const workspaceId of new Set(found.map((link) => link.workspaceId))) {
                const here = found.filter((link) => link.workspaceId === workspaceId);
                const ids = [...new Set(here.map(({ nodeId }) => nodeId))];
                const theirs = await mayDelete(tx, workspaceId, userId, ids);
                told.push(...here.filter(({ nodeId }) => theirs.has(nodeId)));
            }
            return told;
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}

/*
 * A person's delete, as it goes: what they were told of (undefined from an app that says nothing), and what is found
 * to go with it. Looked at under each drive's lock, which every file that comes takes too, and settled before the
 * transaction commits.
 */
export type Asked = { told: WaitingTold[] | undefined; found: WaitingTold[] };
export const asked = (told: WaitingTold[] | undefined): Asked => ({ told, found: [] });
const find = ({ found }: Asked, links: WaitingLink[]) =>
    found.push(...links.map(({ linkId, files, until }) => ({ linkId, files, until })));

export async function lookAtDrives(tx: Tx, ask: Asked, workspaceIds: string[]) {
    if (!workspaceIds.length) return;
    find(ask, await waitingLinks(tx, inArray(driveAddLinks.workspaceId, workspaceIds)));
}
/* Of these folders and everything in them. */
export async function lookAtFolders(
    tx: Tx,
    ask: Asked,
    workspaceId: string,
    folders: ReadonlySet<string>,
) {
    const here = eq(driveAddLinks.workspaceId, workspaceId);
    find(ask, await waitingLinks(tx, here, ({ path }) => path.some((id) => folders.has(id))));
}
/* Of everything in the drive's Trash, `staying` as above. */
export async function lookAtTrash(
    tx: Tx,
    ask: Asked,
    workspaceId: string,
    staying: (ids: string[]) => Promise<ReadonlySet<string>>,
) {
    find(ask, await waitingInTrash(tx, eq(driveAddLinks.workspaceId, workspaceId), staying));
}

/* More would go than they were told of: thrown, so the transaction leaves everything as it was. */
export class FilesWaitingError extends Error {
    /* What had stopped a plan by then: an account's deletion, or a leave. */
    planStopped: 'account' | 'leave' | null = null;
    constructor(
        /* What waits now in what was to go, and nothing of anywhere else. */
        readonly waiting: WaitingTold[],
        readonly told: boolean,
    ) {
        super('More files wait than whoever deletes them was told of.');
        this.name = 'FilesWaitingError';
    }
}
/* A list that names more than goes is fine: each request of one answer carries all of it. */
export function settle({ told, found }: Asked) {
    const said = new Map(told?.map((link) => [link.linkId, link]));
    const more = found.some(({ linkId, files, until }) => {
        const link = said.get(linkId);
        return !link || files > link.files || until > link.until;
    });
    if (more) throw new FilesWaitingError(found, told !== undefined);
}
