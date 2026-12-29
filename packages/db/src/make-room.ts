import { and, eq, sql, type SQL } from 'drizzle-orm';
import { log, sanitizeFailure } from '@hushos/logging';
import { db } from './client';
import { countDrives, driftOf, recount } from './counted';
import { lockWorkspace, purgeVersions, type Tx } from './drive';
import { drivePlans, familyPlanNow, isEarlier, spaceKept, waits } from './earlier-versions';
import { uuids } from './kept';
import { poolUsage, storageFigures } from './pool';
import { driveRoom, fileVersions } from './schema';
import { drivesOf, ownerOf, WAITS_FOR, type RoomOwner } from './version-space';

/*
 * Making room (docs/version-history-design.md 3): an upload is let in where earlier versions are in its way, and here
 * they go, the longest ago replaced first, until the drive holds what its space is, or a family's pool. What is
 * protected stays, and the drive is then over its space for a while. Past twice that uploads wait, and for one that
 * does protected versions go too, those that were the file for the shortest time first.
 *
 * What is let in never leaves less than another whole space for earlier versions, as the files and that upload fit in
 * the first. So protected ones go only where they alone are more than a drive's whole space.
 *
 * It goes by the rows of `drive_room` alone, whatever this server is set to: without one there is nothing to look at.
 * One file, one transaction, under its drive's lock, in which everything is asked again. Never the pool's lock: that
 * holds up every upload of the family. In doubt a version stays: where the plan isn't known, where there is no space
 * to go by, and where the drive's own counters aren't what its rows say.
 */

type Room = Pick<typeof driveRoom.$inferSelect, 'id' | 'groupId' | 'workspaceId'>;
type Reason = 'room' | 'crowded';

/* A file's newest earlier version stays for a week, whoever replaced it. */
const NEWEST_STAYS = sql`interval '7 days'`;
/* Where nothing more can go: a version stops being protected as time goes by. */
const LOOK_AGAIN = sql`interval '1 hour'`;

const guarded = sql`coalesce(v.guard_until > now(), false)`;
/* What the database refuses besides is in `file_versions_retained`. */
const MAY_GO: Record<Reason, SQL> = {
    room: sql`not ${guarded} and (not newest or v.superseded_at <= now() - ${NEWEST_STAYS})`,
    crowded: sql`not (${guarded} and v.link_replaced)`,
};
/* As goesFirst (earlier-versions.ts) has it: a link's own, and what was replaced in the last day after the others. */
const SHORTEST_FIRST = sql`
    case when ${guarded} then 3 when v.link_own then 0
         when v.superseded_at > now() - interval '1 day' then 2 else 1 end,
    v.superseded_at - coalesce(v.ready_at, v.created_at), v.superseded_at, v.id`;
const ORDER: Record<Reason, SQL> = {
    room: sql`v.superseded_at, v.id`,
    crowded: SHORTEST_FIRST,
};

/*
 * What may go, in the order it goes, as far as `need` bytes reach. Versions of a file that have the same bytes free
 * them together or not at all, so they are one here, in the place of the last of them; and none that has those of
 * the file as it is now. A version from before the file kept more isn't among them: those go by their age. `upto` is
 * the bytes of all of them as far as this one.
 */
type Going = { workspace_id: string; node_id: string; ids: string[]; upto: string };
async function goingFirst(tx: Tx | typeof db, why: Reason, where: SQL, need: bigint, most: number) {
    const { rows } = await tx.execute<Going>(sql`
        with earlier as (
            select v.*, lead(v.id) over (partition by v.node_id order by v.superseded_at, v.id) is null as newest
            from file_versions v
            where ${isEarlier(sql`v`)} and v.purged_at is null and ${where}
        ),
        judged as (
            select v.workspace_id, v.node_id, v.object_id, v.id,
                   v.retained and not ${waits(sql`v`)} and ${MAY_GO[why]} as may,
                   row_number() over (order by ${ORDER[why]}) as place
            from earlier v
        ),
        going as (
            select j.workspace_id, j.node_id, j.object_id, array_agg(j.id) as ids, max(j.place) as place
            from judged j
            group by j.workspace_id, j.node_id, j.object_id
            having bool_and(j.may)
        ),
        summed as (
            select g.workspace_id, g.node_id, g.ids, g.place, o.ciphertext_size as bytes,
                   sum(o.ciphertext_size) over (order by g.place) as upto
            from going g
            join drive_objects o on o.id = g.object_id
            join drive_nodes n on n.id = g.node_id
            join file_versions p on p.id = n.current_version_id
            where p.object_id <> g.object_id
        )
        select workspace_id, node_id, ids, upto::text from summed
        where upto - bytes < ${need} order by place limit ${most}`);
    return rows;
}

