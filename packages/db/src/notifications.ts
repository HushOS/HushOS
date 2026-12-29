import { and, desc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import {
    accountDevices,
    folderRegistrations,
    groupMemberships,
    NOTIFICATION_KINDS,
    notificationDataValid,
    notificationEvents,
    notificationRegistrations,
    notificationSettings,
    type NotificationClass,
    type NotificationData,
    type NotificationKind,
    personalWorkspaces,
    sessions,
    users,
    workspaces,
} from './schema';

/* Notifications (docs/devices-design.md 5); the tables are in schema/notifications.ts. */

/* While an app has an unfetched `other` ping this recent, no other `other` ping goes to it. */
export const OTHER_PING_COALESCE_MS = 60_000;
/* How long an event can be fetched; a device that slept longer finds it gone. */
export const NOTIFICATION_RETENTION_DAYS = 30;
/* The most a list hands a device at once; it asks again for the rest. */
export const NOTIFICATION_LIST_LIMIT = 100;

export type NotificationEvent = {
    id: string;
    kind: NotificationKind;
    data: Record<string, unknown>;
    createdAt: Date;
};

const eventColumns = {
    id: notificationEvents.id,
    kind: notificationEvents.kind,
    data: notificationEvents.data,
    createdAt: notificationEvents.createdAt,
};

const liveDevice = and(
    eq(accountDevices.id, notificationRegistrations.deviceId),
    isNull(accountDevices.revokedAt),
);

/*
 * Registers (or replaces) a device's relay handle. A new registration's list starts after the
 * newest event the account already has, so a device that just asked for pushes is not handed
 * everything from the last 30 days.
 */
/* Where a device's pushes go: the relay (phone apps) or a browser's push service. */
export type PushTarget =
    | { handle: string }
    | { webPush: { endpoint: string; p256dh: string; auth: string } };

export async function putRegistration(input: {
    userId: string;
    deviceId: string;
    target: PushTarget;
}) {
    const columns =
        'handle' in input.target
            ? { handle: input.target.handle, webEndpoint: null, webP256dh: null, webAuth: null }
            : {
                  handle: null,
                  webEndpoint: input.target.webPush.endpoint,
                  webP256dh: input.target.webPush.p256dh,
                  webAuth: input.target.webPush.auth,
              };
    return db.transaction(async (tx) => {
        const [newest] = await tx
            .select({ seq: notificationEvents.seq })
            .from(notificationEvents)
            .where(eq(notificationEvents.userId, input.userId))
            .orderBy(desc(notificationEvents.seq))
            .limit(1);
        await tx
            .insert(notificationRegistrations)
            .values({
                deviceId: input.deviceId,
                userId: input.userId,
                ...columns,
                listSeq: newest?.seq ?? 0,
            })
            .onConflictDoUpdate({
                target: notificationRegistrations.deviceId,
                // A device keeps its own place in the list when where it is reached changes.
                set: { ...columns, updatedAt: sql`now()` },
                where: eq(notificationRegistrations.userId, input.userId),
            });
    });
}

/* Whether this device had a registration, now removed. */
export async function deleteRegistration(userId: string, deviceId: string) {
    const removed = await db
        .delete(notificationRegistrations)
        .where(
            and(
                eq(notificationRegistrations.deviceId, deviceId),
                eq(notificationRegistrations.userId, userId),
            ),
        )
        .returning({ deviceId: notificationRegistrations.deviceId });
    return removed.length > 0;
}

export async function getSettings(userId: string, on: Tx | typeof db = db) {
    const [row] = await on
        .select({ shared: notificationSettings.shared, family: notificationSettings.family })
        .from(notificationSettings)
        .where(eq(notificationSettings.userId, userId));
    return row ?? { shared: true, family: true };
}

/* Changes the settings given and leaves the other as it is; both, as they are now. */
export async function putSettings(
    userId: string,
    settings: { shared?: boolean; family?: boolean },
) {
    const [row] = await db
        .insert(notificationSettings)
        .values({ userId, ...settings })
        .onConflictDoUpdate({
            target: notificationSettings.userId,
            set: { ...settings, updatedAt: sql`now()` },
        })
        .returning({ shared: notificationSettings.shared, family: notificationSettings.family });
    return row!;
}

/* The setting that turns a kind off; one that isn't here can't be. */
const SETTING_OF: Partial<Record<NotificationKind, 'shared' | 'family'>> = {
    shared: 'shared',
    'link-files': 'shared',
    'family-invitation': 'family',
    'family-waiting': 'family',
    'stand-in-named': 'family',
    'takeover-asked-family': 'family',
    'takeover-stopped': 'family',
    'takeover-ready': 'family',
    'takeover-done-family': 'family',
};

/* Whether this person has a kind on; one that has no setting always is. */
export async function wantsKind(userId: string, kind: NotificationKind, on: Tx | typeof db = db) {
    const setting = SETTING_OF[kind];
    return !setting || (await getSettings(userId, on))[setting];
}

/* The events a device may be handed: the account's, and the ones that are its alone. */
const forDevice = (deviceId: string) =>
    or(isNull(notificationEvents.deviceId), eq(notificationEvents.deviceId, deviceId));

/* A browser to push to, with its device so a subscription its push service dropped can go. */
export type WebPushTarget = { deviceId: string; endpoint: string; p256dh: string; auth: string };

const targetColumns = {
    deviceId: notificationRegistrations.deviceId,
    handle: notificationRegistrations.handle,
    webEndpoint: notificationRegistrations.webEndpoint,
    webP256dh: notificationRegistrations.webP256dh,
    webAuth: notificationRegistrations.webAuth,
};

function targets(
    rows: {
        deviceId: string;
        handle: string | null;
        webEndpoint: string | null;
        webP256dh: string | null;
        webAuth: string | null;
    }[],
) {
    return {
        handles: rows.flatMap((row) => (row.handle ? [row.handle] : [])),
        webPush: rows.flatMap((row) =>
            row.webEndpoint && row.webP256dh && row.webAuth
                ? [
                      {
                          deviceId: row.deviceId,
                          endpoint: row.webEndpoint,
                          p256dh: row.webP256dh,
                          auth: row.webAuth,
                      },
                  ]
                : [],
        ),
    };
}

/*
 * Every event is stored here. A device's place in its list is the last `seq` it was handed, so an
 * account's events must commit in the order of their numbers: one that committed after a later one
 * was listed would be passed over for good. So the account's row is locked before the number is
 * taken, and the next event waits for this one's commit.
 *
 * The order: families, then accounts (several by id, as link-notices.ts does, before anything
 * below), then the account's own rows, its registrations last. `passStep` holds the account
 * already. No key update, so rows that only reference the account don't wait for it.
 */
async function insertEvent(
    tx: Tx,
    input: {
        userId: string;
        kind: NotificationKind;
        data?: Record<string, unknown>;
        onlyDeviceId?: string | null;
        now?: Date;
    },
) {
    // Refused before anything is stored: an event no device can read is worse than none, since
    // every device of the account would be pinged for it and then shown nothing.
    if (!NOTIFICATION_KINDS[input.kind] || !notificationDataValid(input.kind, input.data ?? {}))
        throw new Error(
            `A ${String(input.kind)} notification was refused: its data is not that kind's.`,
        );
    await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, input.userId))
        .for('no key update');
    const [event] = await tx
        .insert(notificationEvents)
        .values({
            userId: input.userId,
            kind: input.kind,
            data: input.data ?? {},
            deviceId: input.onlyDeviceId ?? null,
            createdAt: input.now ?? new Date(),
        })
        .returning({ id: notificationEvents.id });
    return event!.id;
}

