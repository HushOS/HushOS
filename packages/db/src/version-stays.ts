import { sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import {
    drivePlans,
    EVERY_VERSION_DAYS,
    goesBy,
    isEarlier,
    isPresent,
    letGoAt,
    monthOf,
    oldBy,
    pastFrom,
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
 * (docs/version-history-design.md 1). The rule is the worker's (`oldBy` and `goesBy`), which says what goes at a
 * moment; `staysOf` says when that will be. A file's limits and a full drive can take one sooner, and nobody can say
 * when.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/* Before that, what was replaced at `replaced` never goes for its age (oldBy). */
const oldFrom = (replaced: SQL) =>
    sql`(${replaced} + make_interval(days => ${EVERY_VERSION_DAYS}))`;
/*
 * The earlier versions of a file that age can take one day, each with `may_go`, before which it never does, and
 * `followed`, when the first one replaced later in the same month may: from then on this one isn't the last of its
 * month. `may_follow` is that with those that wait for a manager's device: once settled, they count as well.
 */
const aging = (nodeId: string) => {
    const first = (which: SQL) => sql`min(may_go) ${which} over (
        partition by retained, ${monthOf(sql`superseded_at`)}
        order by superseded_at desc, id desc
        rows between unbounded preceding and 1 preceding)`;
    return sql`(
        select *, ${first(sql`filter (where not waiting)`)} as followed, ${first(sql``)} as may_follow
        from (
            select v.id, v.retained, v.superseded_at, ${waits(sql`v`)} as waiting,
                   greatest(${oldFrom(sql`v.superseded_at`)}, v.guard_until) as may_go
            from file_versions v
            where v.node_id = ${nodeId} and ${isEarlier(sql`v`)} and not ${isPresent(sql`v`)}
        ) each_one)`;
};
/* When one of those goes, in a drive that keeps the monthly ones for `keep`. */
const goesAt = (keep: VersionTime, followed: SQL) => sql`(case when not retained then may_go
    else greatest(may_go, least(${followed}, ${pastFrom(sql`superseded_at`, keep)})) end)`;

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

/*
 * Until when a version stays. `atLeast`: it may stay longer. It can still turn out to be the last of its month, one
 * replaced after it waits for a manager's device, or it is from before the file kept more and the next save counts it
 * among those.
 */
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
    const goes = (followed: SQL) =>
        sql`array[${sql.join(
            times.map((time) => ms(goesAt(time, followed))),
            sql`, `,
        )}]`;
    const { rows } = await tx.execute<{
        id: string;
        retained: boolean;
        may_go: number;
        next_old: number;
        open: boolean;
        goes: number[];
        settled: number[];
    }>(sql`
        select id, retained, ${ms(sql`may_go`)} as may_go, ${ms(oldFrom(sql`now()`))} as next_old,
               followed is null and ${monthOf(sql`superseded_at`)} = ${monthOf(sql`now()`)} as open,
               ${goes(sql`followed`)} as goes, ${goes(sql`may_follow`)} as settled
        from ${aging(nodeId)} aged where not waiting`);
    /* The first of its times, those that begin to count later included. */
    function first(at: number[]) {
        let [until, sure] = [at[0]!, true];
        for (const [index, each] of later.entries()) {
            const then = Math.max(each.at, at[index + 1]!);
            if (then < until) [until, sure] = [then, each.sure];
        }
        return { until, sure };
    }
    for (const row of rows) {
        if (row.retained && keep === null) continue;
        let { until, sure } = first(row.goes);
        // As soon as the one that waits is settled, which may be at any moment: from then on nobody can say.
        const settled = first(row.settled);
        if (settled.until < until) {
            if (settled.until <= drive.now) continue;
            [until, sure] = [settled.until, false];
        }
        if (!row.retained && keep !== '30 days') sure = false;
        // The last of a month that isn't over: the next save may make it one of the others, 30 days after that.
        if (row.retained && row.open) {
            const soonest = row.may_go > drive.now ? row.may_go : row.next_old;
            if (soonest < until) [until, sure] = [soonest, false];
        }
        stays.set(row.id, { until: new Date(Math.max(until, drive.now)), atLeast: !sure });
    }
    return stays;
}

/* For so long somebody who is about to choose a shorter time waits for what that deletes. */
const COUNT_TIMEOUT = '3s';
/*
 * What choosing `keep` for this drive deletes a day from now, when a shorter time begins to count: how many versions,
 * and the bytes that gives back. Not those that go by then anyway, nor any that waits for a manager's device. For a
 * family's folder, in all of its folders, as they have one setting. Null where that isn't known, or takes too long to
 * count: it reads every earlier version there is, and holds no lock for it.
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
                    select id, node_id, object_id, ${goesBy(keep, TOMORROW)} as goes,
                           ${goesBy(drive.keep, TOMORROW)} as goes_anyway
                    from ${oldBy(its, TOMORROW)} past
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
const TOMORROW = sql`(now() + interval '1 day')`;