const GIB = 1n << 30n;

/* What there is and what there may be, in bytes, for whom `room` is. */
type Need = {
    /* Over the space, stored; and with the upload that waits, over twice that, what is being uploaded included. */
    over: bigint;
    crowded: bigint;
    /* Whether something is still being uploaded there. */
    uploading: boolean;
    /* When the upload that waits was told to, as the row has it: which wait this goes by. */
    wantedAt: string | null;
};
/*
 * How much has to go now. `gone`: nobody owes it any more, as the drive has a family's pool now, or the family is gone.
 * `unknown`: nothing may be deleted by what there is to read. A pool is counted in its parts, in whole GiB, as every
 * check of it is.
 */
async function needNow(tx: Tx, room: Room): Promise<Need | 'gone' | 'unknown'> {
    /*
     * What waits is read here, each time and after all that is there. An upload that got in meanwhile has taken its
     * wait away as it reserved its bytes: read before them, it would count twice and versions go for nobody.
     * `fits`: whether the files leave room for the upload that waits, which would be refused otherwise.
     */
    const need = async (
        space: bigint,
        { used, reserved }: { used: bigint; reserved: bigint },
        fits: (size: bigint) => boolean,
        uploading: boolean,
    ): Promise<Need | 'gone'> => {
        const [owed] = await tx
            .select({
                keepTo: driveRoom.keepTo,
                wanted: driveRoom.wanted,
                wantedAt: sql<string | null>`${driveRoom.wantedAt}::text`,
                // An upload that hasn't asked again for so long isn't waited for.
                waits: sql<boolean>`coalesce(${driveRoom.wantedAt} > now() - ${WAITS_FOR}, false)`,
            })
            .from(driveRoom)
            .where(eq(driveRoom.id, room.id));
        if (!owed) return 'gone';
        const wanted = owed.waits ? owed.wanted : null;
        const keep = space > owed.keepTo ? space : owed.keepTo;
        return {
            over: used - keep,
            crowded: wanted === null || !fits(wanted) ? 0n : used + reserved + wanted - 2n * keep,
            uploading,
            wantedAt: owed.wantedAt,
        };
    };
    if (room.groupId) {
        const plan = await familyPlanNow(tx, room.groupId);
        // The family was deleted: its row here names it without a foreign key (schema/storage.ts).
        if (!plan) return 'gone';
        if (!plan.live || plan.space <= 0n) return 'unknown';
        const pool = await poolUsage(tx, room.groupId);
        const files = await poolUsage(tx, room.groupId, { live: true });
        return need(
            plan.space,
            { used: pool.counted, reserved: pool.countedReserved - pool.counted },
            // The upload was checked with its own drive's part to the byte, which is less than a GiB from this.
            (size) => files.countedReserved + size < plan.space + GIB,
            pool.reserved > 0n,
        );
    }
    const workspaceId = room.workspaceId!;
    const storage = await storageFigures(tx, workspaceId, { lock: false });
    if (!storage || 'groupId' in ownerOf(workspaceId, storage)) return 'gone';
    const plan = (await drivePlans(tx, [workspaceId])).get(workspaceId);
    const space = plan ? spaceKept(plan, storage.allowance) : null;
    const files = await storageFigures(tx, workspaceId, { lock: false, live: true });
    if (space === null || !files) return 'unknown';
    return need(space, storage, (size) => size <= files.free, storage.reserved > 0n);
}