/*
 * Records an event for an account and says which handles to ping, or that the person turned this
 * kind off (nothing recorded). Security notices always go to every live registered device. An
 * `other` event skips an app that still has an unfetched `other` ping from the last minute: it
 * will fetch this one with the rest when it wakes. Those it pings are marked pinged in the same
 * transaction, so two events at once cannot both ping one. A browser is always pushed to: it shows
 * the event a push names and asks for no others, so one held back would never be shown. It puts
 * those that say the same in one notice itself (apps/web/public/push-sw.js).
 *
 * `onlyDeviceId`: the event is that one device's. No other device is pinged for it, and no
 * other is handed it by `listPending` or `getEvent`. `on`: the transaction it belongs in, if any.
 */
export type RecordedEvent = {
    id: string;
    class: NotificationClass;
    handles: string[];
    webPush: WebPushTarget[];
};
export async function recordEvent(
    input: {
        userId: string;
        kind: NotificationKind;
        data?: Record<string, unknown>;
        onlyDeviceId?: string | null;
        now?: Date;
    },
    on: Tx | typeof db = db,
): Promise<RecordedEvent | null> {
    const eventClass = NOTIFICATION_KINDS[input.kind];
    if (!(await wantsKind(input.userId, input.kind, on))) return null;
    const now = input.now ?? new Date();
    return on.transaction(async (tx) => {
        const id = await insertEvent(tx, { ...input, now });
        const registered = await tx
            .select({
                ...targetColumns,
                otherPingedAt: notificationRegistrations.otherPingedAt,
                otherPingOpen: notificationRegistrations.otherPingOpen,
            })
            .from(notificationRegistrations)
            .innerJoin(accountDevices, liveDevice)
            .where(
                and(
                    eq(notificationRegistrations.userId, input.userId),
                    input.onlyDeviceId
                        ? eq(notificationRegistrations.deviceId, input.onlyDeviceId)
                        : undefined,
                ),
            )
            .for('update', { of: notificationRegistrations });
        if (eventClass === 'security') return { id, class: eventClass, ...targets(registered) };
        const coalesceFrom = now.getTime() - OTHER_PING_COALESCE_MS;
        const due = registered.filter(
            (r) =>
                !r.handle ||
                !(r.otherPingOpen && r.otherPingedAt && r.otherPingedAt.getTime() > coalesceFrom),
        );
        const apps = due.filter((r) => r.handle).map((r) => r.deviceId);
        if (apps.length)
            await tx
                .update(notificationRegistrations)
                .set({ otherPingedAt: now, otherPingOpen: true })
                .where(inArray(notificationRegistrations.deviceId, apps));
        return { id, class: eventClass, ...targets(due) };
    });
}

