import { randomUUID } from 'node:crypto';
import {
    and,
    asc,
    count,
    desc,
    eq,
    ilike,
    isNotNull,
    isNull,
    or,
    sql,
    sum,
    type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from './client';
import {
    driveObjectDeletions,
    driveObjectHashes,
    driveObjects,
    driveReports,
    personalWorkspaces,
    sessions,
    storageEntitlements,
    users,
    workspaceStorage,
    workspaces,
} from './schema';

/* Suite 4: a stored file with no list of hashes to hold its bytes to, or one of the wrong length. */
const listLost = sql`${driveObjects.contentRoot} is not null and octet_length(${driveObjectHashes.hashes}) is distinct from 32 * ${driveObjects.chunkCount}`;

/*
 * What an operator sees: counts and bytes, never names or content. The store
 * audit's findings surface here so a lost object is the operator's discovery
 * before it is a customer's.
 */
export async function getOverview() {
    const [people] = await db
        .select({
            total: count(),
            admins: sql<number>`count(*) filter (where ${users.role} = 'admin')`.mapWith(Number),
        })
        .from(users);
    const [space] = await db
        .select({ total: count(), usedBytes: sum(workspaceStorage.usedBytes) })
        .from(workspaces)
        .leftJoin(workspaceStorage, eq(workspaceStorage.workspaceId, workspaces.id));
    const [objects] = await db
        .select({
            total: count(),
            ready: sql<number>`count(*) filter (where ${driveObjects.status} = 'ready')`.mapWith(
                Number,
            ),
            missing:
                sql<number>`count(*) filter (where ${driveObjects.status} = 'missing')`.mapWith(
                    Number,
                ),
            pending:
                sql<number>`count(*) filter (where ${driveObjects.status} = 'pending')`.mapWith(
                    Number,
                ),
            // Not a damaged one, nor one without its list: those are counted below, and never copied as they are.
            unreplicated:
                sql<number>`count(*) filter (where ${driveObjects.status} = 'ready' and ${driveObjects.replicatedAt} is null and ${driveObjects.damagedAt} is null and not (${listLost}))`.mapWith(
                    Number,
                ),
            damaged:
                sql<number>`count(*) filter (where ${driveObjects.damagedAt} is not null)`.mapWith(
                    Number,
                ),
            listsLost: sql<number>`count(*) filter (where ${listLost})`.mapWith(Number),
            cold: sql<number>`count(*) filter (where ${driveObjects.storageClass} = 'cold')`.mapWith(
                Number,
            ),
            bytes: sql<string>`coalesce(sum(${driveObjects.ciphertextSize}) filter (where ${driveObjects.status} = 'ready'), 0)::text`,
            lastAuditedAt: sql<Date | null>`max(${driveObjects.auditedAt})`,
        })
        .from(driveObjects)
        .leftJoin(driveObjectHashes, eq(driveObjectHashes.objectId, driveObjects.id));
    const [outbox] = await db
        .select({
            pending: count(),
            // Of those: the ones whose last try failed, as a store refused it or was away.
            failed: sql<number>`count(*) filter (where ${driveObjectDeletions.failedAt} is not null)`.mapWith(
                Number,
            ),
        })
        .from(driveObjectDeletions)
        // Not those that only wait out the replica's undo window; once it is over they count again.
        .where(
            and(
                isNull(driveObjectDeletions.doneAt),
                or(
                    isNull(driveObjectDeletions.primaryDeletedAt),
                    sql`${driveObjectDeletions.deleteReplicaAfter} <= now()`,
                ),
            ),
        );
    const [reports] = await db
        .select({
            open: sql<number>`count(*) filter (where ${driveReports.status} = 'open')`.mapWith(
                Number,
            ),
            held: sql<number>`count(*) filter (where ${driveReports.heldAt} is not null)`.mapWith(
                Number,
            ),
        })
        .from(driveReports);
    const missing = await db
        .select({
            objectId: driveObjects.id,
            workspaceId: driveObjects.workspaceId,
            ciphertextSize: driveObjects.ciphertextSize,
            replicatedAt: driveObjects.replicatedAt,
            copyFits: driveObjects.copyFits,
            auditedAt: driveObjects.auditedAt,
        })
        .from(driveObjects)
        .where(eq(driveObjects.status, 'missing'))
        .orderBy(desc(driveObjects.auditedAt))
        .limit(100);
    // Every job leaves these alone: they are the operator's.
    const damaged = await db
        .select({
            objectId: driveObjects.id,
            workspaceId: driveObjects.workspaceId,
            ciphertextSize: driveObjects.ciphertextSize,
            replicatedAt: driveObjects.replicatedAt,
            copyFits: driveObjects.copyFits,
            damagedAt: driveObjects.damagedAt,
        })
        .from(driveObjects)
        .where(isNotNull(driveObjects.damagedAt))
        .orderBy(desc(driveObjects.damagedAt))
        .limit(100);
    return {
        people: { total: people?.total ?? 0, admins: people?.admins ?? 0 },
        workspaces: { total: space?.total ?? 0, usedBytes: space?.usedBytes ?? '0' },
        objects: {
            total: objects?.total ?? 0,
            ready: objects?.ready ?? 0,
            missing: objects?.missing ?? 0,
            pending: objects?.pending ?? 0,
            unreplicated: objects?.unreplicated ?? 0,
            damaged: objects?.damaged ?? 0,
            listsLost: objects?.listsLost ?? 0,
            cold: objects?.cold ?? 0,
            bytes: objects?.bytes ?? '0',
            lastAuditedAt: objects?.lastAuditedAt ?? null,
        },
        outbox: { pending: outbox?.pending ?? 0, failed: outbox?.failed ?? 0 },
        reports: { open: reports?.open ?? 0, held: reports?.held ?? 0 },
        missing,
        damaged,
    };
}

/*
 * The lists behind the counts: accounts and workspaces, for an operator who
 * needs to find a person or see where the space goes. Account details (name,
 * email, role, dates) and numbers; never a file name or any content.
 */

/*
 * A workspace's allowance: its base plus every grant in force now, the same
 * rule getStorageAllowance applies one account at a time. Revoked, expired and
 * not-yet-started grants don't count.
 */
const quotaOf = sql<string>`(${workspaceStorage.baseQuotaBytes} + coalesce((select sum(${storageEntitlements.quotaBytes}) from ${storageEntitlements} where ${storageEntitlements.workspaceId} = ${workspaceStorage.workspaceId} and ${storageEntitlements.revokedAt} is null and ${storageEntitlements.startsAt} <= now() and (${storageEntitlements.expiresAt} is null or ${storageEntitlements.expiresAt} > now())), 0))::text`;

const lastSeenOf = sql<Date | null>`(select max(${sessions.lastSeenAt}) from ${sessions} where ${sessions.userId} = ${users.id})`;

export const ADMIN_PAGE = 50;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function listAccounts(input: {
    role?: 'admin' | 'member';
    query?: string;
    sort?: 'joined' | 'stored';
    offset?: number;
}) {
    const filters: SQL[] = [];
    if (input.role) filters.push(eq(users.role, input.role));
    const query = input.query?.trim();
    if (query) {
        // A search is literal text, not a pattern.
        const pattern = `%${query.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
        filters.push(or(ilike(users.email, pattern), ilike(users.name, pattern))!);
    }
    const where = filters.length ? and(...filters) : undefined;
    const [total] = await db.select({ total: count() }).from(users).where(where);
    const rows = await db
        .select({
            id: users.id,
            name: users.name,
            email: users.email,
            role: users.role,
            suspendedAt: users.suspendedAt,
            createdAt: users.createdAt,
            workspaceId: personalWorkspaces.workspaceId,
            usedBytes: sql<string>`coalesce(${workspaceStorage.usedBytes}, 0)::text`,
            quotaBytes: sql<
                string | null
            >`case when ${workspaceStorage.workspaceId} is null then null else ${quotaOf} end`,
            lastSeenAt: lastSeenOf,
        })
        .from(users)
        .leftJoin(personalWorkspaces, eq(personalWorkspaces.userId, users.id))
        .leftJoin(
            workspaceStorage,
            eq(workspaceStorage.workspaceId, personalWorkspaces.workspaceId),
        )
        .where(where)
        .orderBy(
            ...(input.sort === 'stored'
                ? [desc(sql`coalesce(${workspaceStorage.usedBytes}, 0)`), asc(users.id)]
                : [desc(users.createdAt), asc(users.id)]),
        )
        .limit(ADMIN_PAGE)
        .offset(Math.max(0, input.offset ?? 0));
    return { total: total?.total ?? 0, accounts: rows };
}

const granter = alias(users, 'granter');

export async function getAccount(userId: string) {
    const [account] = await db
        .select({
            id: users.id,
            name: users.name,
            email: users.email,
            role: users.role,
            suspendedAt: users.suspendedAt,
            createdAt: users.createdAt,
            emailVerifiedAt: users.emailVerifiedAt,
            workspaceId: personalWorkspaces.workspaceId,
            baseQuotaBytes: workspaceStorage.baseQuotaBytes,
            usedBytes: workspaceStorage.usedBytes,
            reservedBytes: workspaceStorage.reservedBytes,
            quotaBytes: sql<
                string | null
            >`case when ${workspaceStorage.workspaceId} is null then null else ${quotaOf} end`,
            lastSeenAt: lastSeenOf,
        })
        .from(users)
        .leftJoin(personalWorkspaces, eq(personalWorkspaces.userId, users.id))
        .leftJoin(
            workspaceStorage,
            eq(workspaceStorage.workspaceId, personalWorkspaces.workspaceId),
        )
        .where(eq(users.id, userId));
    if (!account) return null;
    const grants = account.workspaceId
        ? await db
              .select({
                  id: storageEntitlements.id,
                  source: storageEntitlements.source,
                  quotaBytes: storageEntitlements.quotaBytes,
                  startsAt: storageEntitlements.startsAt,
                  expiresAt: storageEntitlements.expiresAt,
                  revokedAt: storageEntitlements.revokedAt,
                  grantedByEmail: granter.email,
                  note: storageEntitlements.note,
              })
              .from(storageEntitlements)
              .leftJoin(granter, eq(granter.id, storageEntitlements.grantedBy))
              .where(eq(storageEntitlements.workspaceId, account.workspaceId))
              .orderBy(desc(storageEntitlements.startsAt), asc(storageEntitlements.id))
        : [];
    const [activeSessions] = await db
        .select({ total: count() })
        .from(sessions)
        .where(and(eq(sessions.userId, userId), sql`${sessions.expiresAt} > now()`));
    const [reports] = await db
        .select({
            total: count(),
            open: sql<number>`count(*) filter (where ${driveReports.status} = 'open')`.mapWith(
                Number,
            ),
        })
        .from(driveReports)
        .where(eq(driveReports.uploaderUserId, userId));
    const [objects] = account.workspaceId
        ? await db
              .select({
                  ready: sql<number>`count(*) filter (where ${driveObjects.status} = 'ready')`.mapWith(
                      Number,
                  ),
                  missing:
                      sql<number>`count(*) filter (where ${driveObjects.status} = 'missing')`.mapWith(
                          Number,
                      ),
              })
              .from(driveObjects)
              .where(eq(driveObjects.workspaceId, account.workspaceId))
        : [{ ready: 0, missing: 0 }];
    return {
        ...account,
        grants,
        activeSessions: activeSessions?.total ?? 0,
        reports: { total: reports?.total ?? 0, open: reports?.open ?? 0 },
        objects: { ready: objects?.ready ?? 0, missing: objects?.missing ?? 0 },
    };
}

export async function listWorkspaces(input: { sort?: 'stored' | 'created'; offset?: number }) {
    const [total] = await db.select({ total: count() }).from(workspaces);
    const rows = await db
        .select({
            id: workspaces.id,
            createdAt: workspaces.createdAt,
            ownerId: personalWorkspaces.userId,
            ownerEmail: users.email,
            usedBytes: sql<string>`coalesce(${workspaceStorage.usedBytes}, 0)::text`,
            quotaBytes: sql<
                string | null
            >`case when ${workspaceStorage.workspaceId} is null then null else ${quotaOf} end`,
            missing:
                sql<number>`(select count(*) from ${driveObjects} where ${driveObjects.workspaceId} = ${workspaces.id} and ${driveObjects.status} = 'missing')`.mapWith(
                    Number,
                ),
        })
        .from(workspaces)
        .leftJoin(workspaceStorage, eq(workspaceStorage.workspaceId, workspaces.id))
        .leftJoin(personalWorkspaces, eq(personalWorkspaces.workspaceId, workspaces.id))
        .leftJoin(users, eq(users.id, personalWorkspaces.userId))
        .orderBy(
            ...(input.sort === 'created'
                ? [desc(workspaces.createdAt), asc(workspaces.id)]
                : [desc(sql`coalesce(${workspaceStorage.usedBytes}, 0)`), asc(workspaces.id)]),
        )
        .limit(ADMIN_PAGE)
        .offset(Math.max(0, input.offset ?? 0));
    return { total: total?.total ?? 0, workspaces: rows };
}

/*
 * Storage an operator adds to an account by hand: an entitlement like a plan's
 * or an invite bonus's, from `admin`, naming who granted it. It counts at once
 * and stops counting when it expires or is revoked. Revoking touches only these;
 * a plan's or a referral's entitlement is its own system's to end.
 */
export const ADMIN_STORAGE_MAX_BYTES = 100n * 1024n ** 4n; // 100 TiB
export const ADMIN_STORAGE_NOTE_MAX = 500;

/* A workspace's allowance as the quota checks see it, inside a transaction. */
async function quotaIn(tx: Tx, workspaceId: string) {
    const [row] = await tx
        .select({ quotaBytes: quotaOf })
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, workspaceId));
    return row?.quotaBytes ?? null;
}

export async function grantAdminStorage(input: {
    workspaceId: string;
    quotaBytes: bigint;
    expiresAt: Date | null;
    actorUserId: string;
    note?: string | null;
}) {
    if (input.quotaBytes <= 0n || input.quotaBytes > ADMIN_STORAGE_MAX_BYTES)
        return { status: 'invalid-amount' as const };
    if (input.expiresAt && !(input.expiresAt.getTime() > Date.now()))
        return { status: 'invalid-expiry' as const };
    const note = input.note?.trim() || null;
    if (note && note.length > ADMIN_STORAGE_NOTE_MAX) return { status: 'invalid-note' as const };
    return db.transaction(async (tx) => {
        // The same lock an upload's quota check takes, so the two see each other whole.
        const [storage] = await tx
            .select({ workspaceId: workspaceStorage.workspaceId })
            .from(workspaceStorage)
            .where(eq(workspaceStorage.workspaceId, input.workspaceId))
            .for('update');
        if (!storage) return { status: 'not-found' as const };
        const [entitlement] = await tx
            .insert(storageEntitlements)
            .values({
                workspaceId: input.workspaceId,
                source: 'admin',
                sourceReference: `admin:${randomUUID()}`,
                quotaBytes: input.quotaBytes,
                expiresAt: input.expiresAt,
                grantedBy: input.actorUserId,
                note,
            })
            .returning({ id: storageEntitlements.id });
        return {
            status: 'ok' as const,
            entitlementId: entitlement!.id,
            quotaBytes: (await quotaIn(tx, input.workspaceId))!,
        };
    });
}

export async function revokeAdminStorage(entitlementId: string, workspaceId: string) {
    return db.transaction(async (tx) => {
        const [storage] = await tx
            .select({ workspaceId: workspaceStorage.workspaceId })
            .from(workspaceStorage)
            .where(eq(workspaceStorage.workspaceId, workspaceId))
            .for('update');
        if (!storage) return { status: 'not-found' as const };
        const [entitlement] = await tx
            .select({ revokedAt: storageEntitlements.revokedAt })
            .from(storageEntitlements)
            .where(
                and(
                    eq(storageEntitlements.id, entitlementId),
                    eq(storageEntitlements.workspaceId, workspaceId),
                    eq(storageEntitlements.source, 'admin'),
                ),
            );
        if (!entitlement) return { status: 'not-found' as const };
        // Revoking twice keeps the first time.
        if (!entitlement.revokedAt)
            await tx
                .update(storageEntitlements)
                .set({ revokedAt: new Date() })
                .where(eq(storageEntitlements.id, entitlementId));
        return { status: 'ok' as const, quotaBytes: (await quotaIn(tx, workspaceId))! };
    });
}