/*
 * How many bytes of this one drive have to go for the whole to come down by `need`. In a pool the drive's part counts
 * in whole GiB, so it is less by what the part is rounded up by.
 */
async function needHere(tx: Tx, room: Room, workspaceId: string, need: bigint, why: Reason) {
    if (!room.groupId) return need;
    const { parts } = await poolUsage(tx, room.groupId);
    const part =
        parts.find((each) => each.workspaceId === workspaceId) ??
        parts.find((each) => each.workspaceId === null)!;
    const taken = part.used + (why === 'crowded' ? part.reserved : 0n);
    const here = need - (-taken & (GIB - 1n));
    return here > 0n ? here : 1n;
}

const pickOf = (why: Reason, need: Need) => (why === 'room' ? need.over : need.crowded);
const whoseRoom = (room: Room): RoomOwner =>
    room.groupId ? { groupId: room.groupId } : { workspaceId: room.workspaceId! };

/* A file's versions that are to go, as far as they still are: under the drive's lock, with everything asked again. */
async function clearFile(room: Room, why: Reason, { workspace_id, node_id, ids }: Going) {
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, workspace_id);
        // Its owner may have joined the family, or left it, since it was found.
        if (!(await drivesOf(tx, whoseRoom(room))).includes(workspace_id)) return 0;
        const need = await needNow(tx, room);
        if (typeof need === 'string' || pickOf(why, need) <= 0n) return 0;
        const here = await needHere(tx, room, workspace_id, pickOf(why, need), why);
        const going = await goingFirst(tx, why, sql`v.node_id = ${node_id}`, here, ids.length);
        const those = going.filter((each) => each.ids.some((id) => ids.includes(id)));
        if (!those.length) return 0;
        const which = sql`${fileVersions.id} = any(${uuids(those.flatMap((each) => each.ids))})`;
        return purgeVersions(tx, workspace_id, node_id, which, why);
    });
}

type Run = { purged: number; failed: number; wrong: number; until: number };

/* One drive's room, or one pool's. When to look at it again; null: not again, there is room; `more`: its time is up. */
async function makeRoomFor(room: Room, run: Run): Promise<SQL | 'more' | null> {
    const need = await db.transaction((tx) => needNow(tx, room));
    if (need === 'gone') return null;
    if (need === 'unknown') return LOOK_AGAIN;
    /* The wait this went by last: a larger one may have come since it began. */
    let { wantedAt } = need;
    /* It had its turn, whether there is room for it now or can't be: whoever waits still asks again. */
    const heard = () =>
        db
            .update(driveRoom)
            .set({ wanted: null, wantedAt: null })
            .where(
                and(
                    eq(driveRoom.id, room.id),
                    sql`${driveRoom.wantedAt} = ${wantedAt}::timestamptz`,
                ),
            );
    const reasons = (['room', 'crowded'] as const).filter((why) => pickOf(why, need) > 0n);
    if (!reasons.length) {
        await heard();
        return need.uploading ? sql`interval '0'` : null;
    }

    const drives = await drivesOf(db, whoseRoom(room));
    // Nothing goes by a counter that is wrong. It is set right, and the next run goes by what it says then.
    const drift = await driftOf(db, sql`select unnest(${uuids(drives)})`);
    if (drift.length) {
        run.wrong += drift.length;
        for (const { workspaceId } of drift) await recount(workspaceId);
        return sql`interval '0'`;
    }
    // A pool's parts are rounded up, each by less than a GiB.
    const sure = (bytes: bigint) => (room.groupId ? bytes - BigInt(drives.length) * GIB : bytes);
    const passed = new Set<string>();
    for (const why of reasons)
        for (;;) {
            if (Date.now() >= run.until) return 'more';
            const now = await db.transaction((tx) => needNow(tx, room));
            if (typeof now === 'string') break;
            if (why === 'crowded') wantedAt = now.wantedAt;
            if (pickOf(why, now) <= 0n) break;
            const found = await goingFirst(
                db,
                why,
                sql`v.workspace_id = any(${uuids(drives)}) and v.node_id <> all(${uuids([...passed])})`,
                pickOf(why, now),
                PAGE,
            );
            if (!found.length) break;
            for (const file of inTurns(found, sure(pickOf(why, now)))) {
                if (Date.now() >= run.until) return 'more';
                try {
                    const purged = await clearFile(room, why, file);
                    run.purged += purged;
                    // Nothing went, whatever the reason: it doesn't stand before the others.
                    if (!purged) passed.add(file.node_id);
                } catch (error) {
                    passed.add(file.node_id);
                    if (++run.failed <= 20)
                        log.error({
                            message:
                                'A file’s earlier versions could not make room; the next run tries again.',
                            drive: {
                                workspaceId: file.workspace_id,
                                nodeId: file.node_id,
                                failure: sanitizeFailure(error),
                            },
                        });
                }
            }
        }
    await heard();
    const left = await db.transaction((tx) => needNow(tx, room));
    const still = typeof left === 'string' || left.over > 0n;
    return still ? LOOK_AGAIN : sql`interval '0'`;
}
const PAGE = 1_000;
/*
 * A file's together, as one transaction for each version would take all day, but only of the first `sure` bytes, that
 * go whatever comes. After those one by one, or a file's later version would go for an older one of another's.
 */