/*
 * Stores a security event inside the transaction of what it tells of, so neither is there without
 * the other. Nobody is pinged by it: once that has committed the caller pings `securityTargets`,
 * and a device no ping reaches finds the event in its list.
 */
export async function storeSecurityEvent<K extends NotificationKind>(
    tx: Tx,
    input: { userId: string; kind: K; data: NotificationData[K] },
) {
    // The kinds a person can turn off go through `recordEvent`, which asks their settings.
    if (NOTIFICATION_KINDS[input.kind] !== 'security')
        throw new Error(`A ${input.kind} notification is not a security event.`);
    return insertEvent(tx, input);
}

/* Where a security event is pinged: every device of the account registered now, and not removed. */
export async function securityTargets(userId: string, on: Tx | typeof db = db) {
    return targets(
        await on
            .select(targetColumns)
            .from(notificationRegistrations)
            .innerJoin(accountDevices, liveDevice)
            .where(eq(notificationRegistrations.userId, userId)),
    );
}

/*
 * One of the account's events by the id a push named, or null for any other id or an expired one.
 * It does not answer the device's open ping: only a list does, since a device that fetched just
 * this one has not seen what arrived while its ping was open (the apps list on every wake).
 * An event that is one device's is null for every other.
 */
export async function getEvent(userId: string, id: string, deviceId: string) {
    const [event] = await db
        .select(eventColumns)
        .from(notificationEvents)
        .where(
            and(
                eq(notificationEvents.id, id),
                eq(notificationEvents.userId, userId),
                forDevice(deviceId),
                gt(notificationEvents.createdAt, retentionStart()),
            ),
        );
    return (event as NotificationEvent | undefined) ?? null;
}

/*
 * What this device has not been handed yet, oldest first, and moves its place past them. A device
 * that is not registered gets the account's events of the last 30 days, without a place to keep.
 */
