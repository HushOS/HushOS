import { and, eq, sql, type SQL } from 'drizzle-orm';
import { versionsEnv } from '@hushos/env/versions';
import { db } from './client';
import { setRight } from './counted';
import type { Tx } from './drive';
import { drivePlans, spaceKept } from './earlier-versions';
import { storageFigures, type StorageFigures } from './pool';
import { driveRoom, groupMemberships, personalWorkspaces, workspaces } from './schema';

/*
 * Whose space earlier versions use (docs/version-history-design.md 3): only what nothing else needs. An upload or a
 * copy is let in as if they weren't there, and the worker makes room for it afterwards (make-room.ts). Until then
 * the drive holds more than its space, so once everything in it would be twice that, an upload waits.
 *
 * Only where this server keeps more versions, and only where it is known what space no room is made below. Anywhere
 * else, and for whatever comes through a link, what is stored counts as it is, earlier versions too.
 */

/* Whose room it is: a family's pool, or a drive with an allowance of its own. */
export type RoomOwner = { groupId: string } | { workspaceId: string };
export const ownerOf = (workspaceId: string, storage: StorageFigures): RoomOwner =>
    storage.pool ? { groupId: storage.pool.groupId } : { workspaceId };

type Wanted = { owner: RoomOwner; space: bigint; size: bigint };
type Refused =
    | { status: 'over-quota'; free: bigint; owner: RoomOwner }
    | { status: 'making-room'; wanted: Wanted };

/*
 * What may go into this drive once earlier versions have made room (`free`), and right now (`atOnce`), beside its
 * figures as they are (`storage`): read in the same transaction, under whatever locks those were. `space` is what no
 * room is made below. Null where it isn't to be known: then only what is free goes in.
 */
export async function besideVersions(
    tx: Tx | typeof db,
    workspaceId: string,
    storage: StorageFigures,
) {
    if (!versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED) return null;
    const plan = (await drivePlans(tx, [workspaceId])).get(workspaceId);
    if (!plan) return null;
    // A pool is there only while the family's plan is: what a plan before it gave is no matter.
    const space = spaceKept(storage.pool ? { ...plan, ended: [] } : plan, storage.allowance);
    const live = space === null ? null : await storageFigures(tx, workspaceId, LIVE);
    if (space === null || !live) return null;
    return {
        free: live.free,
        // Counted as `storage.free` is, the pool's other parts in whole GiB.
        atOnce: 2n * space - (storage.allowance - storage.free),
        space,
        shown: live.shown,
    };
}
const LIVE = { lock: false, live: true };

/*
 * Whether `stored` more bytes may come into the drive, `live` of them beyond what its files are now (a move within a
 * pool brings fewer), under the locks that `storage` was read with. Where earlier versions have to make room for
 * them, that is written down in the same transaction.
 */
export async function admit(
    tx: Tx,
    workspaceId: string,
    storage: StorageFigures,
    { stored, live = stored }: { stored: bigint; live?: bigint },
): Promise<{ status: 'ok' } | Refused> {
    if (stored <= storage.free) return { status: 'ok' };
    const owner = ownerOf(workspaceId, storage);
    const beside = await besideVersions(tx, workspaceId, storage);
    const free = beside ? beside.free : storage.free;
    if (!beside || live > free) return { status: 'over-quota', free: free > 0n ? free : 0n, owner };
    // By what it reserves: a move's may be more than it stores, as its file's versions are there until it lands.
    if (live > beside.atOnce)
        return { status: 'making-room', wanted: { owner, space: beside.space, size: live } };
    await oweRoom(tx, owner, beside.space, { came: live });
    return { status: 'ok' };
}

/*
 * Room owed from now, down to `space`, or to more if more was said before, for an upload that waits for it or one that
 * just came in. The row says the largest that waits, until the worker has looked once (make-room.ts) or as much came
 * in: whoever still waits asks again within minutes, so nothing stays there that nobody wants any more.
 */
