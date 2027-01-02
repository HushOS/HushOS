import { and, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import { billingEnv } from '@hushos/env/billing';
import { versionsEnv } from '@hushos/env/versions';
import type { db } from './client';
import type { Tx } from './drive';
import { uuids } from './kept';
import { LIVE_STATUSES } from './plan-status';
import {
    driveNodes,
    driveVersionSettings,
    fileVersions,
    personalWorkspaces,
    VERSION_TIMES,
    workspaces,
} from './schema';

/*
 * How long a file's earlier versions stay (docs/version-history-design.md 1 to 3): what is written of one as it is
 * replaced, which go first where there are too many, and how long the drive it is in keeps them. What a save does
 * with it is `supersede` (drive.ts), what the worker does is in clear-versions.ts.
 *
 * In doubt a version stays: one whose writer isn't known is somebody else's, one whose drive has no known plan
 * isn't judged, and what waits for a manager's device is left out of everything but the count.
 */

/* Every version of so many days is kept, whatever the plan. */
export const EVERY_VERSION_DAYS = 30;
/* The most earlier versions a file has. */
export const MAX_EARLIER_VERSIONS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/* Whose save it is. A link's never deletes a version, whatever there is too much of. */
export type Saver = { userId: string | null } | { linkId: string };

/* An earlier version that is still there. */
export const isEarlier = (version: SQL) =>
    sql`(${version}.status = 'ready' and ${version}.superseded_at is not null)`;
/* Whether a version's record is among what keepReplaced kept, for a manager's device to compare. */
export const toCompare = (version: SQL) => sql`exists (
    select 1 from drive_replaced_parts p
    where p.node_id = ${version}.node_id and p.version_id = ${version}.id)`;
/*
 * That, or its key's name is one that nobody who may has compared. Whatever deletes without a person asking leaves
 * such a version out, as purgeExpiredTrash does its file.
 */
export const waits = (version: SQL) => sql`(${version}.key_id_waits or ${toCompare(version)})`;
const guarded = (version: SQL) => sql`coalesce(${version}.guard_until > now(), false)`;

export const isPresent = (version: SQL) => sql`exists (
    select 1 from drive_nodes n where n.id = ${version}.node_id and n.current_version_id = ${version}.id)`;
export const monthOf = (at: SQL) => sql`date_trunc('month', ${at} at time zone 'UTC')`;

/*
 * Those of `these` earlier versions that age can take, as it judges them at `at`: what is 30 days old by then and
 * guarded no more. `last` counts from the last one of its month (UTC), each file on its own. One that waits for a
 * manager's device neither goes nor makes another go. The worker goes by this now, and whoever says what a shorter
 * time deletes by a day from now.
 */
export const oldBy = (these: SQL, at: SQL) => sql`(
    select v.id, v.node_id, v.object_id, v.month_kept, v.retained, v.superseded_at,
           row_number() over (
               partition by v.node_id, v.retained, ${monthOf(sql`v.superseded_at`)}
               order by v.superseded_at desc, v.id desc) as last
    from file_versions v
    where ${these} and ${isEarlier(sql`v`)}
      and v.superseded_at < ${at} - make_interval(days => ${EVERY_VERSION_DAYS})
      and coalesce(v.guard_until <= ${at}, true)
      and not ${isPresent(sql`v`)} and not ${waits(sql`v`)})`;
/* Which of them go, in a drive that keeps the monthly ones for `keep`: of a file from before, any. */
export const goesBy = (keep: VersionTime, at: SQL) =>
    sql`(not retained or last > 1 or ${isPast(sql`superseded_at`, keep, at)})`;
/* Whether what was replaced at `replaced` has been kept for so long at `at`. */
export const isPast = (replaced: SQL, keep: VersionTime, at: SQL) =>
    sql`(${replaced} < ${at} - ${keep}::interval)`;
/*
 * The first moment at which that is so. A year before the 28th of February is the 28th, in a leap year too, so what
 * was replaced on the 29th is past its year on the 1st of March: where the same day a year on isn't past it, the next
 * one is.
 */
export const pastFrom = (replaced: SQL, keep: VersionTime) => {
    const on = sql`(${replaced} + ${keep}::interval)`;
    const right = isPast(replaced, keep, sql`(${on} + interval '1 microsecond')`);
    return sql`(case when ${right} then ${on} else date_trunc('day', ${on}) + interval '1 day' end)`;
};

/* The database's clock, once the drive's lock is held: what is compared with its `now()` is written by it too. */
export async function clock(tx: Tx) {
    const { rows } = await tx.execute<{ at: string }>(
        sql`select floor(extract(epoch from clock_timestamp()) * 1000)::text as at`,
    );
    return new Date(Number(rows[0]!.at));
}

/* What a new version is written with: whoever finishes it needn't know what this server is set to. */
export const newVersion = () => ({ retained: versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED });

/*
 * Whether this file keeps more than one earlier version: this server is set to, or one of its versions was made
 * or kept by one that was. That is never taken back.
 */
export async function keepsMore(tx: Tx, nodeId: string) {
    if (versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED) return true;
    const [marked] = await tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(
            and(
                eq(fileVersions.nodeId, nodeId),
                eq(fileVersions.status, 'ready'),
                eq(fileVersions.retained, true),
            ),
        )
        .limit(1);
    return marked !== undefined;
}

/*
 * What is written of a version as `saver` replaces it. It is guarded for 30 days if it is somebody else's, and for
 * a week if it had been the file for a day. Whose it is: whoever restored it, or whoever wrote it. What came
 * through a link is nobody's until somebody has done something to the file, which only a file that a link made can
 * tell (`others_seq`); any other counts as somebody's.
 */
export function asReplaced(
    version: {
        readyAt: Date | null;
        writtenBy: string | null;
        writerLink: string | null;
        restoredFrom: string | null;
        restoredBy: string | null;
    },
    file: { createdLink: string | null; othersSeq: number | null },
    saver: Saver,
    at: Date,
) {
    const linkOwn =
        version.writerLink !== null &&
        version.restoredFrom === null &&
        file.createdLink === version.writerLink &&
        file.othersSeq === null;
    const whose = version.restoredFrom ? version.restoredBy : version.writtenBy;
    const own = 'userId' in saver && whose !== null && whose === saver.userId;
    const stood = version.readyAt ? at.getTime() - version.readyAt.getTime() : Infinity;
    const days = !linkOwn && !own ? EVERY_VERSION_DAYS : stood >= DAY_MS ? 7 : 0;
    return { linkOwn, guardUntil: days ? new Date(at.getTime() + days * DAY_MS) : null };
}

/* The present version replaced: an earlier one from now, with what the rule goes by, and so are the others. */
export async function markReplaced(
    tx: Tx,
    input: { nodeId: string; displacedId: string; saver: Saver; at: Date },
) {
    const { nodeId, displacedId, saver, at } = input;
    const [row] = await tx
        .select({
            readyAt: fileVersions.readyAt,
            writtenBy: fileVersions.writtenBy,
            writerLink: fileVersions.writerLink,
            restoredFrom: fileVersions.restoredFrom,
            restoredBy: fileVersions.restoredBy,
            createdLink: driveNodes.createdLink,
            othersSeq: driveNodes.othersSeq,
        })
        .from(fileVersions)
        .innerJoin(driveNodes, eq(driveNodes.id, fileVersions.nodeId))
        .where(eq(fileVersions.id, displacedId));
    const { linkOwn, guardUntil } = asReplaced(row!, row!, saver, at);
    await tx
        .update(fileVersions)
        .set({
            supersededAt: at,
            retained: true,
            linkOwn,
            // Only ever later, and `greatest` passes over a null.
            guardUntil: sql`greatest(${fileVersions.guardUntil}, ${guardUntil?.toISOString() ?? null}::timestamptz)`,
            ...('linkId' in saver && { linkReplaced: true }),
        })
        .where(eq(fileVersions.id, displacedId));
    await adoptEarlier(tx, nodeId);
}
/*
 * The earlier versions from before the file kept more go by the same rule from here on. Nobody wrote down who
 * replaced them, or for how long they had been the file: they are guarded as somebody else's.
 */
export const adoptEarlier = (tx: Tx, nodeId: string) =>
    tx
        .update(fileVersions)
        .set({
            retained: true,
            guardUntil: sql`greatest(${fileVersions.guardUntil},
                ${fileVersions.supersededAt} + make_interval(days => ${EVERY_VERSION_DAYS}))`,
        })
        .where(
            and(
                eq(fileVersions.nodeId, nodeId),
                eq(fileVersions.status, 'ready'),
                isNotNull(fileVersions.supersededAt),
                eq(fileVersions.retained, false),
            ),
        );

export async function countEarlier(tx: Tx, nodeId: string) {
    const { rows } = await tx.execute<{ count: number }>(sql`
        select count(*)::int as count from file_versions v where v.node_id = ${nodeId} and ${isEarlier(sql`v`)}`);
    return rows[0]!.count;
}

/* ------------------------------------------------------------------------- */
/* Which go first                                                             */
/* ------------------------------------------------------------------------- */

export type EarlierVersion = {
    id: string;
    objectId: string;
    bytes: bigint;
    readyAt: number;
    supersededAt: number;
    guarded: boolean;
    waits: boolean;
    linkOwn: boolean;
    linkReplaced: boolean;
};

/* All of a file's but `present`, whatever that one's times say. */
export async function earlierVersions(
    tx: Tx,
    nodeId: string,
    present: string,
): Promise<EarlierVersion[]> {
    const { rows } = await tx.execute<{
        id: string;
        object_id: string;
        bytes: string;
        ready_at: number;
        superseded_at: number;
        guarded: boolean;
        waits: boolean;
        link_own: boolean;
        link_replaced: boolean;
    }>(sql`
        select v.id, v.object_id, coalesce(o.ciphertext_size, 0)::text as bytes,
               extract(epoch from coalesce(v.ready_at, v.created_at))::float8 * 1000 as ready_at,
               extract(epoch from v.superseded_at)::float8 * 1000 as superseded_at,
               ${guarded(sql`v`)} as guarded, ${waits(sql`v`)} as waits, v.link_own, v.link_replaced
        from file_versions v join drive_objects o on o.id = v.object_id
        where v.node_id = ${nodeId} and v.id <> ${present} and ${isEarlier(sql`v`)}`);
    return rows.map((row) => ({
        id: row.id,
        objectId: row.object_id,
        bytes: BigInt(row.bytes),
        readyAt: row.ready_at,
        supersededAt: row.superseded_at,
        guarded: row.guarded,
        waits: row.waits,
        linkOwn: row.link_own,
        linkReplaced: row.link_replaced,
    }));
}

const byTime = (a: EarlierVersion, b: EarlierVersion) =>
    a.supersededAt - b.supersededAt || (a.id < b.id ? -1 : 1);
const newestOf = (versions: readonly EarlierVersion[]) => [...versions].sort(byTime).at(-1);

/*
 * The order at a limit: a link's own, then those that were the file for the shortest time, those replaced in the
 * last day only after the others, and guarded ones last.
 */
const goesFirst = (now: number) => {
    const last = (v: EarlierVersion) =>
        v.guarded ? 3 : v.linkOwn ? 0 : now - v.supersededAt < DAY_MS ? 2 : 1;
    const stood = (v: EarlierVersion) => v.supersededAt - v.readyAt;
    return (a: EarlierVersion, b: EarlierVersion) =>
        last(a) - last(b) || stood(a) - stood(b) || byTime(a, b);
};

/*
 * What goes for a file to have MAX_EARLIER_VERSIONS: as many as there are too many, or fewer where the rest may
 * not go. Those are the newest, the one a restore just took its bytes from, and what a link's save replaced, for
 * as long as it is guarded.
 */
export function pastCount(
    versions: readonly EarlierVersion[],
    now: number,
    restoredFrom: string | null = null,
) {
    const over = versions.length - MAX_EARLIER_VERSIONS;
    if (over <= 0) return [];
    const newest = newestOf(versions);
    return versions
        .filter(
            (v) =>
                v !== newest && v.id !== restoredFrom && !v.waits && !(v.guarded && v.linkReplaced),
        )
        .sort(goesFirst(now))
        .slice(0, over)
        .map((v) => v.id);
}

/*
 * What goes for a file's earlier versions to take `limit` bytes. The newest and guarded ones never do, so they may
 * still take more. A file is charged once for bytes that several of its versions have, and not for them as earlier
 * ones where the present version, whose object is `present`, is one of those. So such versions go together or not
 * at all, when the last of them would.
 */
export function pastSize(
    versions: readonly EarlierVersion[],
    now: number,
    limit: bigint,
    present: string | null,
) {
    const newest = newestOf(versions);
    const objects = new Map<string, EarlierVersion[]>();
    for (const v of versions)
        if (v.objectId !== present)
            objects.set(v.objectId, [...(objects.get(v.objectId) ?? []), v]);
    let used = [...objects.values()].reduce((sum, [v]) => sum + v!.bytes, 0n);
    const order = goesFirst(now);
    const may = [...objects.values()]
        .filter((those) => those.every((v) => v !== newest && !v.waits && !v.guarded))
        .map((those) => ({ those, last: [...those].sort(order).at(-1)! }))
        .sort((a, b) => order(a.last, b.last));
    const gone: string[] = [];
    for (const { those, last } of may) {
        if (used <= limit) break;
        used -= last.bytes;
        gone.push(...those.map((v) => v.id));
    }
    return gone;
}

/* ------------------------------------------------------------------------- */
/* How long a drive keeps them                                                */
/* ------------------------------------------------------------------------- */

export type VersionTime = (typeof VERSION_TIMES)[number];
const longer = (a: VersionTime, b: VersionTime) =>
    VERSION_TIMES.indexOf(a) >= VERSION_TIMES.indexOf(b) ? a : b;

export type Setting = {
    keep: VersionTime;
    before: VersionTime | null;
    changedAt: number | null;
};
/* What a setting comes to now: a shorter time begins to count a day after it was chosen, a longer one at once. */
export function settingNow({ keep, before, changedAt }: Setting, now: number) {
    return before !== null && changedAt !== null && now < changedAt + DAY_MS
        ? longer(keep, before)
        : keep;
}
/* When a shorter time that was chosen begins to count. Null where what was chosen counts already. */
export const settingChangesAt = (setting: Setting, now: number) =>
    settingNow(setting, now) === setting.keep ? null : setting.changedAt! + DAY_MS;

/* A drive as its time is worked out from it. Times in milliseconds. */
export type DrivePlan = Setting & {
    now: number;
    /* Whose it is and that they have, or had, a plan is known. */
    known: boolean;
    live: boolean;
    /* When the last plan there stopped giving anything: a subscription may be closed long after. */
    endedAt: number | null;
    /*
     * Whether billing has a subscription there that is live, though its time may have run out: its card is being
     * charged again, or nobody has heard yet that it ended.
     */
    open: boolean;
    /*
     * What the drive may hold, for a file's earlier versions to have a share of. Null where that isn't known,
     * without a plan, and where a plan gives none: its first payment isn't in yet.
     */
    space: bigint | null;
    /*
     * Plans that ended, the last of their own that gave space and a family's, with the space there was then. That is
     * null where it isn't known.
     */
    ended: { at: number; space: bigint | null }[];
    /*
     * Since when the worker found none, when everybody who is to know had been told (version-notices.ts), and whether
     * it has kept monthly versions here, which only a plan does.
     */
    goneAt: number | null;
    toldAt: number | null;
    monthly: boolean;
};
/* Since when it has none, null where another plan has ended since that was written down: that one's end begins anew. */
const goneSince = ({ goneAt, endedAt, now }: DrivePlan) =>
    goneAt !== null && endedAt !== null && endedAt > goneAt && endedAt <= now ? null : goneAt;

/*
 * When a plan that ended stops counting here, for how long versions stay and for space alike: 30 days after everybody
 * who is to know was told, or after its end if that was later. Null where there is a plan, where its subscription is
 * live still, and for as long as somebody is to be told. Never by time alone.
 */
export function letGoAt(drive: DrivePlan) {
    const { known, live, open, toldAt, endedAt } = drive;
    const since = goneSince(drive);
    if (!known || live || open || since === null || toldAt === null || toldAt < since) return null;
    return Math.max(toldAt, endedAt ?? 0) + EVERY_VERSION_DAYS * DAY_MS;
}
const hasLetGo = (drive: DrivePlan) => {
    const at = letGoAt(drive);
    return at !== null && drive.now >= at;
};
/*
 * Whether a plan has ended here that somebody is still to be told of. Not while its subscription is live: its time
 * may run out days before a late payment comes in, or before billing hears of the end.
 */
export const owesNotice = (drive: DrivePlan) =>
    drive.known && !drive.open && timeOf(drive).goneAt !== null && letGoAt(drive) === null;

/* How long a drive keeps its monthly versions, null where that isn't known, and since when it has no plan. */
export function timeOf(drive: DrivePlan): { keep: VersionTime | null; goneAt: number | null } {
    if (!drive.known) return { keep: null, goneAt: drive.goneAt };
    const chosen = settingNow(drive, drive.now);
    if (drive.live) return { keep: chosen, goneAt: null };
    if (drive.goneAt === null && drive.endedAt === null && !drive.monthly)
        return { keep: '30 days', goneAt: null };
    return {
        keep: hasLetGo(drive) ? '30 days' : chosen,
        goneAt: goneSince(drive) ?? drive.now,
    };
}

/*
 * The space that no room is made below, `allowance` being what there is now. A plan that ended goes on counting with
 * all it gave: an account that is back on Free may still upload what its files leave free there, and years of
 * versions would go for that within a minute. So until it has let go (letGoAt), whether or not anybody knows how much
 * that was. Beside another plan it counts for 30 days, from when that one gives space itself, which it doesn't before
 * its first payment is in. Null: nothing goes for space.
 */
export function spaceKept(drive: DrivePlan, allowance: bigint) {
    if (!drive.known) return null;
    if (hasLetGo(drive)) return allowance > 0n ? allowance : null;
    // It had one, and what that was is gone with its family.
    if (!drive.live && !drive.ended.length && (drive.goneAt !== null || drive.monthly)) return null;
    let most = allowance;
    for (const { at, space } of drive.ended) {
        if (drive.live && drive.space !== null && at < drive.now - EVERY_VERSION_DAYS * DAY_MS)
            continue;
        if (space === null) return null;
        if (space > most) most = space;
    }
    return most > 0n ? most : null;
}

/* A subscription that gives what was paid for, or is about to again, by what billing goes by. */
const isLive = (subscription: SQL) =>
    sql`(${subscription}.ended_at is null and ${subscription}.status in (${sql.join(
        [...LIVE_STATUSES].map((status) => sql`${status}`),
        sql`, `,
    )}))`;
const ms = (at: SQL) => sql`(extract(epoch from ${at}) * 1000)::float8`;
/*
 * A family's plan, for its folders and its members' own files alike: whether there is one now and with how much
 * space, and when the last one ended. Billing empties the family's storage as a plan ends, and writes down until when
 * that gave something (`gave_until`). A server from before doesn't, so the plans it had are asked as well: one that
 * never served it (`served_until`) is none. The latest counts. `unsure`: it has one that billing can't read. `had`:
 * what the last one gave, null where that isn't known. `open`: a subscription of its is live. `stopped_at`: when the
 * last one stopped giving anything, which one that isn't paid does before it is closed.
 */
const familyPlan = (groupId: SQL, at: SQL) => sql`(
    select coalesce(g.expires_at > ${at}, false) as live, g.quota_bytes,
           greatest(g.expires_at, g.gave_until, had.ended_at) as ended_at,
           greatest(g.expires_at, g.gave_until, had.served_until) as stopped_at,
           not coalesce(g.expires_at > ${at}, false) and had.unread as unsure, had.open,
           coalesce(nullif(g.quota_bytes, 0), had.quota_bytes) as had
    from group_storage g, lateral (
        select (array_agg(case when b.paid_quota_bytes > 0 and b.quota_bytes > 0
                               then least(b.paid_quota_bytes, b.quota_bytes) end
                          order by least(b.served_until, b.ended_at) desc)
                filter (where b.served_until is not null))[1] as quota_bytes,
               max(greatest(b.served_until, b.ended_at)) filter (where b.served_until is not null) as ended_at,
               max(b.served_until) as served_until,
               coalesce(bool_or(b.product_unread and b.ended_at is null), false) as unread,
               coalesce(bool_or(${isLive(sql`b`)}), false) as open
        from group_billing_subscriptions b where b.group_id = g.group_id
    ) had
    where g.group_id = ${groupId})`;
/*
 * These drives' plans, by their id, and what space they give, all from one look and by one clock, read there and
 * not as the transaction began: it may have waited for the drive's lock since, and billing asks for none. A plan: a
 * family's, for its folders and for each member's own files while they are in it; or a person's own, an operator's
 * grant included and what invitations brought not. A server without billing has nothing to sell, so every drive on it
 * is as on one. A family that never had a plan isn't known, and nobody in one that has a plan billing can't read:
 * neither time nor size is judged there. The space is as storageFigures (pool.ts) has it.
 */
export async function drivePlans(tx: Tx | typeof db, workspaceIds: readonly string[]) {
    const billed = billingEnv.BILLING_PROVIDER !== 'none';
    const { rows } = await tx.execute<{
        id: string;
        known: boolean;
        live: boolean | null;
        ended_at: number | null;
        open: boolean;
        space: string | null;
        own_ended: number | null;
        own_had: string | null;
        family_ended: number | null;
        family_had: string | null;
        family_unknown: boolean;
        left_until: number | null;
        left_space: string | null;
        now: number;
        keep: VersionTime | null;
        before: VersionTime | null;
        changed_at: number | null;
        gone_at: number | null;
        told_at: number | null;
        monthly: boolean;
    }>(sql`
        with clock as materialized (select clock_timestamp() as at)
        select w.id, ${ms(sql`clock.at`)} as now,
               case when not ${billed} then w.group_id is not null or p.user_id is not null
                    when w.group_id is not null then family.ended_at is not null and not family.unsure
                    else p.user_id is not null and not coalesce(member.unsure, false) end as known,
               not ${billed} or family.live or own.live or member.live as live,
               ${ms(sql`greatest(family.stopped_at, own.ended_at, member.stopped_at, u.family_until)`)} as ended_at,
               coalesce(family.open, member.open, false) or exists (
                   select 1 from billing_subscriptions b
                   where b.user_id = p.user_id and ${isLive(sql`b`)}) as open,
               (case when ${billed} and w.group_id is not null then family.quota_bytes
                     when ${billed} and member.live then member.quota_bytes
                     else coalesce(u.base_quota_bytes, 0) + own.quota_bytes end)::text as space,
               ${ms(sql`own.over_at`)} as own_ended,
               (coalesce(u.base_quota_bytes, 0) + (
                   select sum(e.quota_bytes) from storage_entitlements e
                   where e.workspace_id = w.id and (least(e.revoked_at, e.expires_at) = own.over_at
                       or (e.source = 'referral' and e.starts_at <= clock.at and e.revoked_at is null
                           and (e.expires_at is null or e.expires_at > clock.at)))))::text as own_had,
               ${ms(sql`coalesce(member.over_at, case when family.ended_at <= clock.at then family.ended_at end)`)} as family_ended,
               coalesce(member.had, family.had)::text as family_had,
               coalesce(member.had_unknown, family.had is null) as family_unknown,
               ${ms(sql`u.family_until`)} as left_until, u.family_space::text as left_space,
               s.keep, s.before, ${ms(sql`s.changed_at`)} as changed_at, ${ms(sql`s.plan_gone_at`)} as gone_at,
               ${ms(sql`s.told_at`)} as told_at,
               exists (select 1 from file_versions v
                       where v.workspace_id = w.id and v.month_kept and v.purged_at is null)
               or exists (select 1 from workspaces o join file_versions v on v.workspace_id = o.id
                          where o.group_id = w.group_id and v.month_kept and v.purged_at is null) as monthly
        from clock cross join workspaces w
        left join personal_workspaces p on p.workspace_id = w.id
        left join workspace_storage u on u.workspace_id = w.id
        left join drive_version_settings s on s.group_id = w.group_id or (w.group_id is null and s.workspace_id = w.id)
        left join lateral ${familyPlan(sql`w.group_id`, sql`clock.at`)} family on true
        left join lateral (
            select bool_or(there and plan) as live,
                   max(least(e.revoked_at, e.expires_at)) filter (where plan) as ended_at,
                   max(least(e.revoked_at, e.expires_at)) filter (where plan and not there) as over_at,
                   coalesce(sum(e.quota_bytes) filter (where there), 0) as quota_bytes
            from storage_entitlements e, lateral (
                select e.revoked_at is null and (e.expires_at is null or e.expires_at > clock.at) as there,
                       w.group_id is null and e.source <> 'referral' as plan) t
            where e.workspace_id = w.id and e.starts_at <= clock.at
        ) own on true
        left join lateral (
            select bool_or(f.live) as live, bool_or(f.unsure) as unsure, bool_or(f.open) as open,
                   max(f.quota_bytes) as quota_bytes, max(f.stopped_at) as stopped_at,
                   max(f.ended_at) filter (where f.ended_at <= clock.at) as over_at,
                   max(f.had) filter (where f.ended_at <= clock.at) as had,
                   bool_or(f.had is null) filter (where f.ended_at <= clock.at) as had_unknown
            from group_memberships m, lateral ${familyPlan(sql`m.group_id`, sql`clock.at`)} f
            where m.user_id = p.user_id and m.group_kind = 'family' and m.state = 'active'
        ) member on true
        where w.id = any(${uuids(workspaceIds)})`);
    return new Map<string, DrivePlan>(
        rows.map((row) => {
            const live = row.live ?? false;
            const space = BigInt(row.space ?? 0);
            return [
                row.id,
                {
                    now: row.now,
                    known: row.known,
                    live,
                    endedAt: row.ended_at,
                    open: row.open,
                    space: row.known && live && space > 0n ? space : null,
                    ended: [
                        ...(row.own_ended === null
                            ? []
                            : [{ at: row.own_ended, space: BigInt(row.own_had ?? 0) || null }]),
                        ...(row.family_ended === null
                            ? []
                            : [
                                  {
                                      at: row.family_ended,
                                      space: row.family_unknown
                                          ? null
                                          : BigInt(row.family_had ?? 0) || null,
                                  },
                              ]),
                        // Of families they left (keepFamilySpace).
                        ...(row.left_until === null
                            ? []
                            : [
                                  {
                                      at: row.left_until,
                                      space:
                                          row.left_space === null ? null : BigInt(row.left_space),
                                  },
                              ]),
                    ],
                    keep: row.keep ?? '1 year',
                    before: row.before,
                    changedAt: row.changed_at,
                    goneAt: row.gone_at,
                    toldAt: row.told_at,
                    monthly: row.monthly,
                },
            ];
        }),
    );
}

/* Whose setting a drive's is: its family's, for a family's folder, or its own. */
export async function settingOf(tx: Tx | typeof db, workspaceId: string) {
    const [drive] = await tx
        .select({ groupId: workspaces.groupId, userId: personalWorkspaces.userId })
        .from(workspaces)
        .leftJoin(personalWorkspaces, eq(personalWorkspaces.workspaceId, workspaces.id))
        .where(eq(workspaces.id, workspaceId));
    if (drive?.groupId)
        return {
            owner: { groupId: drive.groupId },
            its: eq(driveVersionSettings.groupId, drive.groupId),
        };
    return drive?.userId
        ? { owner: { workspaceId }, its: eq(driveVersionSettings.workspaceId, workspaceId) }
        : null;
}
/*
 * Held while versions are deleted by a drive's setting, shared, and while it is changed, alone: once somebody was
 * told that their versions stay longer, none goes by what held before. Taken after the drive's own lock.
 */
const SETTING_LOCK = 0x76657273;
const lockSetting = (tx: Tx, owner: { groupId?: string; workspaceId?: string }, alone: boolean) =>
    tx.execute(sql`select ${sql.raw(alone ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared')}(
        ${SETTING_LOCK}::int, hashtext(${owner.groupId ?? owner.workspaceId ?? ''}))`);

/*
 * How long this drive keeps its monthly versions and the space a file's earlier ones have a share of, for whoever
 * then deletes some in the same transaction. Writes down that a plan is gone, or is there again: nobody has been told
 * of that end yet.
 */
export async function driveTime(tx: Tx, workspaceId: string) {
    const setting = await settingOf(tx, workspaceId);
    if (!setting) return { keep: null, space: null, now: 0 };
    await lockSetting(tx, setting.owner, false);
    const plan = (await drivePlans(tx, [workspaceId])).get(workspaceId)!;
    const { keep, goneAt } = timeOf(plan);
    if (goneAt !== plan.goneAt) {
        await tx.insert(driveVersionSettings).values(setting.owner).onConflictDoNothing();
        await tx
            .update(driveVersionSettings)
            .set({ planGoneAt: goneAt === null ? null : new Date(goneAt), toldAt: null })
            .where(setting.its);
    }
    return { keep, space: plan.space, now: plan.now };
}

/*
 * The time chosen for a drive's monthly versions, for all of a family's folders at once where it is one of them.
 * Whoever may choose is asked by the caller (version-time.ts). Null where the drive is nobody's. `shown`: what was
 * chosen as they were asked, beside which the versions that go were counted (goneByShorter); `stale`, and nothing
 * changed, where it is another by now.
 */
export async function setVersionTime(
    tx: Tx,
    workspaceId: string,
    keep: VersionTime,
    shown?: VersionTime,
) {
    const setting = await settingOf(tx, workspaceId);
    if (!setting) return null;
    await lockSetting(tx, setting.owner, true);
    await tx.insert(driveVersionSettings).values(setting.owner).onConflictDoNothing();
    const [row] = await tx.select().from(driveVersionSettings).where(setting.its);
    const now = await clock(tx);
    const is = { ...row!, changedAt: row!.changedAt?.getTime() ?? null };
    // The same again changes nothing, or it would put off a shorter time that is on its way.
    if (row!.keep === keep) return { keep };
    if (shown && shown !== row!.keep) return 'stale' as const;
    await tx
        .update(driveVersionSettings)
        .set({ keep, before: settingNow(is, now.getTime()), changedAt: now })
        .where(setting.its);
    return { keep };
}

/*
 * What a family's plan gave whoever is leaving it, or is removed, written to their own drive: until when it did, which
 * is now or when it ended, and how much. Their files go on having that (spaceKept), whatever becomes of the
 * membership, which a new invitation empties, and of the family. After more than one family the larger, and where one
 * isn't known, none is. After the family's row, its folders and its pool, as an admission takes the newcomer's.
 */
export async function keepFamilySpace(tx: Tx, groupId: string, userId: string) {
    await tx.execute(sql`
        update workspace_storage s set
            family_until = greatest(s.family_until,
                case when plan.unsure then clock.at else least(clock.at, plan.ended_at) end),
            family_space = case when not plan.unsure and (s.family_until is null or s.family_space is not null)
                                 and plan.had > 0 then greatest(s.family_space, plan.had) end
        from personal_workspaces p, groups family, (select clock_timestamp() as at) clock,
             lateral ${familyPlan(sql`family.id`, sql`clock.at`)} plan
        where p.user_id = ${userId} and s.workspace_id = p.workspace_id
          and family.id = ${groupId} and family.kind = 'family' and (plan.unsure or plan.ended_at is not null)`);
}

/* A family's own plan as its pool has it now, whichever of its drives is asked about. Null without billing's row. */
export async function familyPlanNow(tx: Tx, groupId: string) {
    const { rows } = await tx.execute<{ live: boolean; unsure: boolean; space: string }>(sql`
        select live, unsure, quota_bytes::text as space
        from ${familyPlan(sql`${groupId}::uuid`, sql`clock_timestamp()`)} plan`);
    const [plan] = rows;
    return plan ? { live: plan.live && !plan.unsure, space: BigInt(plan.space) } : null;
}