export async function listPending(userId: string, deviceId: string) {
    return db.transaction(async (tx) => {
        const [registration] = await tx
            .select({ listSeq: notificationRegistrations.listSeq })
            .from(notificationRegistrations)
            .where(
                and(
                    eq(notificationRegistrations.deviceId, deviceId),
                    eq(notificationRegistrations.userId, userId),
                ),
            )
            .for('update');
        const rows = await tx
            .select({ seq: notificationEvents.seq, ...eventColumns })
            .from(notificationEvents)
            .where(
                and(
                    eq(notificationEvents.userId, userId),
                    forDevice(deviceId),
                    gt(notificationEvents.seq, registration?.listSeq ?? 0),
                    gt(notificationEvents.createdAt, retentionStart()),
                ),
            )
            .orderBy(notificationEvents.seq)
            .limit(NOTIFICATION_LIST_LIMIT + 1);
        const page = rows.slice(0, NOTIFICATION_LIST_LIMIT);
        if (registration)
            await tx
                .update(notificationRegistrations)
                .set({
                    otherPingOpen: false,
                    ...(page.length ? { listSeq: page.at(-1)!.seq } : {}),
                })
                .where(eq(notificationRegistrations.deviceId, deviceId));
        return {
            events: page.map((row) => ({
                id: row.id,
                kind: row.kind,
                data: row.data,
                createdAt: row.createdAt,
            })),
            more: rows.length > NOTIFICATION_LIST_LIMIT,
        };
    });
}

function retentionStart() {
    return new Date(Date.now() - NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

/* Deletes events past their 30 days, in batches until none are left; the cleanup job calls it. */
export async function purgeExpiredEvents(batchSize = 500) {
    let total = 0;
    for (;;) {
        const doomed = db
            .select({ seq: notificationEvents.seq })
            .from(notificationEvents)
            .where(lt(notificationEvents.createdAt, retentionStart()))
            .limit(batchSize);
        const removed = await db
            .delete(notificationEvents)
            .where(inArray(notificationEvents.seq, doomed))
            .returning({ seq: notificationEvents.seq });
        total += removed.length;
        if (removed.length < batchSize) return total;
    }
}

/* The account an invited address belongs to, if any: an invitation to it is also a notification. */
export async function accountIdByEmail(normalizedEmail: string) {
    const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.normalizedEmail, normalizedEmail))
        .limit(1);
    return row?.id ?? null;
}

/* Who is told that someone waits to be let into a family: its active members who hold `members`. */
export async function memberHoldersOf(groupId: string, on: Tx | typeof db = db) {
    const rows = await on
        .select({ userId: groupMemberships.userId })
        .from(groupMemberships)
        .where(
            and(
                eq(groupMemberships.groupId, groupId),
                eq(groupMemberships.state, 'active'),
                sql`'members' = any(${groupMemberships.roles})`,
            ),
        );
    return rows.map((row) => row.userId);
}

/*
 * Registrations of devices removed some other way (revoked as idle by the cleanup job): the
 * removal paths that sign a device out delete its registrations at once.
 */
export async function dropRevokedRegistrations() {
    let dropped = 0;
    for (const table of [notificationRegistrations, folderRegistrations]) {
        const removed = await db
            .delete(table)
            .where(
                inArray(
                    table.deviceId,
                    db
                        .select({ id: accountDevices.id })
                        .from(accountDevices)
                        .where(sql`${accountDevices.revokedAt} is not null`),
                ),
            )
            .returning({ deviceId: table.deviceId });
        dropped += removed.length;
    }
    return dropped;
}

/* ------------------------------------------------------------------------- */
/* The HushOS folder in a Mac's Finder                                        */
/* ------------------------------------------------------------------------- */

/* A drive that keeps changing is pushed about at most this often; the relay allows no more. */
export const FOLDER_PING_INTERVAL_MS = 30_000;

/*
 * Registers (or replaces) where a Mac is told that the account's own drive changed. Nobody knows
 * how far its Finder has looked, so a handle new here is told once at once, and from then on of
 * what is news. False, and nothing kept, when the session it came with is over: asked under the account's row, which every end of a session takes first
 * (a password change, a recovery, a sign-out), so none of them can be overtaken by it.
 */