async function oweRoom(
    tx: Tx | typeof db,
    owner: RoomOwner,
    space: bigint,
    size: { waits: bigint } | { came: bigint },
) {
    const larger = sql`${driveRoom.wantedAt} > now() - ${WAITS_FOR} and ${driveRoom.wanted} > excluded.wanted`;
    const met = 'came' in size && sql`${driveRoom.wanted} <= ${size.came}`;
    await tx
        .insert(driveRoom)
        .values({
            ...owner,
            keepTo: space,
            ...('waits' in size && { wanted: size.waits, wantedAt: sql`now()` }),
        })
        .onConflictDoUpdate({
            target: 'groupId' in owner ? driveRoom.groupId : driveRoom.workspaceId,
            set: {
                keepTo: sql`greatest(${driveRoom.keepTo}, excluded.keep_to)`,
                askedAt: sql`clock_timestamp()`,
                lookAt: sql`now()`,
                // A smaller one leaves the time of the larger: that is how the worker knows what it has looked at.
                ...(met
                    ? {
                          wanted: sql`case when ${met} then null else ${driveRoom.wanted} end`,
                          wantedAt: sql`case when ${met} then null else ${driveRoom.wantedAt} end`,
                      }
                    : {
                          wanted: sql`case when ${larger} then ${driveRoom.wanted} else excluded.wanted end`,
                          wantedAt: sql`case when ${larger} then ${driveRoom.wantedAt} else excluded.wanted_at end`,
                      }),
            },
        });
}
/* For how long an upload that was told to wait is one that waits, where the worker doesn't come to it. */
export const WAITS_FOR = sql`interval '1 hour'`;

/*
 * Runs `work`, a whole transaction that asks `admit` and undoes everything where it refuses. A refusal for space is
 * looked at again if the drive had been counted wrongly. One that has to wait says so to the worker, in a transaction
 * of its own, as nothing of the refused one stays.
 */
export async function withRoom<T extends { status: string }>(work: () => Promise<T>): Promise<T> {
    const first = await work();
    const again = refusedForSpace(first) && (await setRight(await drivesOf(db, first.owner)));
    const done = again ? await work() : first;
    // Whose space it is stays here: a refusal says no more than it ever did.
    if (refusedForSpace(done)) return { status: done.status, free: done.free } as unknown as T;
    if (!isWaiting(done)) return done;
    const { owner, space, size } = done.wanted;
    await oweRoom(db, owner, space, { waits: size });
    return { status: done.status } as unknown as T;
}
type Answer = { status: string };
const refusedForSpace = (done: Answer): done is Extract<Refused, { status: 'over-quota' }> =>
    done.status === 'over-quota';
const isWaiting = (done: Answer): done is Extract<Refused, { status: 'making-room' }> =>
    done.status === 'making-room';

/* The drives an owner's space is for: this one, or the family's folders and its members' own files. */
export async function drivesOf(tx: Tx | typeof db, owner: RoomOwner) {
    if ('workspaceId' in owner) return [owner.workspaceId];
    const folders = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.groupId, owner.groupId));
    const own = await tx
        .select({ id: personalWorkspaces.workspaceId })
        .from(personalWorkspaces)
        .innerJoin(groupMemberships, eq(groupMemberships.userId, personalWorkspaces.userId))
        .where(
            and(
                eq(groupMemberships.groupId, owner.groupId),
                eq(groupMemberships.groupKind, 'family'),
                eq(groupMemberships.state, 'active'),
            ),
        );
    return [...folders, ...own].map((row) => row.id);
}

/*
 * An earlier version is to be the file again: it stops being one that gives way, so where it is bigger than the
 * present one the drive's files must have that much room, as for an upload. Nothing is stored that wasn't. Null: they
 * have. Takes the pool's lock, so the drive's is held and no storage row is written yet.
 */
export async function noRoomToRestore(
    tx: Tx,
    workspaceId: string,
    nodeId: string,
    fromVersionId: string,
) {
    if (!versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED) return null;
    const sizeOf = (versionId: SQL) => sql`(
        select coalesce(o.ciphertext_size, 0) from file_versions v
        join drive_objects o on o.id = v.object_id where v.id = ${versionId})`;
    const { rows } = await tx.execute<{ grows: string | null }>(sql`
        select (${sizeOf(sql`${fromVersionId}::uuid`)} - ${sizeOf(sql`n.current_version_id`)})::text as grows
        from drive_nodes n where n.id = ${nodeId}`);
    const grows = BigInt(rows[0]?.grows ?? 0);
    if (grows <= 0n) return null;
    const storage = await storageFigures(tx, workspaceId, { lock: true });
    // Its files are part of what is stored: what is free as it is, they may grow by.
    if (!storage || grows <= storage.free) return null;
    const beside = await besideVersions(tx, workspaceId, storage);
    if (!beside || grows <= beside.free) return null;
    return {
        status: 'over-quota' as const,
        free: beside.free > 0n ? beside.free : 0n,
        owner: ownerOf(workspaceId, storage),
    };
}
