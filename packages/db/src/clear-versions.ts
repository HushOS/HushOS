import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { log, sanitizeFailure } from '@hushos/logging';
import { db } from './client';
import { lockWorkspace, purgeVersions, type Tx } from './drive';
import {
    drivePlans,
    driveTime,
    earlierVersions,
    EVERY_VERSION_DAYS,
    isEarlier,
    pastSize,
    timeOf,
    waits,
    type DrivePlan,
    type VersionTime,
} from './earlier-versions';
import { uuids } from './kept';
import { goRound } from './rounds';
import { driveNodes, fileVersions } from './schema';

/*
 * The worker's part of how long earlier versions stay (docs/version-history-design.md 1, 2). Every one stays for 30
 * days. After that the last one replaced in each month (UTC) stays, for as long as its drive says, and the others
 * go; of a file that keeps only one earlier version, that one goes. And after a person's save a file's earlier
 * versions are brought under what they may take.
 *
 * One transaction a file, in which everything is asked again under the drive's lock. A file that fails is passed
 * over until the next run, and what can't be judged now doesn't stand before the others: a run goes on from where
 * it is, and ends by its time alone.
 */

/* A file's earlier versions take a tenth of its drive's space at most, and never more than this. */
const MOST_BYTES = 50n * 1024n ** 3n;
const LONG_AGO = sql`now() - make_interval(days => ${EVERY_VERSION_DAYS})`;
const isPresent = (version: SQL) => sql`exists (
    select 1 from drive_nodes n where n.id = ${version}.node_id and n.current_version_id = ${version}.id)`;

/*
 * By age. The monthly one is judged anew each time: the version replaced on the 1st is the last of its month for as
 * long as the one of the 20th is under 30 days old. One that waits for a manager's device neither goes nor makes
 * another go. Null (`keep`): the drive can't be judged, and only what never kept more goes.
 */
async function clearByAge(tx: Tx, workspaceId: string, nodeId: string, keep: VersionTime | null) {
    const { rows } = await tx.execute<{ id: string; goes: boolean; month_kept: boolean }>(sql`
        select id, month_kept, not retained or (${keep !== null} and (
                   superseded_at < now() - ${keep}::interval or last > 1)) as goes
        from (
            select v.id, v.month_kept, v.retained, v.superseded_at,
                   row_number() over (
                       partition by v.retained, date_trunc('month', v.superseded_at at time zone 'UTC')
                       order by v.superseded_at desc, v.id desc) as last
            from file_versions v
            where v.node_id = ${nodeId} and ${isEarlier(sql`v`)} and v.superseded_at < ${LONG_AGO}
              and coalesce(v.guard_until <= now(), true)
              and not ${isPresent(sql`v`)} and not ${waits(sql`v`)}
        ) past`);
    const ids = (goes: boolean) => rows.filter((row) => row.goes === goes);
    const stays = ids(false).filter((row) => !row.month_kept);
    if (keep !== null && stays.length)
        await tx
            .update(fileVersions)
            .set({ monthKept: true })
            .where(
                inArray(
                    fileVersions.id,
                    stays.map((row) => row.id),
                ),
            );
    const gone = ids(true).map((row) => row.id);
    if (!gone.length) return 0;
    const which = sql`${fileVersions.id} = any(${uuids(gone)})`;
    return purgeVersions(tx, workspaceId, nodeId, which, 'age');
}

/* What a file's earlier versions take, once after a person's save. Only on a plan: without one it is age alone. */
async function clearBySize(
    tx: Tx,
    workspaceId: string,
    nodeId: string,
    { space, now }: { space: bigint | null; now: number },
) {
    const weighed = and(eq(fileVersions.nodeId, nodeId), eq(fileVersions.weigh, true));
    const [asked] = await tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(weighed)
        .limit(1);
    if (!asked) return 0;
    let purged = 0;
    const [present] = await tx
        .select({ id: fileVersions.id, objectId: fileVersions.objectId })
        .from(driveNodes)
        .innerJoin(fileVersions, eq(fileVersions.id, driveNodes.currentVersionId))
        .where(eq(driveNodes.id, nodeId));
    if (space !== null && present) {
        const tenth = space / 10n;
        const gone = pastSize(
            await earlierVersions(tx, nodeId, present.id),
            now,
            tenth < MOST_BYTES ? tenth : MOST_BYTES,
            present.objectId,
        );
        const which = sql`${fileVersions.id} = any(${uuids(gone)})`;
        if (gone.length) purged = await purgeVersions(tx, workspaceId, nodeId, which, 'size');
    }
    await tx.update(fileVersions).set({ weigh: false }).where(weighed);
    return purged;
}

