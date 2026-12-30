import { sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import {
    drivePlans,
    EVERY_VERSION_DAYS,
    isEarlier,
    letGoAt,
    settingChangesAt,
    settingOf,
    timeOf,
    waits,
    type DrivePlan,
    type VersionTime,
} from './earlier-versions';
import { pgCode } from './readiness';
import { workspaces } from './schema';

/*
 * Until when earlier versions stay, for whoever looks at them and before a shorter time is chosen
 * (docs/version-history-design.md 1). The rule is `clearByAge` (clear-versions.ts), which says what goes now; this
 * says when that will be. A file's limits and a full drive can take one sooner, and nobody can say when.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const month = (at: SQL) => sql`date_trunc('month', ${at} at time zone 'UTC')`;

/*
 * The earlier versions of `these` that age can take, each with `may_go`, before which it never does, and `followed`,
 * when the first one replaced later in the same month may: from then on this one isn't the last of its month. One
 * that waits for a manager's device is left out, as it neither goes nor makes another go.
 */
const aging = (these: SQL) => sql`(
    select *, min(may_go) over (
        partition by node_id, retained, ${month(sql`superseded_at`)}
        order by superseded_at desc, id desc
        rows between unbounded preceding and 1 preceding) as followed
    from (
        select v.id, v.node_id, v.object_id, v.retained, v.superseded_at,
               greatest(v.superseded_at + make_interval(days => ${EVERY_VERSION_DAYS}), v.guard_until) as may_go
        from file_versions v
        where ${these} and ${isEarlier(sql`v`)} and not ${waits(sql`v`)}
          and not exists (select 1 from drive_nodes n where n.id = v.node_id and n.current_version_id = v.id)
    ) each_one)`;
/* When one of those goes in a drive that keeps the monthly ones for `keep`. */
const goesAt = (keep: VersionTime) => sql`(case
    when not retained then may_go
    when followed is null then greatest(may_go, superseded_at + ${keep}::interval)
    else greatest(may_go, least(followed, superseded_at + ${keep}::interval)) end)`;

/*
 * A time that begins to count later: a shorter one that was chosen today, or 30 days once a plan that ended has let
 * go. `sure` where it is known when. While somebody is still to be told of that end, it is 30 days off at least.
 */
type Later = { at: number; keep: VersionTime; sure: boolean };
function laterTimes(drive: DrivePlan): Later[] {
    const later: Later[] = [];
    const changes = settingChangesAt(drive, drive.now);
    if (changes !== null) later.push({ at: changes, keep: drive.keep, sure: true });
    if (drive.live || timeOf(drive).goneAt === null) return later;
    const letsGo = letGoAt(drive);
    if (letsGo === null || letsGo > drive.now)
        later.push({
            at: letsGo ?? drive.now + EVERY_VERSION_DAYS * DAY_MS,
            keep: '30 days',
            sure: letsGo !== null,
        });
    return later;
}

/* Until when a version stays. `atLeast`: it may stay longer, as it can still turn out to be the last of its month. */
export type Stays = { until: Date; atLeast: boolean };
/* Of each earlier version of a file. One that isn't in there has no such time: nobody knows, or it waits. */
export async function staysOf(tx: Tx, workspaceId: string, nodeId: string) {
    const stays = new Map<string, Stays>();
    const drive = (await drivePlans(tx, [workspaceId])).get(workspaceId);
    if (!drive) return stays;
    const { keep } = timeOf(drive);
    const later = keep === null ? [] : laterTimes(drive);
    const ms = (at: SQL) => sql`(extract(epoch from ${at}) * 1000)::float8`;
    const times = [keep ?? '30 days', ...later.map((each) => each.keep)] as const;
    const { rows } = await tx.execute<{
        id: string;
        retained: boolean;
        may_go: number;
        open: boolean;
        goes: number[];
    }>(sql`
        select id, retained, ${ms(sql`may_go`)} as may_go,
               followed is null and ${month(sql`superseded_at`)} = ${month(sql`now()`)} as open,
               array[${sql.join(
                   times.map((time) => ms(goesAt(time))),
                   sql`, `,
               )}] as goes
        from ${aging(sql`v.node_id = ${nodeId}`)} aged`);
    for (const row of rows) {
        if (row.retained && keep === null) continue;
        let until = row.goes[0]!;
        let atLeast = false;
        for (const [index, { at, sure }] of later.entries()) {
            const then = Math.max(at, row.goes[index + 1]!);
            if (then < until) [until, atLeast] = [then, !sure];
        }
        // The last of a month that isn't over: the next save may make it one of the others.
        if (row.retained && row.open && row.may_go < until) [until, atLeast] = [row.may_go, true];
        stays.set(row.id, { until: new Date(Math.max(until, drive.now)), atLeast });
    }
    return stays;
}

/* For so long somebody who is about to choose a shorter time waits for what that deletes. */
const COUNT_TIMEOUT = '3s';
/*
 * What choosing `keep` for this drive deletes a day from now, when a shorter time begins to count: how many versions,
 * and the bytes that gives back. Not those that go by then anyway. For a family's folder, in all of its folders, as
 * they have one setting. Null where that isn't known, or takes too long to count: it reads every earlier version
 * there is, and holds no lock for it.
 */
export async function goneByShorter(workspaceId: string, keep: VersionTime) {
    try {
        return await db.transaction(async (tx) => {
            await tx.execute(sql.raw(`set local statement_timeout = '${COUNT_TIMEOUT}'`));
            const drive = (await drivePlans(tx, [workspaceId])).get(workspaceId);
            const setting = await settingOf(tx, workspaceId);
            if (!drive?.known || !drive.live || !setting) return null;
            const its =
                'groupId' in setting.owner
                    ? sql`v.workspace_id in (select w.id from ${workspaces} w where w.group_id = ${setting.owner.groupId})`
                    : sql`v.workspace_id = ${workspaceId}`;
            const { rows } = await tx.execute<{ versions: number; bytes: string }>(sql`
                with aged as materialized (
                    select id, node_id, object_id, ${goesAt(keep)} <= ${TOMORROW} as goes,
                           ${goesAt(drive.keep)} <= ${TOMORROW} as goes_anyway
                    from ${aging(its)} aged
                ),
                -- A file's versions can share bytes (restore.ts), which come back with the last of them.
                freed as (
                    select distinct a.node_id, a.object_id from aged a
                    where a.goes and not a.goes_anyway and not exists (
                        select 1 from file_versions v left join aged s on s.id = v.id
                        where v.node_id = a.node_id and v.object_id = a.object_id and v.status = 'ready'
                          and not coalesce(s.goes, false))
                )
                select (select count(*) from aged where goes and not goes_anyway)::int as versions,
                       (select coalesce(sum(o.ciphertext_size), 0) from freed f
                        join drive_objects o on o.id = f.object_id)::text as bytes`);
            return { versions: rows[0]!.versions, bytes: BigInt(rows[0]!.bytes) };
        });
    } catch (error) {
        if (pgCode(error) === '57014') return null;
        throw error;
    }
}
const TOMORROW = sql`now() + interval '1 day'`;
