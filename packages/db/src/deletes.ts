import { sql } from 'drizzle-orm';
import type { Tx } from './drive';
import { isHolder } from './kept';

/*
 * Who may delete for good (docs/drive-design.md, "Who may delete for good"): the owner of a personal
 * drive, or a member who manages the family, anything; anyone else only what is theirs alone. Asked
 * in the delete's own transaction, under the workspace's lock.
 *
 * What is theirs alone: they added it and wrote every version it still has (`written_by`; a version
 * whose writer isn't known is nobody's), and the same is true of
 * everything in it, down to the last folder, what is in the Trash on its own included. So deleting
 * your own folder never takes a file somebody else put there, or an edit they made.
 */

/*
 * How many items one look goes through, all that is asked about together. Past it, whatever isn't
 * looked through to the end is left to who holds the drive, and to the Trash's 30 days.
 */
export const MAX_LOOKED_THROUGH = 25_000;

const uuids = (ids: Iterable<string>) =>
    sql`any(string_to_array(${[...ids].join(',')}, ',')::uuid[])`;

async function theirsAlone(
    tx: Tx,
    workspaceId: string,
    userId: string,
    nodeIds: string[],
    most: number,
    /* Which of a file's versions count: all that are there, or not those still on their way. */
    counted = sql`v.status <> 'purged'`,
) {
    const alone = new Set(nodeIds);
    // The asked items each folder of this level is in: one asked for may be inside another.
    let level = new Map<string, string[]>();
    let looked = 0;
    const theirs = sql`(n.created_by is not distinct from ${userId}::uuid and not exists (
        select 1 from file_versions v where v.node_id = n.id and ${counted}
          and v.written_by is distinct from ${userId}::uuid
    )) as theirs`;
    while (alone.size) {
        const first = looked === 0;
        // What is in the Trash on its own isn't in the index on a folder's children, so it is looked
        // up in the workspace's Trash.
        const { rows } = await tx.execute<{
            id: string;
            parent_id: string;
            kind: 'folder' | 'file';
            theirs: boolean;
        }>(
            first
                ? sql`select n.id, n.parent_id, n.kind, ${theirs} from drive_nodes n
                      where n.id = ${uuids(nodeIds)} and n.workspace_id = ${workspaceId}`
                : sql`select n.id, n.parent_id, n.kind, ${theirs} from (
                          select id, parent_id, kind, created_by from drive_nodes
                          where parent_id = ${uuids(level.keys())}
                            and trashed_at is null and purged_at is null
                          union all
                          select id, parent_id, kind, created_by from drive_nodes
                          where workspace_id = ${workspaceId} and trashed_at is not null
                            and purged_at is null and parent_id = ${uuids(level.keys())}
                          limit ${most - looked + 1}
                      ) n`,
        );
        looked += rows.length;
        if (looked > most) {
            // Not looked through to the end, so not known to be theirs.
            const undecided = first ? nodeIds : [...level.values()].flat();
            for (const id of undecided) alone.delete(id);
            break;
        }
        const inside = new Map<string, string[]>();
        for (const row of rows) {
            const within = (first ? [row.id] : level.get(row.parent_id)!).filter((id) =>
                alone.has(id),
            );
            if (!row.theirs) for (const id of within) alone.delete(id);
            // A file is settled here: only what is in a folder can still change the answer.
            else if (within.length && row.kind === 'folder') inside.set(row.id, within);
        }
        if (!rows.length) break;
        level = new Map(
            [...inside]
                .map(([id, within]) => [id, within.filter((one) => alone.has(one))] as const)
                .filter(([, within]) => within.length > 0),
        );
        if (!level.size) break;
    }
    return alone;
}

/* Which of these items this person may delete for good, with everything in them. */
export async function mayDelete(
    tx: Tx,
    workspaceId: string,
    userId: string,
    nodeIds: string[],
    most = MAX_LOOKED_THROUGH,
) {
    if (!nodeIds.length || (await isHolder(tx, workspaceId, userId))) return new Set(nodeIds);
    return theirsAlone(tx, workspaceId, userId, nodeIds, most);
}

/*
 * Which of these files this person may move out of the drive, which deletes each of them here for good: those they may
 * delete. A version still on its way doesn't count: a move never ends while there is one, and goes through if it is
 * given up; if it lands, the file changed and the move is over.
 */
export async function mayMoveOut(tx: Tx, workspaceId: string, userId: string, nodeIds: string[]) {
    if (!nodeIds.length || (await isHolder(tx, workspaceId, userId))) return new Set(nodeIds);
    const finished = sql`v.status = 'ready'`;
    return theirsAlone(tx, workspaceId, userId, nodeIds, MAX_LOOKED_THROUGH, finished);
}