type FileOf = { workspace_id: string; node_id: string };

/* What is found as the run goes: each file once, and how many versions went. */
function newRun() {
    const seen = new Set<string>();
    const run = { purged: 0, failed: 0, until: 0, over: () => Date.now() >= run.until, judge };
    async function judge({ workspace_id: workspaceId, node_id: nodeId }: FileOf) {
        if (seen.has(nodeId)) return;
        seen.add(nodeId);
        try {
            run.purged += await db.transaction(async (tx) => {
                await lockWorkspace(tx, workspaceId);
                const drive = await driveTime(tx, workspaceId);
                const aged = await clearByAge(tx, workspaceId, nodeId, drive.keep);
                return aged + (await clearBySize(tx, workspaceId, nodeId, drive));
            });
        } catch (error) {
            // Those that fail don't stand before the others: the run goes on. The first of them say what it is.
            if (++run.failed <= 20)
                log.error({
                    message:
                        'A file’s earlier versions could not be judged; the next run tries again.',
                    drive: { workspaceId, nodeId, failure: sanitizeFailure(error) },
                });
        }
    }
    return run;
}
type Run = ReturnType<typeof newRun>;

const PAGE = 500;
type Aged = FileOf & { id: string; at: string; retained: boolean };
const agedColumns = sql`v.id, v.node_id, v.workspace_id, v.superseded_at::text as at, v.retained`;
const after = (last: Aged | undefined) =>
    last ? sql`and (v.superseded_at, v.id) > (${last.at}::timestamptz, ${last.id}::uuid)` : sql``;

/* Page by page, the longest ago replaced first, each page from where the one before it ended. */
async function judgeAll(
    run: Run,
    page: (last: Aged | undefined) => SQL,
    these: (rows: Aged[]) => Promise<Aged[]> | Aged[] = (rows) => rows,
) {
    let last: Aged | undefined;
    do {
        const { rows } = await db.execute<Aged>(page(last));
        for (const row of await these(rows)) {
            if (run.over()) return;
            await run.judge(row);
        }
        last = rows.at(-1);
    } while (last && !run.over());
}

/*
 * What turned 30 days old and isn't a month's last by now. Those of a drive that isn't known stay as they are, so
 * they are here in every run, the oldest first: passed over by the page, and not judged one by one.
 */
async function judgeAging(run: Run) {
    const known = new Map<string, boolean>();
    async function judged(rows: Aged[]) {
        const asked = rows.filter((row) => row.retained && !known.has(row.workspace_id));
        const ids = [...new Set(asked.map((row) => row.workspace_id))];
        for (const id of ids) known.set(id, false);
        if (ids.length)
            for (const [id, plan] of await drivePlans(db, ids))
                known.set(id, timeOf(plan).keep !== null);
        return rows.filter((row) => !row.retained || known.get(row.workspace_id));
    }
    await judgeAll(
        run,
        (last) => sql`
            select ${agedColumns} from file_versions v
            where ${isEarlier(sql`v`)} and v.purged_at is null and not v.month_kept
              and v.superseded_at < ${LONG_AGO} ${after(last)}
              and not ${isPresent(sql`v`)} and not ${waits(sql`v`)}
            order by v.superseded_at, v.id
            limit ${PAGE}`,
        judged,
    );
}

/*
 * The monthly ones, by drive: only those of drives whose oldest is past what they are kept there. A drive's plan
 * that is gone, or back, is written down on the way, as its time runs from there. A run goes on where the last one
 * stopped, or drives with a high id would never be looked at once there are more than a run gets through.
 */