function inTurns(rows: readonly Going[], sure: bigint) {
    const files = new Map<string, Going>();
    const rest: Going[] = [];
    for (const row of rows) {
        const file = files.get(row.node_id);
        if (BigInt(row.upto) > sure) rest.push(row);
        else if (file) file.ids.push(...row.ids);
        else files.set(row.node_id, { ...row, ids: [...row.ids] });
    }
    return [...files.values(), ...rest];
}

/*
 * Makes room wherever it is owed, for so many milliseconds. After a quarter of that a drive or pool with more to do
 * waits until every other had its turn. Drives from before their files were counted apart are counted first: until then nobody's upload is
 * let in beside earlier versions there.
 */
export async function makeRoom(milliseconds: number) {
    const end = Date.now() + milliseconds;
    const counted = await countDrives(milliseconds / 2);
    const run: Run = { purged: 0, failed: 0, wrong: 0, until: 0 };
    let looked = 0;
    const began = await db.execute<{ at: string }>(sql`select clock_timestamp()::text as at`);
    while (Date.now() < end) {
        const [found] = await db
            .select({
                room: driveRoom,
                asked: sql<string>`${driveRoom.askedAt}::text`,
            })
            .from(driveRoom)
            .where(sql`${driveRoom.lookAt} <= ${began.rows[0]!.at}::timestamptz`)
            .orderBy(driveRoom.lookAt)
            .limit(1);
        if (!found) break;
        looked++;
        const { room, asked } = found;
        run.until = Math.min(end, Date.now() + milliseconds / 4);
        let again: SQL | 'more' | null = LOOK_AGAIN;
        try {
            again = await makeRoomFor(room, run);
        } catch (error) {
            run.failed++;
            log.error({
                message: 'Room could not be made for a drive; the next run tries again.',
                drive: { ...whoseRoom(room), failure: sanitizeFailure(error) },
            });
        }
        // Only as it was looked at: what was asked for since is looked at in the next run.
        const same = and(
            eq(driveRoom.id, room.id),
            sql`${driveRoom.askedAt} = ${asked}::timestamptz`,
        );
        if (again === null) await db.delete(driveRoom).where(same);
        else
            await db
                .update(driveRoom)
                .set({
                    // Behind all that are due in this run, and before what comes after it.
                    lookAt:
                        again === 'more'
                            ? sql`${began.rows[0]!.at}::timestamptz`
                            : sql`clock_timestamp() + ${again}`,
                })
                .where(same);
    }
    return { counted, looked, purged: run.purged, failed: run.failed, wrong: run.wrong };
}
