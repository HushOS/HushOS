import { sql } from 'drizzle-orm';
import { bigint, check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './auth';
import { groups } from './groups';
import { workspaces } from './workspaces';

export const personalWorkspaces = pgTable('personal_workspaces', {
    userId: uuid('user_id')
        .primaryKey()
        .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
        .notNull()
        .unique()
        .references(() => workspaces.id, { onDelete: 'cascade' }),
});

// Byte counts are bigint end to end. APIs serialize them as decimal strings.
export const workspaceStorage = pgTable(
    'workspace_storage',
    {
        workspaceId: uuid('workspace_id')
            .primaryKey()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        baseQuotaBytes: bigint('base_quota_bytes', { mode: 'bigint' }).notNull(),
        usedBytes: bigint('used_bytes', { mode: 'bigint' }).notNull().default(0n),
        reservedBytes: bigint('reserved_bytes', { mode: 'bigint' }).notNull().default(0n),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        check(
            'workspace_storage_nonnegative',
            sql`${table.baseQuotaBytes} >= 0 and ${table.usedBytes} >= 0 and ${table.reservedBytes} >= 0`,
        ),
    ],
);

// An authenticated billing adapter can grant storage by a unique provider reference, as
// can referrals, and an operator from the management area (`source = 'admin'`, with who
// granted it and why). No quota-write API for members.
export const storageEntitlements = pgTable(
    'storage_entitlements',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        source: text().notNull(),
        sourceReference: text('source_reference').notNull().unique(),
        quotaBytes: bigint('quota_bytes', { mode: 'bigint' }).notNull(),
        startsAt: timestamp('starts_at', { withTimezone: true }).notNull().defaultNow(),
        expiresAt: timestamp('expires_at', { withTimezone: true }),
        revokedAt: timestamp('revoked_at', { withTimezone: true }),
        grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
        note: text(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('storage_entitlements_workspace_idx').on(table.workspaceId),
        check(
            'storage_entitlements_valid',
            sql`${table.quotaBytes} > 0 and (${table.expiresAt} is null or ${table.expiresAt} > ${table.startsAt}) and (${table.note} is null or char_length(${table.note}) between 1 and 500)`,
        ),
    ],
);

export const VERSION_TIMES = ['30 days', '1 year', '10 years'] as const;
/*
 * How long a drive keeps the last version of each month (docs/version-history-design.md 1). One row for a
 * person's own drive, and one for all of a family's folders: never a member's, so nobody who leaves changes it.
 * No row: a year.
 */
export const driveVersionSettings = pgTable(
    'drive_version_settings',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .unique()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        groupId: uuid('group_id')
            .unique()
            .references(() => groups.id, { onDelete: 'cascade' }),
        keep: text({ enum: VERSION_TIMES }).notNull().default('1 year'),
        // What held until the last change: for a day after it the longer of the two does.
        before: text({ enum: VERSION_TIMES }),
        changedAt: timestamp('changed_at', { withTimezone: true }),
        // Since when the worker found no plan here, where there was one. Null while there is.
        planGoneAt: timestamp('plan_gone_at', { withTimezone: true }),
    },
    (table) => [
        check(
            'drive_version_settings_valid',
            sql`num_nonnulls(${table.workspaceId}, ${table.groupId}) = 1 and ${table.keep} in ('30 days', '1 year', '10 years') and (${table.before} is null or ${table.before} in ('30 days', '1 year', '10 years')) and (${table.before} is null) = (${table.changedAt} is null)`,
        ),
    ],
);
