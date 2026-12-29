import { sql } from 'drizzle-orm';
import {
    bigint,
    check,
    index,
    integer,
    pgTable,
    text,
    timestamp,
    unique,
    uuid,
} from 'drizzle-orm/pg-core';
import { users } from './auth';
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
        /*
         * Of `used_bytes`, what the files are now, the Trash included: the rest is their earlier versions and what
         * waits from links. Kept by a trigger of `drive_nodes`, whichever server writes there. Null until the
         * worker has counted a drive from before the column, or where the trigger couldn't tell: not known.
         */
        presentBytes: bigint('present_bytes', { mode: 'bigint' }).default(0n),
        // When both were last compared with the rows (counted.ts).
        countedAt: timestamp('counted_at', { withTimezone: true }),
        /*
         * Of a person who left a family: until when its plan gave their files room, and how much, which their earlier
         * versions go on having (earlier-versions.ts, keepFamilySpace). Here and not with the membership, which goes
         * before they do. Only the first: not known how much, as for whoever left before this was written down.
         */
        familyUntil: timestamp('family_until', { withTimezone: true }),
        familySpace: bigint('family_space', { mode: 'bigint' }),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('workspace_storage_uncounted_idx')
            .on(table.workspaceId)
            .where(sql`present_bytes is null`),
        check(
            'workspace_storage_nonnegative',
            sql`${table.baseQuotaBytes} >= 0 and ${table.usedBytes} >= 0 and ${table.reservedBytes} >= 0`,
        ),
        check(
            'workspace_storage_family_valid',
            sql`${table.familySpace} is null or (${table.familySpace} > 0 and ${table.familyUntil} is not null)`,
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
        // No foreign key, as in driveRoom below. The family's purge deletes the row.
        groupId: uuid('group_id').unique(),
        keep: text({ enum: VERSION_TIMES }).notNull().default('1 year'),
        // What held until the last change: for a day after it the longer of the two does.
        before: text({ enum: VERSION_TIMES }),
        changedAt: timestamp('changed_at', { withTimezone: true }),
        // Since when the worker found no plan here, where there was one. Null while there is.
        planGoneAt: timestamp('plan_gone_at', { withTimezone: true }),
        // When everybody who is to know had been told what that means here (version-notices.ts), or there was nothing
        // to tell. Nothing goes for that end before then. Older than `plan_gone_at`, it is about an earlier one.
        toldAt: timestamp('told_at', { withTimezone: true }),
    },
    (table) => [
        check(
            'drive_version_settings_valid',
            sql`num_nonnulls(${table.workspaceId}, ${table.groupId}) = 1 and ${table.keep} in ('30 days', '1 year', '10 years') and (${table.before} is null or ${table.before} in ('30 days', '1 year', '10 years')) and (${table.before} is null) = (${table.changedAt} is null)`,
        ),
    ],
);

/*
 * An email about older versions that go once a plan has ended: to one person, about one drive or family and one end.
 * There from when it is owed. No foreign key to users: writing it would wait for the account's row.
 */
export const driveVersionNotices = pgTable(
    'drive_version_notices',
    {
        id: uuid().defaultRandom().primaryKey(),
        settingId: uuid('setting_id')
            .notNull()
            .references(() => driveVersionSettings.id, { onDelete: 'cascade' }),
        userId: uuid('user_id').notNull(),
        // Which end: the setting's `plan_gone_at`.
        goneAt: timestamp('gone_at', { withTimezone: true }).notNull(),
        // When it may be tried (again). A run that takes it puts this off, and no other takes it meanwhile.
        nextAt: timestamp('next_at', { withTimezone: true }).notNull().defaultNow(),
        failures: integer().notNull().default(0),
        // Of those, how many count against the address: the provider had taken another of these emails since the last.
        refused: integer().notNull().default(0),
        // The first failure, and the last.
        failedAt: timestamp('failed_at', { withTimezone: true }),
        lastFailedAt: timestamp('last_failed_at', { withTimezone: true }),
        // When the provider had it.
        sentAt: timestamp('sent_at', { withTimezone: true }),
    },
    (table) => [
        unique('drive_version_notices_once').on(table.settingId, table.userId, table.goneAt),
        index('drive_version_notices_due_idx')
            .on(table.nextAt)
            .where(sql`sent_at is null`),
        check(
            'drive_version_notices_valid',
            sql`(${table.failures} = 0) = (${table.failedAt} is null) and (${table.failures} = 0) = (${table.lastFailedAt} is null) and ${table.refused} between 0 and ${table.failures}`,
        ),
    ],
);

/*
 * How far a round over all drives has come that takes the worker more than one run (rounds.ts): the last drive that
 * had its turn. No row: it begins at the first.
 */
export const driveRounds = pgTable('drive_rounds', {
    name: text().primaryKey(),
    after: uuid().notNull(),
});

/*
 * Room to be made: earlier versions that have to go because an upload was let in beside them, or waits for them
 * (docs/version-history-design.md 3, make-room.ts). Owed by a drive, or by a family's pool, and never by whoever
 * uploaded: it stands when they leave. A row stays until there is room and nothing is being uploaded.
 */
export const driveRoom = pgTable(
    'drive_room',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .unique()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        // No foreign key: it would wait for the family's row, which a change to the family holds while it waits for
        // the folder that the upload holds. The worker clears the row of a family that is gone.
        groupId: uuid('group_id').unique(),
        // The space there was as uploads were let in, the largest of them: no room is made below it.
        keepTo: bigint('keep_to', { mode: 'bigint' }).notNull(),
        // The largest upload that was told to wait since the worker last looked, and when that one was.
        wanted: bigint({ mode: 'bigint' }),
        wantedAt: timestamp('wanted_at', { withTimezone: true }),
        askedAt: timestamp('asked_at', { withTimezone: true }).notNull().defaultNow(),
        lookAt: timestamp('look_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('drive_room_look_idx').on(table.lookAt),
        check(
            'drive_room_valid',
            sql`num_nonnulls(${table.workspaceId}, ${table.groupId}) = 1 and ${table.keepTo} > 0 and (${table.wanted} is null) = (${table.wantedAt} is null) and (${table.wanted} is null or ${table.wanted} > 0)`,
        ),
    ],
);