async function judgeMonthly(run: Run) {
    await goRound('monthly versions', run.over, async (from, upTo) => {
        const { rows } = await db.execute<{ workspace_id: string }>(sql`
            with recursive drives as (
                (select workspace_id, 1 as n from file_versions
                 where month_kept and purged_at is null and workspace_id > ${from}::uuid
                 order by workspace_id limit 1)
                union all
                select next.workspace_id, drives.n + 1 from drives, lateral (
                    select v.workspace_id from file_versions v
                    where v.month_kept and v.purged_at is null and v.workspace_id > drives.workspace_id
                    order by v.workspace_id limit 1) next
                where drives.n < ${PAGE}
            )
            select workspace_id from drives where workspace_id <= ${upTo}::uuid order by workspace_id`);
        const plans = await drivePlans(
            db,
            rows.map((row) => row.workspace_id),
        );
        return rows.map(({ workspace_id: workspaceId }) => ({
            id: workspaceId,
            turn: () => judgeDrive(workspaceId, plans.get(workspaceId)),
        }));
    });
    async function judgeDrive(workspaceId: string, plan: DrivePlan | undefined) {
        if (!plan) return;
        const { keep, goneAt } = timeOf(plan);
        if (goneAt !== plan.goneAt)
            await db.transaction(async (tx) => {
                await lockWorkspace(tx, workspaceId);
                await driveTime(tx, workspaceId);
            });
        if (keep === null) return;
        await judgeAll(
            run,
            (from) => sql`
                select ${agedColumns} from file_versions v
                where v.month_kept and v.purged_at is null and v.workspace_id = ${workspaceId}
                  and v.superseded_at < now() - ${keep}::interval ${after(from)}
                  and not ${waits(sql`v`)}
                order by v.superseded_at, v.id
                limit ${PAGE}`,
        );
    }
}

/* Files a person saved over since the last run, whose earlier versions may take too much. */
async function judgeSaved(run: Run) {
    let last = '00000000-0000-0000-0000-000000000000';
    while (!run.over()) {
        const { rows } = await db.execute<FileOf>(sql`
            select distinct v.node_id, v.workspace_id from file_versions v
            where v.weigh and v.purged_at is null and v.node_id > ${last}::uuid
            order by v.node_id
            limit ${PAGE}`);
        if (!rows.length) return;
        last = rows.at(-1)!.node_id;
        for (const row of rows) {
            if (run.over()) return;
            await run.judge(row);
        }
    }
}

/*
 * Earlier versions past their time or over their file's limit, for so many milliseconds. How many went, and failed.
 * Each of the three has a third of the time at least, however long the one before it took.
 */
export async function clearEarlierVersions(milliseconds: number) {
    const run = newRun();
    const end = Date.now() + milliseconds;
    const parts = [judgeAging, judgeMonthly, judgeSaved];
    for (const [index, part] of parts.entries()) {
        const now = Date.now();
        run.until =
            now + Math.max(milliseconds / parts.length, (end - now) / (parts.length - index));
        await part(run);
    }
    return { purged: run.purged, failed: run.failed };
}

/*
 * The emptied rows of versions that went `days` ago or longer, of files that keep more than one: there could be a
 * thousand more a month for one file. Its upload's row goes with it, whose sender may ask no longer than for a file
 * that was deleted for good (hadLanded): that one's row stays TOMBSTONE_DAYS too. Not one that anything else still
 * names or asks for: an upload that isn't over, the present version, a record a rotation dropped, what waits for a
 * manager's device, a report, or the only one that says that a link brought the file.
 */
export async function removeEmptied(days: number, milliseconds: number, limit = 2_000) {
    const until = Date.now() + milliseconds;
    let removed = 0;
    let last: { id: string; at: string } | undefined;
    do {
        const { rows } = await db.execute<{ id: string; at: string; free: boolean }>(sql`
            select v.id, v.purged_at::text as at, (
                v.status = 'purged' and not v.key_id_waits
                and exists (select 1 from drive_nodes n where n.id = v.node_id and n.purged_at is null
                            and (v.writer_link is null or n.created_link is not null))
                and not exists (select 1 from drive_nodes n where n.current_version_id = v.id)
                and not exists (select 1 from drive_uploads u where u.version_id = v.id
                                and u.status not in ('completed', 'aborted'))
                and not exists (select 1 from drive_replaced_parts p
                                where p.node_id = v.node_id and p.version_id = v.id)
                and not exists (select 1 from drive_origin_drops d
                                where d.workspace_id = v.workspace_id and d.node_id = v.node_id and d.version_id = v.id)
                and not exists (select 1 from drive_report_items i where i.version_id = v.id)
            ) as free
            from file_versions v
            where v.purged_at is not null and v.retained
              and v.purged_at < now() - make_interval(days => ${days})
              ${last ? sql`and (v.purged_at, v.id) > (${last.at}::timestamptz, ${last.id}::uuid)` : sql``}
            order by v.purged_at, v.id
            limit ${limit}`);
        last = rows.at(-1);
        const free = rows.filter((row) => row.free).map((row) => row.id);
        if (free.length) {
            // A purged version never comes back, so nothing it was asked for above changes.
            const gone = await db
                .delete(fileVersions)
                .where(and(inArray(fileVersions.id, free), eq(fileVersions.status, 'purged')))
                .returning({ id: fileVersions.id });
            removed += gone.length;
        }
    } while (last && Date.now() < until);
    return removed;
}
