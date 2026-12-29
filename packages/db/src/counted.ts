import { eq, sql, type SQL } from 'drizzle-orm';
import { versionsEnv } from '@hushos/env/versions';
import { log } from '@hushos/logging';
import { db } from './client';
import { lockWorkspace, type Tx } from './drive';
import { workspaceStorage } from './schema';

/*
 * What a drive's bytes are made of (docs/version-history-design.md 3). `used_bytes` is every ready version's object,
 * once for a file whose versions share it, and every file that waits from a link. `present_bytes` is the objects of
 * the versions that are the files now. What is left is earlier versions.
 */

/* Whether a file that came through an "add files" link (`drive_sent_files`) counts as its own bytes in the drive. */
export const waitsFromLink = (file: SQL) => sql`(${file}.status = 'waiting')`;

/*
 * A drive's bytes without its earlier versions, from its row in `workspace_storage`: what its files are now and what
 * waits from links. All of them where that isn't known, or can't be: more than is used.
 */
export function liveBytes(storage: SQL) {
    const live = sql`${storage}.present_bytes + (
        select coalesce(sum(o.ciphertext_size), 0)::bigint from drive_sent_files f
        join drive_objects o on o.id = f.object_id
        where f.workspace_id = ${storage}.workspace_id and ${waitsFromLink(sql`f`)})`;
    return sql`least(${storage}.used_bytes, coalesce(${live}, ${storage}.used_bytes))`;
}

export type Drift = {
    workspaceId: string;
    usedBytes: bigint;
    computedBytes: bigint;
    /* Null where the drive has not been counted. */
    presentBytes: bigint | null;
    computedPresentBytes: bigint;
};
const wrong = (row: Drift) =>
    row.usedBytes !== row.computedBytes ||
    (row.presentBytes !== null && row.presentBytes !== row.computedPresentBytes);

/* Both counters and what the rows say they are, in one look, of the drives that `which` selects the ids of. */
async function besideRows(tx: Tx | typeof db, which: SQL): Promise<Drift[]> {
    const { rows } = await tx.execute<{
        workspace_id: string;
        used_bytes: string;
        computed: string;
        present_bytes: string | null;
        computed_present: string;
    }>(sql`
        with sampled as materialized (
            select workspace_id, used_bytes, present_bytes from workspace_storage
            where workspace_id in (${which})
        ),
        content as (
            select workspace_id, sum(ciphertext_size) as bytes
            from (
                -- Once for a file whose versions share them (restore.ts); a copy is a file of its own.
                (select distinct on (v.node_id, v.object_id) v.workspace_id, o.ciphertext_size
                 from file_versions v join drive_objects o on o.id = v.object_id
                 where v.status = 'ready' and v.workspace_id in (select workspace_id from sampled))
                union all
                select f.workspace_id, o.ciphertext_size
                from drive_sent_files f join drive_objects o on o.id = f.object_id
                where ${waitsFromLink(sql`f`)} and f.workspace_id in (select workspace_id from sampled)
            ) stored
            group by workspace_id
        ),
        present as (
            select n.workspace_id, sum(o.ciphertext_size) as bytes
            from drive_nodes n
            join file_versions v on v.id = n.current_version_id
            join drive_objects o on o.id = v.object_id
            where n.purged_at is null and n.workspace_id in (select workspace_id from sampled)
            group by n.workspace_id
        )
        select s.workspace_id, s.used_bytes::text, s.present_bytes::text,
               coalesce(c.bytes, 0)::text as computed, coalesce(p.bytes, 0)::text as computed_present
        from sampled s
        left join content c on c.workspace_id = s.workspace_id
        left join present p on p.workspace_id = s.workspace_id
    `);
    return rows.map((row) => ({
        workspaceId: row.workspace_id,
        usedBytes: BigInt(row.used_bytes),
        computedBytes: BigInt(row.computed),
        presentBytes: row.present_bytes === null ? null : BigInt(row.present_bytes),
        computedPresentBytes: BigInt(row.computed_present),
    }));
}

/* The drives of `which` whose counters aren't what their rows say. */
export async function driftOf(tx: Tx | typeof db, which: SQL) {
    return (await besideRows(tx, which)).filter(wrong);
}

/*
 * Counts a drive again and writes down what its rows say. Under the drive's lock, which everything that changes
 * either counter or what they count holds until it commits, so nothing is counted halfway. A drive that was wrong is
 * reported: that is a bug to be found, but until it is, a drive must not stand still because of it.
 */
export async function recount(workspaceId: string) {
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, workspaceId);
        const [found] = await besideRows(tx, sql`select ${workspaceId}::uuid`);
        if (!found) return null;
        await tx
            .update(workspaceStorage)
            .set({
                usedBytes: found.computedBytes,
                presentBytes: found.computedPresentBytes,
                countedAt: sql`clock_timestamp()`,
            })
            .where(eq(workspaceStorage.workspaceId, workspaceId));
        if (!wrong(found)) return null;
        reportDrift(found);
        return found;
    });
}
function reportDrift(drift: Drift) {
    log.error({
        message: 'A drive’s storage was counted wrongly and is set right.',
        drive: {
            workspaceId: drift.workspaceId,
            usedBytes: drift.usedBytes.toString(),
            computedBytes: drift.computedBytes.toString(),
            presentBytes: drift.presentBytes?.toString() ?? null,
            computedPresentBytes: drift.computedPresentBytes.toString(),
        },
    });
}

/* What a drive's files are, for one nobody has counted yet. What it holds in all stays as it is, right or wrong. */
async function countFirst(workspaceId: string) {
    await db.transaction(async (tx) => {
        await lockWorkspace(tx, workspaceId);
        const [found] = await besideRows(tx, sql`select ${workspaceId}::uuid`);
        if (found)
            await tx
                .update(workspaceStorage)
                .set({ presentBytes: found.computedPresentBytes })
                .where(eq(workspaceStorage.workspaceId, workspaceId));
    });
}
/* Every such drive, each in a transaction of its own, for so many milliseconds. How many. */
export async function countDrives(milliseconds: number) {
    const until = Date.now() + milliseconds;
    let counted = 0;
    while (Date.now() < until) {
        const { rows } = await db.execute<{ workspace_id: string }>(sql`
            select workspace_id from workspace_storage where present_bytes is null order by workspace_id limit 100`);
        if (!rows.length) break;
        for (const row of rows) {
            if (Date.now() >= until) break;
            await countFirst(row.workspace_id);
            counted++;
        }
    }
    return counted;
}

/*
 * Before an upload is refused for space that earlier versions don't need: whether one of these drives had been
 * counted wrongly, and is right now. At most once in a while each, however often one asks: it reads every file.
 */
const COUNTED_FOR = sql`interval '1 hour'`;
export async function setRight(workspaceIds: readonly string[]) {
    // A server that keeps one version refuses by what is stored, right or wrong, and says so in the nightly check.
    if (!versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED) return false;
    let changed = false;
    for (const workspaceId of workspaceIds) {
        const [due] = await db
            .select({ present: workspaceStorage.presentBytes })
            .from(workspaceStorage)
            .where(
                sql`${workspaceStorage.workspaceId} = ${workspaceId} and coalesce(${workspaceStorage.countedAt} < now() - ${COUNTED_FOR}, true)`,
            );
        if (!due) continue;
        const drift = await recount(workspaceId);
        changed ||= drift !== null || due.present === null;
    }
    return changed;
}