export async function putFolderRegistration(input: {
    userId: string;
    deviceId: string;
    handle: string;
    tokenHash: Buffer;
}) {
    const { userId, deviceId, handle } = input;
    return db.transaction(async (tx) => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
        const [session] = await tx
            .select({ id: sessions.id })
            .from(sessions)
            .where(
                and(
                    eq(sessions.tokenHash, input.tokenHash),
                    eq(sessions.userId, userId),
                    eq(sessions.deviceId, deviceId),
                    gt(sessions.expiresAt, new Date()),
                ),
            );
        if (!session) return false;
        await tx
            .insert(folderRegistrations)
            .values({ userId, deviceId, handle, pingedSeq: 0 })
            .onConflictDoUpdate({
                target: folderRegistrations.deviceId,
                set: { handle, pingedSeq: 0, pingedAt: null },
                setWhere: and(
                    eq(folderRegistrations.userId, userId),
                    ne(folderRegistrations.handle, handle),
                ),
            });
        return true;
    });
}

/* Whether this device had one, now removed. */
export async function deleteFolderRegistration(userId: string, deviceId: string) {
    const removed = await db
        .delete(folderRegistrations)
        .where(
            and(eq(folderRegistrations.deviceId, deviceId), eq(folderRegistrations.userId, userId)),
        )
        .returning({ deviceId: folderRegistrations.deviceId });
    return removed.length > 0;
}

export type FolderPing = { deviceId: string; handle: string; seq: number };

/*
 * The Macs to tell that their drive changed, each held for the half minute from now, so two
 * workers never both tell one. Held is not told: `folderPingsTaken` says which the relay took, and
 * one it didn't, or whose worker stopped, comes up again at the end of the half minute.
 */
export async function takeFolderPings(now: Date, limit: number): Promise<FolderPing[]> {
    const due = db
        .select({
            deviceId: folderRegistrations.deviceId,
            seq: sql<number>`${workspaces.changeSeq}`.mapWith(Number).as('seq'),
        })
        .from(folderRegistrations)
        .innerJoin(
            accountDevices,
            and(
                eq(accountDevices.id, folderRegistrations.deviceId),
                isNull(accountDevices.revokedAt),
            ),
        )
        // Signed out by time alone, or its account suspended, a Mac could ask nothing when told.
        .innerJoin(
            sessions,
            and(eq(sessions.deviceId, folderRegistrations.deviceId), gt(sessions.expiresAt, now)),
        )
        .innerJoin(personalWorkspaces, eq(personalWorkspaces.userId, folderRegistrations.userId))
        .innerJoin(workspaces, eq(workspaces.id, personalWorkspaces.workspaceId))
        .where(
            and(
                gt(workspaces.changeSeq, folderRegistrations.pingedSeq),
                or(
                    isNull(folderRegistrations.pingedAt),
                    lte(
                        folderRegistrations.pingedAt,
                        new Date(now.getTime() - FOLDER_PING_INTERVAL_MS),
                    ),
                ),
            ),
        )
        // Who has waited longest, so a long list is worked through and nobody is left for last.
        .orderBy(sql`${folderRegistrations.pingedAt} nulls first`)
        .limit(limit)
        .for('update', { of: folderRegistrations, skipLocked: true })
        .as('due');
    return db
        .update(folderRegistrations)
        .set({ pingedAt: now })
        .from(due)
        .where(eq(folderRegistrations.deviceId, due.deviceId))
        .returning({
            deviceId: folderRegistrations.deviceId,
            handle: folderRegistrations.handle,
            seq: due.seq,
        });
}

/* The relay took these: what had changed by then is told. Never for a handle replaced meanwhile, nor back over a later one. */
export async function folderPingsTaken(pings: FolderPing[]) {
    for (const ping of pings)
        await db
            .update(folderRegistrations)
            .set({ pingedSeq: ping.seq })
            .where(
                and(
                    eq(folderRegistrations.deviceId, ping.deviceId),
                    eq(folderRegistrations.handle, ping.handle),
                    lt(folderRegistrations.pingedSeq, ping.seq),
                ),
            );
}

/* A browser's subscription its push service no longer has (404 or 410): no more pushes to it. */
export async function dropWebSubscription(deviceId: string, endpoint: string) {
    await db
        .delete(notificationRegistrations)
        .where(
            and(
                eq(notificationRegistrations.deviceId, deviceId),
                eq(notificationRegistrations.webEndpoint, endpoint),
            ),
        );
}
