import type { ServedLink } from '@hushos/crypto/identity-v3';
import { SIZES } from '@hushos/crypto/sizes';
import { sql } from 'drizzle-orm';
import {
    type AnyPgColumn,
    bigint,
    boolean,
    check,
    foreignKey,
    index,
    integer,
    jsonb,
    pgTable,
    primaryKey,
    smallint,
    text,
    timestamp,
    unique,
    uniqueIndex,
    uuid,
} from 'drizzle-orm/pg-core';
import { bytes, oneOf, personSignature } from './bytes';
import { bytea, users } from './auth';
import type { LinkNotice } from './notifications';
import {
    anySignature,
    listSignature,
    originSigner,
    recordSignature,
    rekeySignature,
    writerSignature,
} from './signatures';
import { workspaces } from './workspaces';

/*
 * Drive, as fixed by docs/drive-design.md. The tree is an adjacency list in
 * `drive_nodes`; a file's bytes are a `drive_objects` row in the store, pointed at
 * by a `file_versions` row that also carries the wrap of the object's content key
 * under the node's key. Byte counts are bigint; envelopes are bytea with length
 * checks. The server sees no key, no name and no plaintext byte: every envelope
 * column is opaque here and opened only in the client's crypto worker.
 */

/* A version's envelope: of suite 1, of 2 and 3, and of 4. */
const VERSION_ENVELOPES = oneOf(
    SIZES.versionEnvelope[1],
    SIZES.versionEnvelope[3],
    SIZES.versionEnvelopeV4,
);

export const driveNodes = pgTable(
    'drive_nodes',
    {
        id: uuid().primaryKey(), // client-generated
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        parentId: uuid('parent_id'), // null only for the root
        kind: text().notNull().$type<'folder' | 'file'>(),
        keyEpoch: integer('key_epoch').notNull(),
        parentKeyEpoch: integer('parent_key_epoch').notNull(),
        keyEnvelope: bytea('key_envelope'), // null once purged (tombstone)
        prevKeyEnvelope: bytea('prev_key_envelope'), // during a rotation only: the previous key ...
        prevKeyEpoch: integer('prev_key_epoch'), // ... at its epoch ...
        prevParentKeyEpoch: integer('prev_parent_key_epoch'), // ... under the previous parent key
        metadataVersion: integer('metadata_version').notNull().default(1),
        metadataEnvelope: bytea('metadata_envelope'), // null once purged
        // How the key and metadata envelopes are sealed; readers refuse a suite they do not know.
        envelopeSuite: smallint('envelope_suite').notNull().default(1),
        // Who wrote the metadata envelope, and their Ed25519 signature over it (see
        // docs/integrity-design.md). The server checked it on write; readers check again.
        // Null on nodes written before signatures. No foreign key: in a family's folder the id outlives
        // the account, elsewhere it goes with it (the triggers in the migration 20261228230500_former_writers).
        metadataSignerId: uuid('metadata_signer'),
        metadataSignature: recordSignature('metadata_signature'),
        /*
         * A re-keyed record's origin (docs/integrity-design.md, "Re-keyed records"): the
         * envelope its writer signed, under the node key before a rotation; the writer and
         * their signature, copied by the server from the row as it stood; the key that opens
         * that envelope alone, wrapped under the current node key; and the re-keyer's
         * signature over the binding. The re-keyer is `metadata_signer`, who sealed the
         * current envelope. The origin signer has no foreign key: a deleted account leaves
         * its id (never null while an origin is kept), so a gone writer reads as
         * someone unknown while the re-keyer still verifies. All null on a record no rotation re-keyed, and cleared by every write
         * that sets the envelope outside a rotation.
         */
        metadataOriginEnvelope: bytea('metadata_origin_envelope'),
        metadataOriginKeyEnvelope: bytea('metadata_origin_key_envelope'),
        metadataOriginSignerId: uuid('metadata_origin_signer'),
        metadataOriginSignature: recordSignature('metadata_origin_signature'),
        metadataRekeySignature: recordSignature('metadata_rekey_signature'),
        /*
         * Evidence that a rotation dropped a kept origin (it did not bind for the rotating
         * client, or so it said): whose signature it carried and who dropped it, the first
         * drop until the record is purged (a rename keeps it, so it cannot hide a drop). The
         * server cannot check binding, so it keeps the trace, for Info and in
         * drive_origin_drops. Readers name nobody from it that a signature does not confirm.
         */
        metadataDroppedSignerId: uuid('metadata_dropped_signer'),
        metadataOriginDroppedBy: uuid('metadata_origin_dropped_by'),
        /*
         * A key change carried this envelope as it was, since no key of the item opened it
         * (docs/drive-design.md, "Items that don't open in a key change"). Every reader takes it as not
         * opening, whatever key the item has later. A new name clears it.
         */
        metadataUnopened: boolean('metadata_unopened').notNull().default(false),
        /*
         * During a key change only, after a batch by a family member who doesn't manage the family:
         * the name record as it stood before, as the previous key envelope is kept. If the key that
         * batch gave opens for nobody, a freeze puts both back (rotations.ts, freezeNodeIn); the
         * finish clears them with the previous envelopes.
         *
         * `prevMetadataKeyEpoch` is the key it was sealed under, and it counts only beside a previous
         * envelope of that epoch: a container that knows nothing of these columns ends a change
         * without clearing them, and a later change must never take that name for its own.
         */
        prevMetadataKeyEpoch: integer('prev_metadata_key_epoch'),
        prevMetadataVersion: integer('prev_metadata_version'),
        prevMetadataEnvelope: bytea('prev_metadata_envelope'),
        prevMetadataSignerId: uuid('prev_metadata_signer'),
        prevMetadataSignature: recordSignature('prev_metadata_signature'),
        prevMetadataOriginEnvelope: bytea('prev_metadata_origin_envelope'),
        prevMetadataOriginKeyEnvelope: bytea('prev_metadata_origin_key_envelope'),
        prevMetadataOriginSignerId: uuid('prev_metadata_origin_signer'),
        prevMetadataOriginSignature: recordSignature('prev_metadata_origin_signature'),
        prevMetadataRekeySignature: recordSignature('prev_metadata_rekey_signature'),
        prevMetadataUnopened: boolean('prev_metadata_unopened'),
        currentVersionId: uuid('current_version_id').references(
            (): AnyPgColumn => fileVersions.id,
            { onDelete: 'set null' },
        ),
        /*
         * How often `current_version_id` changed: by a save, an editing session's next one, a restore. What deletes a
         * file's whole history asks for it (discardHistory). A trigger counts, so that no way of changing it can
         * be forgotten, on a server from before it either.
         */
        versionChanges: integer('version_changes').notNull().default(0),
        createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
        /*
         * The link whose visitor this came from (drive_add_links), and the change number of the last
         * thing anyone else did to it: while that is null it is the link's alone, and goes with it
         * when what the link did is undone (undo-link.ts). Triggers write it, so that no way of
         * changing an item can be forgotten, on a server from before it either: a new name or colour,
         * a move, the Trash and back, another version, a share, a link. A key change leaves it.
         */
        createdLink: uuid('created_link'),
        othersSeq: bigint('others_seq', { mode: 'number' }),
        trashedAt: timestamp('trashed_at', { withTimezone: true }),
        // Trashed by an operator acting on a report: the owner cannot restore it.
        removedAt: timestamp('removed_at', { withTimezone: true }),
        heightBound: integer('height_bound').notNull().default(0),
        changeSeq: bigint('change_seq', { mode: 'number' }), // null until visible
        purgedAt: timestamp('purged_at', { withTimezone: true }),
        // A tombstone's ancestors when it was purged, root first: a share's feed shows a
        // deletion only to grantees of a share above it. Null on tombstones older than
        // this, which no grantee is shown.
        purgedAncestorIds: uuid('purged_ancestor_ids').array(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        // Exactly one root per workspace, and the parent FK carries the workspace so a
        // node can never be parented across workspaces.
        uniqueIndex('drive_nodes_one_root')
            .on(table.workspaceId)
            .where(sql`parent_id is null`),
        unique('drive_nodes_id_workspace').on(table.id, table.workspaceId),
        foreignKey({
            name: 'drive_nodes_parent_fk',
            columns: [table.parentId, table.workspaceId],
            foreignColumns: [table.id, table.workspaceId],
        }), // no cascade: tombstones are removed leaves first
        // Every row, and not only what is outside Trash: deleting a node looks for what is still in it.
        index('drive_nodes_in_parent_idx').on(table.parentId),
        // Deleting a version looks for the node it is the current one of.
        index('drive_nodes_current_version_idx')
            .on(table.currentVersionId)
            .where(sql`current_version_id is not null`),
        // Unique: a change feed pages on change_seq alone, so two rows sharing one would let a
        // page end between them and the next page, asking for what follows, skip the other.
        uniqueIndex('drive_nodes_change_idx')
            .on(table.workspaceId, table.changeSeq)
            .where(sql`change_seq is not null`),
        index('drive_nodes_trash_idx')
            .on(table.workspaceId, table.trashedAt)
            .where(sql`trashed_at is not null`),
        index('drive_nodes_purged_idx')
            .on(table.workspaceId, table.purgedAt)
            .where(sql`purged_at is not null`),
        // Deleting an account clears its name from what it signed without a full scan.
        index('drive_nodes_signer_idx')
            .on(table.metadataSignerId)
            .where(sql`metadata_signer is not null`),
        check('drive_nodes_kind_valid', sql`${table.kind} in ('folder', 'file')`),
        check(
            'drive_nodes_root_is_folder',
            sql`${table.parentId} is not null or ${table.kind} = 'folder'`,
        ),
        check(
            'drive_nodes_versions_valid',
            sql`${table.keyEpoch} >= 1 and ${table.parentKeyEpoch} >= 1 and ${table.metadataVersion} >= 1 and ${table.heightBound} >= 0 and (${table.prevParentKeyEpoch} is null or ${table.prevParentKeyEpoch} >= 1)`,
        ),
        check(
            'drive_nodes_envelopes_valid',
            sql`(${table.purgedAt} is not null and ${table.keyEnvelope} is null and ${table.metadataEnvelope} is null and ${table.prevKeyEnvelope} is null) or (${table.purgedAt} is null and octet_length(${table.keyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and octet_length(${table.metadataEnvelope}) between 42 and 4136)`,
        ),
        check(
            'drive_nodes_prev_envelope_valid',
            sql`(${table.prevKeyEnvelope} is null) = (${table.prevParentKeyEpoch} is null) and (${table.prevKeyEnvelope} is null) = (${table.prevKeyEpoch} is null) and (${table.prevKeyEnvelope} is null or (octet_length(${table.prevKeyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${table.prevKeyEpoch} >= 1))`,
        ),
        // A re-keyed record may carry no legacy signature: its signer is then the re-keyer alone.
        check(
            'drive_nodes_signature_valid',
            sql`(${table.metadataSignature} is null and (${table.metadataSignerId} is null or ${table.metadataRekeySignature} is not null)) or (${table.metadataSignature} is not null and ${writerSignature(table.metadataSignature)} and ${table.metadataEnvelope} is not null)`,
        ),
        check(
            'drive_nodes_dropped_valid',
            sql`${table.metadataDroppedSignerId} is null or ${table.metadataOriginDroppedBy} is not null`,
        ),
        check(
            'drive_nodes_origin_valid',
            sql`(${table.metadataOriginEnvelope} is null and ${table.metadataOriginKeyEnvelope} is null and ${table.metadataOriginSignerId} is null and ${table.metadataOriginSignature} is null and ${table.metadataRekeySignature} is null) or (${table.metadataOriginEnvelope} is not null and ${table.metadataOriginKeyEnvelope} is not null and ${table.metadataOriginSignature} is not null and ${table.metadataRekeySignature} is not null and ${table.metadataEnvelope} is not null and octet_length(${table.metadataOriginEnvelope}) between 42 and 4136 and octet_length(${table.metadataOriginKeyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${writerSignature(table.metadataOriginSignature)} and ${originSigner(table.metadataOriginSignerId, table.metadataOriginSignature)} and ${rekeySignature(table.metadataRekeySignature)})`,
        ),
        check(
            'drive_nodes_file_has_no_children_marker',
            sql`${table.kind} = 'folder' or ${table.heightBound} = 0`,
        ),
    ],
);

export const driveObjects = pgTable(
    'drive_objects',
    {
        id: uuid().primaryKey(), // client-generated
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        objectKey: text('object_key').notNull().unique(), // "ws/{workspaceId}/{objectId}"
        contentSuite: smallint('content_suite').notNull().default(1),
        chunkSize: integer('chunk_size').notNull(),
        chunkCount: integer('chunk_count').notNull(),
        contentNonce: bytea('content_nonce').notNull(),
        // Suite 4 only: the root over the sealed chunks (@hushos/crypto/content-root), which the writer signs.
        // Every version of these bytes is checked with it. The list it is over is in drive_object_hashes.
        contentRoot: bytea('content_root'),
        // Suite 1 only. Under suites 2 to 4 the version envelope holds it, so the server cannot
        // subtract it from the stored size and learn whether a thumbnail trailer is there.
        plaintextSize: bigint('plaintext_size', { mode: 'bigint' }),
        // Declared by the client at begin (the trailer and, under suite 3, the padding included)
        // and confirmed at the store; what the allowance is charged.
        ciphertextSize: bigint('ciphertext_size', { mode: 'bigint' }).notNull(),
        status: text().notNull().$type<'pending' | 'ready' | 'missing'>().default('pending'),
        storageClass: text('storage_class')
            .notNull()
            .$type<'standard' | 'cold'>()
            .default('standard'),
        replicatedAt: timestamp('replicated_at', { withTimezone: true }),
        // Set before the first byte goes to the replica and never cleared: a copy may be there, whatever
        // became of the worker that made it.
        copyBegun: boolean('copy_begun').notNull().default(false),
        // When the last try at the copy failed: those that never did go first. Null once there is one.
        copyFailedAt: timestamp('copy_failed_at', { withTimezone: true }),
        // Suite 4 only: when the primary copy was found not to be what its writer signed. No job copies it from then on,
        // or writes over it, and an operator is told.
        damagedAt: timestamp('damaged_at', { withTimezone: true }),
        // Suite 4 only: what a copy that compared every part found the replica's to be. Null: never compared.
        copyFits: boolean('copy_fits'),
        lastReadAt: timestamp('last_read_at', { withTimezone: true }),
        // When the audit last confirmed the object at the store; least recent goes first.
        auditedAt: timestamp('audited_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        readyAt: timestamp('ready_at', { withTimezone: true }),
    },
    (table) => [
        index('drive_objects_workspace_idx').on(table.workspaceId),
        index('drive_objects_audit_idx')
            .on(table.auditedAt)
            .where(sql`status in ('ready', 'missing')`),
        index('drive_objects_damaged_idx')
            .on(table.damagedAt)
            .where(sql`damaged_at is not null`),
        index('drive_objects_tier_idx')
            .on(table.storageClass, table.lastReadAt)
            .where(sql`status = 'ready'`),
        check(
            'drive_objects_status_valid',
            sql`${table.status} in ('pending', 'ready', 'missing')`,
        ),
        check('drive_objects_class_valid', sql`${table.storageClass} in ('standard', 'cold')`),
        check(
            'drive_objects_framing_valid',
            sql`${table.chunkSize} > 0 and ${table.chunkCount} >= 1 and octet_length(${table.contentNonce}) = 16 and ((${table.contentSuite} = 1 and ${table.plaintextSize} >= 0 and ${table.ciphertextSize} = ${table.plaintextSize} + 16 * ${table.chunkCount}) or (${table.contentSuite} in (2, 3, 4) and ${table.plaintextSize} is null and ${table.ciphertextSize} >= 16 * ${table.chunkCount}))`,
        ),
        // Only while it is being uploaded may the bytes of suite 4 have no root yet.
        check(
            'drive_objects_root_valid',
            sql`(${table.contentRoot} is null and (${table.contentSuite} <> 4 or ${table.status} = 'pending')) or (${table.contentRoot} is not null and ${table.contentSuite} = 4 and octet_length(${table.contentRoot}) = 32)`,
        ),
    ],
);

/*
 * The list a suite 4 object's root is over: SHA-256 of each sealed chunk, one after the other, for readers to check
 * each chunk with before they open it. Apart from the object's row, which every listing reads. No foreign key: the
 * row goes as soon as the file is deleted, while the stored bytes stay as long as a report holds them, and whoever
 * looks into the report needs the list. It goes when the stored bytes do (markPrimaryDeleted in drive.ts).
 */
export const driveObjectHashes = pgTable(
    'drive_object_hashes',
    {
        objectId: uuid('object_id').primaryKey(),
        hashes: bytea().notNull(),
    },
    (table) => [
        check(
            'drive_object_hashes_valid',
            sql`octet_length(${table.hashes}) > 0 and octet_length(${table.hashes}) % 32 = 0`,
        ),
    ],
);

export const fileVersions = pgTable(
    'file_versions',
    {
        id: uuid().primaryKey(), // client-generated
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        // Null only once purged: retiring the object clears the pointer.
        objectId: uuid('object_id').references(() => driveObjects.id, { onDelete: 'set null' }),
        // 72 bytes under suite 1 (the key), 84 under suites 2 and 3 (the key with the sizes); null once purged.
        contentKeyEnvelope: bytea('content_key_envelope'),
        // Who sealed the content-key envelope, and their signature over the version; null
        // before signatures and once purged. No foreign key, as on drive_nodes.
        signerId: uuid('signer'),
        signature: recordSignature('signature'),
        // A re-keyed version's origin, as on drive_nodes: the writer's envelope (the same
        // length as the current one, so the same suite), its signer (no foreign key) and
        // signature, its opening key under the node key, and the re-keyer's signature.
        originEnvelope: bytea('origin_envelope'),
        originKeyEnvelope: bytea('origin_key_envelope'),
        originSignerId: uuid('origin_signer'),
        originSignature: recordSignature('origin_signature'),
        rekeySignature: recordSignature('rekey_signature'),
        // As on drive_nodes: who signed a dropped origin, and who dropped it.
        droppedSignerId: uuid('dropped_signer'),
        originDroppedBy: uuid('origin_dropped_by'),
        // As metadata_unopened on drive_nodes.
        unopened: boolean().notNull().default(false),
        /*
         * Whose upload or copy this version is, set once and never by a key change, which may put
         * another account in every column above. Kept or emptied with the signer when that account is
         * deleted. It decides who may delete the version (deletes.ts). Null: not known, so only who holds
         * the drive may.
         */
        writtenBy: uuid('written_by'),
        /*
         * The "add files" link it was sent through (drive_add_links), set as the maker's device takes it
         * in and by nothing else: a copy, or a version somebody saves on top, is theirs. What a link
         * brought counts towards its limit while it is stored. No foreign key: the link goes with its
         * folder, and the file may have been moved out of there.
         */
        writerLink: uuid('writer_link'),
        /*
         * Which of the file's keys its record is sealed under (docs/version-history-design.md 4), and that
         * key's epoch, which a re-keyed record's statement names. Null: from an app that doesn't say, or
         * before there were past keys. The next key change names it.
         */
        keyId: bytea('key_id'),
        keyEpoch: integer('key_epoch'),
        // Named, or left without a name, by a member's batch that no manager's device has compared yet.
        keyIdWaits: boolean('key_id_waits').notNull().default(false),
        /*
         * The rule of docs/version-history-design.md 1 (earlier-versions.ts, clear-versions.ts). `retained`: this
         * version goes by it, whatever the server is set to by then. The database refuses to have such a version
         * deleted, once it was replaced, by anything that doesn't say why (a trigger, file_versions_retained).
         */
        retained: boolean().notNull().default(false),
        // Until when nothing deletes it but a person, or the 1,000 a file keeps: set as it is replaced, only ever later.
        guardUntil: timestamp('guard_until', { withTimezone: true }),
        // As it was replaced: written through a link, with nobody having made it theirs. And: a link's save replaced it.
        linkOwn: boolean('link_own').notNull().default(false),
        linkReplaced: boolean('link_replaced').notNull().default(false),
        // The last one replaced in its month, of those past 30 days: judged again with each later one of the month.
        monthKept: boolean('month_kept').notNull().default(false),
        // A person's save made it: the worker has still to ask what the file's earlier versions take.
        weigh: boolean().notNull().default(false),
        /*
         * Restored: the version it has the bytes of and when that one was made, and who restored it. An old restore,
         * which swaps two versions, names the version itself. Plain ids: `restored_from` may be deleted, and a
         * version whose restorer isn't known any more is treated as somebody else's.
         */
        restoredFrom: uuid('restored_from'),
        restoredFromAt: timestamp('restored_from_at', { withTimezone: true }),
        restoredBy: uuid('restored_by'),
        status: text().notNull().$type<'pending' | 'ready' | 'purged'>().default('pending'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        readyAt: timestamp('ready_at', { withTimezone: true }),
        supersededAt: timestamp('superseded_at', { withTimezone: true }),
        purgedAt: timestamp('purged_at', { withTimezone: true }),
    },
    (table) => [
        index('file_versions_object_idx').on(table.objectId),
        // A file's versions, and its earlier ones by when they were replaced.
        index('file_versions_node_idx').on(table.nodeId, table.supersededAt),
        index('file_versions_signer_idx')
            .on(table.signerId)
            .where(sql`signer is not null`),
        // Deleting an account clears its name from what it wrote without reading every version there is.
        index('file_versions_written_by_idx')
            .on(table.writtenBy)
            .where(sql`written_by is not null`),
        index('file_versions_restored_by_idx')
            .on(table.restoredBy)
            .where(sql`restored_by is not null`),
        index('file_versions_writer_link_idx')
            .on(table.writerLink)
            .where(sql`writer_link is not null`),
        index('file_versions_superseded_idx')
            .on(table.workspaceId, table.supersededAt)
            .where(sql`superseded_at is not null and purged_at is null`),
        // What the worker goes through (clear-versions.ts): by age, the monthly ones by drive, and what was saved over.
        index('file_versions_aging_idx')
            .on(table.supersededAt, table.id)
            .where(sql`superseded_at is not null and purged_at is null and not month_kept`),
        index('file_versions_monthly_idx')
            .on(table.workspaceId, table.supersededAt, table.id)
            .where(sql`month_kept and purged_at is null`),
        index('file_versions_weigh_idx')
            .on(table.nodeId)
            .where(sql`weigh and purged_at is null`),
        index('file_versions_emptied_idx')
            .on(table.purgedAt, table.id)
            .where(sql`purged_at is not null and retained`),
        check(
            'file_versions_key_id_valid',
            sql`(${table.keyId} is null) = (${table.keyEpoch} is null) and (${table.keyId} is null or (octet_length(${table.keyId}) = 16 and ${table.keyEpoch} >= 1))`,
        ),
        check('file_versions_status_valid', sql`${table.status} in ('pending', 'ready', 'purged')`),
        check(
            'file_versions_envelope_valid',
            sql`(${table.status} = 'purged' and ${table.contentKeyEnvelope} is null and ${table.purgedAt} is not null) or (${table.status} <> 'purged' and octet_length(${table.contentKeyEnvelope}) ${VERSION_ENVELOPES} and ${table.objectId} is not null)`,
        ),
        check(
            'file_versions_signature_valid',
            sql`(${table.signature} is null and (${table.signerId} is null or ${table.rekeySignature} is not null)) or (${table.signature} is not null and ${writerSignature(table.signature)} and ${table.contentKeyEnvelope} is not null)`,
        ),
        check(
            'file_versions_dropped_valid',
            sql`${table.droppedSignerId} is null or ${table.originDroppedBy} is not null`,
        ),
        check(
            'file_versions_origin_valid',
            sql`(${table.originEnvelope} is null and ${table.originKeyEnvelope} is null and ${table.originSignerId} is null and ${table.originSignature} is null and ${table.rekeySignature} is null) or (${table.originEnvelope} is not null and ${table.originKeyEnvelope} is not null and ${table.originSignature} is not null and ${table.rekeySignature} is not null and ${table.contentKeyEnvelope} is not null and octet_length(${table.originEnvelope}) ${VERSION_ENVELOPES} and octet_length(${table.originEnvelope}) = octet_length(${table.contentKeyEnvelope}) and octet_length(${table.originKeyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${writerSignature(table.originSignature)} and ${originSigner(table.originSignerId, table.originSignature)} and ${rekeySignature(table.rekeySignature)})`,
        ),
    ],
);

/*
 * A file's past keys, each sealed under its present one with the digests of the lists that close it: one for
 * every key an earlier version is still under (docs/version-history-design.md 4). `listed` has 32 bytes for each
 * signed version there was under the key when a key change ended it, those deleted since included, and one account
 * of those that may signed it, once. Never a folder's: its past key opens what was moved out of it.
 */
export const driveHistoryKeys = pgTable(
    'drive_history_keys',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        keyId: bytea('key_id').notNull(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        // Null for a key no device had so far: somebody named one that never was.
        keyEnvelope: bytea('key_envelope'),
        // The file's epoch it was sealed at. Behind the file's own where a device had no key that opens it.
        keyEpoch: integer('key_epoch').notNull(),
        // As a file's own, while a key change runs. The epoch alone where it had no envelope before.
        prevKeyEnvelope: bytea('prev_key_envelope'),
        prevKeyEpoch: integer('prev_key_epoch'),
        // And the list, where the change signed another in its place.
        prevListed: bytea('prev_listed'),
        prevSignerId: uuid('prev_signer'),
        prevSignerKeyVersion: integer('prev_signer_key_version'),
        prevSignature: recordSignature('prev_signature'),
        listed: bytea().notNull(),
        // Plain ids: a list outlives its signer's account.
        signerId: uuid('signer').notNull(),
        signerKeyVersion: integer('signer_key_version').notNull(),
        signature: recordSignature('signature').notNull(),
        // Closed by a member's batch that no manager's device has compared yet.
        waits: boolean().notNull().default(false),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.keyId] }),
        index('drive_history_keys_workspace_idx').on(table.workspaceId),
        check(
            'drive_history_keys_valid',
            sql`octet_length(${table.keyId}) = 16 and octet_length(${table.listed}) % 32 = 0 and ${listSignature(table.signature)} and ${table.signerKeyVersion} >= 1 and ${table.keyEpoch} >= 1 and (${table.keyEnvelope} is null or octet_length(${table.keyEnvelope}) = ${bytes(SIZES.historyEntry)}) and (${table.prevKeyEpoch} is null or ${table.prevKeyEpoch} >= 1) and (${table.prevKeyEnvelope} is null or (octet_length(${table.prevKeyEnvelope}) = ${bytes(SIZES.historyEntry)} and ${table.prevKeyEpoch} is not null))`,
        ),
        check(
            'drive_history_keys_prev_list_valid',
            sql`num_nulls(${table.prevListed}, ${table.prevSignerId}, ${table.prevSignerKeyVersion}, ${table.prevSignature}) in (0, 4) and (${table.prevSignature} is null or ${listSignature(table.prevSignature)})`,
        ),
    ],
);

/*
 * Every origin a rotation dropped (docs/integrity-design.md, "What the server
 * enforces"): the record, the dropped origin whole (envelope, signer,
 * signature, its wrap and the previous re-keyer's binding), who dropped it and
 * at which epoch. Ciphertext, signatures and uuids only. Append-only evidence: a rotating member
 * (or a departing one's poisoned wraps) can make an honest client drop an
 * origin the server cannot check, so the drop is kept even after the record
 * is written again. Ids are plain uuids, as an origin's signer is.
 */
export const driveOriginDrops = pgTable(
    'drive_origin_drops',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id').notNull(),
        // The metadata record at its version, or one version of a file.
        metadataVersion: integer('metadata_version'),
        versionId: uuid('version_id'),
        // The dropped origin whole, with the wrap that was to open it and the binding the
        // previous re-keyer signed over both: with the node key at that epoch, a reader can tell
        // a poisoned wrap (the previous re-keyer's fault) from a dropper who lied about it.
        // Null where a link signed it: its id is in the signature.
        originSignerId: uuid('origin_signer'),
        originEnvelope: bytea('origin_envelope').notNull(),
        originSignature: recordSignature('origin_signature').notNull(),
        originKeyEnvelope: bytea('origin_key_envelope').notNull(),
        previousRekeySignature: recordSignature('previous_rekey_signature').notNull(),
        // Null once that account is gone (the row's signer column is nulled with it).
        previousRekeyerId: uuid('previous_rekeyer'),
        // The rest of what the previous re-keyer's statement covers, which the drop overwrites
        // (the envelope they sealed and its epoch) or a purge takes (the version's object and
        // suite): with them the row alone rebuilds that statement. Null on drops recorded before
        // they were kept; whole on every drop since.
        previousEnvelope: bytea('previous_envelope'),
        previousKeyEpoch: integer('previous_key_epoch'),
        nodeKind: text('node_kind').$type<'folder' | 'file'>(),
        objectId: uuid('object_id'),
        contentSuite: smallint('content_suite'),
        // Of suite 4 the object's root as well, which the statement names.
        contentRoot: bytea('content_root'),
        droppedBy: uuid('dropped_by').notNull(),
        targetEpoch: integer('target_epoch').notNull(),
        droppedAt: timestamp('dropped_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('drive_origin_drops_node_idx').on(table.workspaceId, table.nodeId),
        check(
            'drive_origin_drops_valid',
            sql`(${table.metadataVersion} is null) <> (${table.versionId} is null) and octet_length(${table.originEnvelope}) between 42 and 4136 and ${writerSignature(table.originSignature)} and ${originSigner(table.originSignerId, table.originSignature)} and octet_length(${table.originKeyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${rekeySignature(table.previousRekeySignature)} and ${table.targetEpoch} >= 1`,
        ),
        check(
            'drive_origin_drops_previous_valid',
            sql`(${table.previousEnvelope} is null and ${table.previousKeyEpoch} is null and ${table.nodeKind} is null and ${table.objectId} is null and ${table.contentSuite} is null and ${table.contentRoot} is null) or (${table.previousEnvelope} is not null and ${table.previousKeyEpoch} is not null and ${table.previousKeyEpoch} >= 1 and ${table.previousKeyEpoch} < ${table.targetEpoch} and ((${table.metadataVersion} is not null and ${table.nodeKind} is not null and ${table.nodeKind} in ('folder', 'file') and ${table.objectId} is null and ${table.contentSuite} is null and ${table.contentRoot} is null and octet_length(${table.previousEnvelope}) between 42 and 4136) or (${table.versionId} is not null and ${table.nodeKind} is null and ${table.objectId} is not null and ${table.contentSuite} is not null and ((${table.contentRoot} is null and ((${table.contentSuite} = 1 and octet_length(${table.previousEnvelope}) = ${bytes(SIZES.versionEnvelope[1])}) or (${table.contentSuite} in (2, 3) and octet_length(${table.previousEnvelope}) = ${bytes(SIZES.versionEnvelope[3])}))) or (${table.contentRoot} is not null and octet_length(${table.contentRoot}) = 32 and ${table.contentSuite} = 4 and octet_length(${table.previousEnvelope}) = ${bytes(SIZES.versionEnvelopeV4)})) and octet_length(${table.previousEnvelope}) = octet_length(${table.originEnvelope}))))`,
        ),
    ],
);

/*
 * Why an upload with an audience was refused as it finished: more or fewer people can open the folder,
 * the folder is in the Trash, a manager paused its uploader, or the file or its keys changed.
 */
export type UploadRefusal = 'audience' | 'parent-trashed' | 'held' | 'changed';
/* How a store refuses a part whose bytes aren't those of its hash (docs/identity-v3-design.md 5); `off`: it doesn't. */
export const PART_CHECKS = ['sha256-checksum', 'sha256-payload', 'md5', 'off'] as const;
export type PartCheck = (typeof PART_CHECKS)[number];
export const driveUploads = pgTable(
    'drive_uploads',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        versionId: uuid('version_id')
            .notNull()
            .references(() => fileVersions.id, { onDelete: 'cascade' }),
        // The upload outlives its object row (aborted, then retired through the outbox).
        objectId: uuid('object_id').references(() => driveObjects.id, { onDelete: 'set null' }),
        objectKey: text('object_key').notNull(),
        // The node key epoch the content-key envelope was wrapped under, and the
        // node's current version when the upload began: complete re-checks both.
        keyEpoch: integer('key_epoch').notNull(),
        expectedVersionId: uuid('expected_version_id'),
        // A new version saved from an editor: the folder the file was in when the editor checked it.
        // Begin and complete both refuse it once the file has moved elsewhere (null: not asked).
        expectedParentId: uuid('expected_parent_id'),
        /*
         * A save from an editing session (docs/editing-design.md section 3): the session's random
         * id and the account that began the upload, both null for any other upload. A later save
         * in the same session by the same account may amend the version this one publishes.
         */
        editSessionId: uuid('edit_session_id'),
        editedBy: uuid('edited_by'),
        /*
         * The version this save amends: its own session's version, current at begin. Completion
         * purges it (bytes and object) in the transaction that makes this one current. No foreign
         * key: the amended version is purged, never deleted, but this row must not hold it up.
         */
        amendsVersionId: uuid('amends_version_id'),
        newNode: boolean('new_node').notNull().default(false),
        multipartId: text('multipart_id').notNull(),
        reservedBytes: bigint('reserved_bytes', { mode: 'bigint' }).notNull(),
        expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
        status: text()
            .notNull()
            .$type<'open' | 'completing' | 'conflicted' | 'completed' | 'aborted'>()
            .default('open'),
        completingAt: timestamp('completing_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        /*
         * A move from another workspace of the same pool (docs/families-shared-pool.md
         * 3.8): the file it replaces, as begin found it (its node's change sequence and
         * current version, and the bytes its versions free), and who moved it. Completion
         * removes that file in its own transaction, or fails `stale` if it changed. No
         * foreign keys: a source workspace deleted meanwhile makes the move stale, never a
         * plain upload. Null for every other upload.
         */
        moveWorkspaceId: uuid('move_workspace_id'),
        moveNodeId: uuid('move_node_id'),
        moveVersionId: uuid('move_version_id'),
        moveChangeSeq: bigint('move_change_seq', { mode: 'number' }),
        moveFreedBytes: bigint('move_freed_bytes', { mode: 'bigint' }),
        moveBy: uuid('move_by'),
        /*
         * The file's name record as it is once this upload lands, sealed and signed by whoever began
         * it and sent with its completion: what its bytes came to is known only then
         * (docs/photos-design.md section 11). `nameVersion` is the record's version it replaces, the
         * envelope's own is one more; `nameChangeSeq` the item's change number, as a rename's.
         * Published with the file or not at all, then cleared. All null for an upload without one.
         */
        nameVersion: integer('name_version'),
        nameKeyEpoch: integer('name_key_epoch'),
        nameEnvelope: bytea('name_envelope'),
        nameSignature: recordSignature('name_signature'),
        nameChangeSeq: bigint('name_change_seq', { mode: 'number' }),
        /*
         * Who the person who began it said may open the folder it lands in, as a digest
         * (audienceDigest in drive.ts; docs/photos-design.md 3.3), for an upload that finishes with
         * nobody watching. Publishing it asks again. When that is refused, the upload is kept as
         * `conflicted` with why and since when, for its uploader to finish. Null for every other
         * upload, and once it ended.
         */
        audience: bytea(),
        /*
         * Who began such an upload, also once it ended: a file deleted for good names nobody any more,
         * and the one who sent it is told that it had landed (hadLanded). No foreign key, as `edited_by`:
         * deleting the account clears both (forgetUploader).
         * Null for every other upload.
         */
        begunBy: uuid('begun_by'),
        refusedFor: text('refused_for').$type<UploadRefusal>(),
        refusedAt: timestamp('refused_at', { withTimezone: true }),
        /*
         * In content suite 4: how the store is made to check each part against its hash (PART_CHECKS), as the upload
         * was opened there. Every address of its parts is made that way, whatever is found to work since. Null for
         * every other upload.
         */
        partCheck: text('part_check').$type<PartCheck>(),
        /* And how many of its parts have their hash written down (driveUploadHashes), or no request could end without counting them. */
        hashedParts: integer('hashed_parts').notNull().default(0),
    },
    (table) => [
        index('drive_uploads_expiry_idx')
            .on(table.expiresAt)
            .where(sql`status in ('open', 'completing', 'conflicted')`),
        index('drive_uploads_node_idx').on(table.nodeId),
        // An amend's check finds the upload that published the session's version (amendable), and the
        // database what a version or an object it deletes was uploaded by, once for each.
        index('drive_uploads_version_idx').on(table.versionId),
        index('drive_uploads_object_idx')
            .on(table.objectId)
            .where(sql`object_id is not null`),
        // What a deleted account had sent (forgetUploader), without reading every upload there is.
        index('drive_uploads_begun_by_idx')
            .on(table.begunBy)
            .where(sql`begun_by is not null`),
        // Next to none: only an upload that is finishing has one (clearSettledNames).
        index('drive_uploads_named_idx')
            .on(table.id)
            .where(sql`name_version is not null`),
        // What one account has waiting (dropOldestKept).
        index('drive_uploads_refused_idx')
            .on(table.refusedAt)
            .where(sql`refused_at is not null`),
        // One live move per file: the bytes it frees are counted once, never by two moves at once.
        uniqueIndex('drive_uploads_one_move_idx')
            .on(table.moveNodeId)
            .where(
                sql`status in ('open', 'completing', 'conflicted') and move_node_id is not null`,
            ),
        check(
            'drive_uploads_move_whole',
            sql`(${table.moveNodeId} is null) = (${table.moveWorkspaceId} is null) and (${table.moveNodeId} is null) = (${table.moveVersionId} is null) and (${table.moveNodeId} is null) = (${table.moveChangeSeq} is null) and (${table.moveNodeId} is null) = (${table.moveFreedBytes} is null) and (${table.moveNodeId} is null) = (${table.moveBy} is null) and (${table.moveFreedBytes} is null or ${table.moveFreedBytes} >= 0)`,
        ),
        // Says nothing of the status: a server from before these columns settles an upload and leaves them (clearSettledNames).
        check(
            'drive_uploads_name_whole',
            sql`(${table.nameVersion} is null and ${table.nameKeyEpoch} is null and ${table.nameEnvelope} is null and ${table.nameSignature} is null and ${table.nameChangeSeq} is null) or (${table.nameVersion} is not null and ${table.nameKeyEpoch} is not null and ${table.nameEnvelope} is not null and ${table.nameSignature} is not null and ${table.nameVersion} >= 1 and ${table.nameKeyEpoch} >= 1 and octet_length(${table.nameEnvelope}) between 42 and 4136 and ${writerSignature(table.nameSignature)})`,
        ),
        // Nothing of the status here either: a server from before these columns leaves them behind too.
        check(
            'drive_uploads_audience_whole',
            sql`(${table.audience} is null or octet_length(${table.audience}) = 32) and (${table.refusedFor} is null) = (${table.refusedAt} is null) and (${table.refusedFor} is null or (${table.audience} is not null and ${table.refusedFor} in ('audience', 'parent-trashed', 'held', 'changed')))`,
        ),
        check(
            'drive_uploads_edit_session_whole',
            sql`(${table.editSessionId} is null) = (${table.editedBy} is null) and (${table.amendsVersionId} is null or (${table.editSessionId} is not null and ${table.expectedVersionId} is not null and ${table.amendsVersionId} = ${table.expectedVersionId}))`,
        ),
        check(
            'drive_uploads_part_check_valid',
            sql`${table.partCheck} is null or ${table.partCheck} in (${sql.raw(PART_CHECKS.map((form) => `'${form}'`).join(', '))})`,
        ),
        check(
            'drive_uploads_status_valid',
            sql`${table.status} in ('open', 'completing', 'conflicted', 'completed', 'aborted')`,
        ),
        check(
            'drive_uploads_values_valid',
            sql`${table.keyEpoch} >= 1 and ${table.reservedBytes} >= 0 and (${table.status} <> 'completing' or ${table.completingAt} is not null) and (${table.status} in ('aborted', 'completed') or ${table.objectId} is not null)`,
        ),
    ],
);

/*
 * The hash of each part of an upload in content suite 4, written down before the part's address is given, once: another
 * for the same part is refused, so no two contents are taken under one key and nonce. They are the upload's until it is
 * published, which makes them the stored file's list (drive_object_hashes), or let go of.
 */
export const driveUploadHashes = pgTable(
    'drive_upload_hashes',
    {
        uploadId: uuid('upload_id')
            .notNull()
            .references(() => driveUploads.id, { onDelete: 'cascade' }),
        part: integer().notNull(), // from 1, as the store numbers them
        hash: bytea().notNull(),
        /* Of the same bytes, where that is what the store checks the part by. */
        md5: bytea(),
    },
    (table) => [
        primaryKey({ columns: [table.uploadId, table.part] }),
        check(
            'drive_upload_hashes_valid',
            sql`${table.part} >= 1 and octet_length(${table.hash}) = 32 and (${table.md5} is null or octet_length(${table.md5}) = 16)`,
        ),
    ],
);

/*
 * The outbox every object deletion goes through. Not keyed to the workspace or
 * the object by FK: the row outlives both, which is the point.
 */
export const driveObjectDeletions = pgTable(
    'drive_object_deletions',
    {
        objectId: uuid('object_id').primaryKey(),
        workspaceId: uuid('workspace_id').notNull(),
        objectKey: text('object_key').notNull(),
        published: boolean().notNull(),
        replicated: boolean().notNull().default(false),
        // Whether a copy may be at the replica: false for an upload that never became a file, true once a
        // copy was begun, null where it isn't known, as on a row that an older version wrote.
        copyBegun: boolean('copy_begun'),
        // Null on a row from before the column.
        ciphertextSize: bigint('ciphertext_size', { mode: 'bigint' }),
        // Null on a row from before the column, which is of no suite after 3. In suite 4 nothing is copied without its list.
        contentSuite: smallint('content_suite'),
        // How long the replica keeps it, where that is less than REPLICA_UNDO_DAYS: an earlier version that a limit took.
        replicaDays: smallint('replica_days'),
        primaryDeletedAt: timestamp('primary_deleted_at', { withTimezone: true }),
        deleteReplicaAfter: timestamp('delete_replica_after', { withTimezone: true }),
        doneAt: timestamp('done_at', { withTimezone: true }),
        // When a store last refused the deletion, or the copy it waits for: those that never failed go
        // first. Null again once a step went through.
        failedAt: timestamp('failed_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('drive_object_deletions_pending_idx')
            .on(table.createdAt)
            .where(sql`done_at is null`),
        // What each step of the outbox can do now, past any number of rows that wait.
        index('drive_object_deletions_primary_idx')
            .on(table.failedAt.asc().nullsFirst(), table.createdAt)
            .where(sql`done_at is null and primary_deleted_at is null`),
        index('drive_object_deletions_replica_idx')
            .on(table.failedAt.asc().nullsFirst(), table.deleteReplicaAfter)
            .where(sql`done_at is null and primary_deleted_at is not null`),
        // Empty but after a version that closed them, or a replica that was away (reopenDeletions).
        index('drive_object_deletions_unasked_idx')
            .on(table.objectId)
            .where(
                sql`done_at is not null and delete_replica_after is null and (replicated or copy_begun is distinct from false)`,
            ),
    ],
);

/*
 * Where a rolling sweep left off, one row per sweep. The orphan sweep walks the
 * bucket a bounded page at a time and continues from here on its next run.
 */
export const driveSweeps = pgTable('drive_sweeps', {
    name: text().primaryKey(),
    cursor: text(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/* A share's envelope of any suite: 1 to 4, and 5 by the versions of the two people's keys. */
const SHARE_ENVELOPES = oneOf(
    SIZES.share[1],
    SIZES.share[2],
    SIZES.share[3],
    SIZES.share[4],
    ...Object.values(SIZES.shareV5),
);

/*
 * A share: one node's key sealed to one grantee, with a role. The envelope's
 * length names its suite: 72 bytes sealed between the two identities' X25519
 * keys (1), 1160 with an ML-KEM-768 ciphertext beside it (2), 1256 with an
 * ephemeral X25519 key and the granter's Ed25519 signature (3), and 4565 with
 * the granter's hybrid signature (4, the only one written or served now; see
 * docs/identity-pq-design.md). The server holds only public halves. The previous envelope exists
 * for rotations, which re-seal the remaining shares under both keys.
 *
 * Ending is a timestamp the walk consults live, and it empties the row: the database clears a share or
 * link in the write that sets `revoked_at` (the triggers drive_shares_end and drive_links_end),
 * whichever path that is, and refuses an ended row that holds more. What is left is its ids, who, and
 * when it was made and ended: a try to end it whose answer was lost is told it has ended (revokeShare, revokeLink), and a
 * recipient following the share that it is over (listShareChanges), and a report whether a folder was
 * shared since a file came through a link (reports.ts). A link past its end date hasn't
 * ended: its maker can still move the date. A new column on either table goes in its trigger too.
 */
export const driveShares = pgTable(
    'drive_shares',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        // Null once their account is gone: the share is the family's (what they shared from My
        // files goes with that workspace). `former_sealer_id` then says whose keys open it.
        granterUserId: uuid('granter_user_id').references(() => users.id, { onDelete: 'set null' }),
        granteeUserId: uuid('grantee_user_id')
            .notNull()
            .references(() => users.id, { onDelete: 'cascade' }),
        role: text().notNull().$type<'viewer' | 'editor'>(),
        keyEpoch: integer('key_epoch').notNull(),
        shareEnvelope: bytea('share_envelope').notNull(),
        prevShareEnvelope: bytea('prev_share_envelope'),
        prevKeyEpoch: integer('prev_key_epoch'),
        /*
         * In a family folder (docs/family-sharing-design.md 2): the record the person who
         * shared it signed, its hybrid signature, and the ML-DSA key it verifies under, kept
         * beside the grant so every key change can check it; and who that person is. A key
         * change re-seals the envelope under the walker's keys, so `granter_user_id` says who
         * sealed it and `shared_by` who made the share, for as long as the share lives.
         */
        sharedBy: uuid('shared_by').references(() => users.id, { onDelete: 'set null' }),
        record: bytea(),
        recordSignature: bytea('record_signature'),
        recordMlDsaKey: bytea('record_ml_dsa_key'),
        /*
         * Who sealed it last, while they have no account (drive_former_sealers), until a key change
         * seals it anew. Read only where `granter_user_id` is null: a server from before this column
         * seals without clearing it, which the cleanup job then does.
         */
        formerSealerId: uuid('former_sealer_id'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
        revokedAt: timestamp('revoked_at', { withTimezone: true }),
    },
    (table) => [
        uniqueIndex('drive_shares_live_grant')
            .on(table.nodeId, table.granteeUserId)
            .where(sql`revoked_at is null`),
        index('drive_shares_grantee_idx')
            .on(table.granteeUserId)
            .where(sql`revoked_at is null`),
        index('drive_shares_node_idx').on(table.workspaceId, table.nodeId),
        index('drive_shares_former_sealer_idx')
            .on(table.formerSealerId)
            .where(sql`former_sealer_id is not null`),
        check('drive_shares_role_valid', sql`${table.role} in ('viewer', 'editor')`),
        check('drive_shares_not_self', sql`${table.granterUserId} <> ${table.granteeUserId}`),
        check(
            'drive_shares_record_valid',
            sql`(${table.record} is null) = (${table.recordSignature} is null) and (${table.record} is null) = (${table.recordMlDsaKey} is null) and (${table.record} is null or (octet_length(${table.record}) <= 1024 and ${personSignature(table.recordMlDsaKey, table.recordSignature)}))`,
        ),
        check(
            'drive_shares_envelopes_valid',
            sql`${table.revokedAt} is not null or (${table.keyEpoch} >= 1 and octet_length(${table.shareEnvelope}) ${SHARE_ENVELOPES} and (${table.prevShareEnvelope} is null) = (${table.prevKeyEpoch} is null) and (${table.prevShareEnvelope} is null or octet_length(${table.prevShareEnvelope}) ${SHARE_ENVELOPES}))`,
        ),
        check(
            'drive_shares_ended_empty',
            sql`${table.revokedAt} is null or (${table.shareEnvelope} = ''::bytea and ${table.prevShareEnvelope} is null and ${table.prevKeyEpoch} is null and ${table.record} is null and ${table.formerSealerId} is null)`,
        ),
    ],
);

/*
 * The public keys of somebody who deleted their account having sealed a family's share last: who it is
 * shared with opens it with these (listSharesForGrantee), and `links`, as they are served, lead there
 * from the keys an app may know them by. No name, no address, nothing private. A row goes once no live
 * share needs it: ended, or sealed anew by the key change a departure owes (cleanupExpired).
 *
 * `signed`: records may name them that take these keys to check (docs/identity-v3-design.md 4). In version 2,
 * for a member list has the digest of their ML-DSA-87 key and not the key; and in a family's folder in
 * version 1, where they had replaced the key it is signed with. The present pair is in the columns, those
 * before it in `links`. The weekly job clears it once no record does (cleanupHalves), and nothing else can: two
 * triggers in the migration 20261228230500_former_writers set it wherever there are links, and keep it.
 */
export const driveFormerSealers = pgTable(
    'drive_former_sealers',
    {
        userId: uuid('user_id').primaryKey(),
        version: smallint().notNull(),
        keyVersion: integer('key_version').notNull(),
        encryptionPublicKey: bytea('encryption_public_key').notNull(),
        signingPublicKey: bytea('signing_public_key').notNull(),
        mlDsaPublicKey: bytea('ml_dsa_public_key').notNull(),
        kemPublicKey: bytea('kem_public_key').notNull(),
        keysSignature: bytea('keys_signature').notNull(),
        links: jsonb().notNull().$type<ServedLink[]>(),
        signed: boolean().notNull().default(false),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        check(
            'drive_former_sealers_keys_valid',
            sql`${table.version} in (2, 3) and ${table.keyVersion} > 0 and octet_length(${table.encryptionPublicKey}) = 32 and octet_length(${table.signingPublicKey}) = 32`,
        ),
    ],
);

/*
 * A link: a share without a grantee. The path token's hash finds the row; the
 * fragment secret never reaches the server; the envelope was sealed under the
 * secret and an optional password stretched with the stored salt. With optional
 * expiry, revocable, and counted so an owner can see it was used.
 *
 * `role`: a view link, or one that lets people edit (docs/editable-links-design.md 4 to 6 and 18;
 * edit-links.ts). The columns after the record are an edit link's, and empty on a view link:
 *
 * - `generation` counts the pairs of keys it has written with, whose public halves are in
 *   drive_link_generations. 0 for a link that never let anybody edit; one turned back into a view
 *   link keeps its number, so that no generation comes twice.
 * - `writer_record` opens the link again, so that its address can be shown and it can be sealed for
 *   new keys: its maker's in My files, the family's in a family folder, where
 *   `writer_record_key_version` says under which of the folder's keys. Its secret is never in
 *   `secret_envelope`, which everybody the item is shared with could open.
 * - `space_limit`, in bytes, for what comes through it; null for no limit of its own.
 *
 * `choice`, on either kind of a family's link: somebody who knew its address left the family, or was
 * removed from it, and no manager has said yet what becomes of it. `choice_since` is when that last
 * came about, and what an answer has to name.
 */
export type LinkRole = 'viewer' | 'editor';
/*
 * How whoever knew a family link's address went; or 'old', of a view link from before that was noted, when
 * nobody can say who had it (the migration link_choices).
 */
export type LinkChoice = 'left' | 'removed' | 'old';
/* The same of a link that lets people add files, as `choice` of drive_add_links has it. */
export type AddLinkChoice = 'left' | 'removed' | 'lost';
export const driveLinks = pgTable(
    'drive_links',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        // Null once their account is gone, as a share's: nothing about a link needs them.
        granterUserId: uuid('granter_user_id').references(() => users.id, { onDelete: 'set null' }),
        role: text().notNull().default('viewer').$type<LinkRole>(),
        // Null once it has ended (above), and never on one that is live.
        tokenHash: bytea('token_hash').unique(),
        keyEpoch: integer('key_epoch').notNull(),
        linkEnvelope: bytea('link_envelope').notNull(),
        linkSalt: bytea('link_salt').notNull(),
        // The secret and token sealed under the node key: the owner's way to show the link again or change it.
        secretEnvelope: bytea('secret_envelope'),
        /*
         * What its maker wrote about it for themselves, sealed under their settings key
         * (@hushos/crypto/link-note); null for none. Served to nobody else, a family's managers
         * included. It names no key epoch, so a key change leaves it as it is.
         */
        noteEnvelope: bytea('note_envelope'),
        hasPassword: boolean('has_password').notNull().default(false),
        // How the link key is derived (see @hushos/crypto/links): 1 before the labelled derivation.
        kdfVersion: smallint('kdf_version').notNull().default(2),
        expiresAt: timestamp('expires_at', { withTimezone: true }),
        useCount: integer('use_count').notNull().default(0),
        lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        revokedAt: timestamp('revoked_at', { withTimezone: true }),
        /* In a family folder: the link's record, as a share's (drive_shares). */
        sharedBy: uuid('shared_by').references(() => users.id, { onDelete: 'set null' }),
        record: bytea(),
        recordSignature: bytea('record_signature'),
        recordMlDsaKey: bytea('record_ml_dsa_key'),
        generation: integer().notNull().default(0),
        writerRecord: bytea('writer_record'),
        writerRecordKeyVersion: integer('writer_record_key_version'),
        spaceLimit: bigint('space_limit', { mode: 'bigint' }),
        choice: text().$type<LinkChoice>(),
        choiceSince: timestamp('choice_since', { withTimezone: true }),
    },
    (table) => [
        index('drive_links_node_idx').on(table.workspaceId, table.nodeId),
        // What the worker looks through for those past their end date (edit-links.ts).
        index('drive_links_edit_ends_idx')
            .on(table.expiresAt)
            .where(sql`role = 'editor' and revoked_at is null`),
        // Next to none: a server from before the granter could be null leaves them (cleanupExpired).
        index('drive_links_orphaned_note_idx')
            .on(table.id)
            .where(sql`granter_user_id is null and note_envelope is not null`),
        check('drive_links_role_valid', sql`${table.role} in ('viewer', 'editor')`),
        check(
            'drive_links_note_valid',
            sql`${table.noteEnvelope} is null or octet_length(${table.noteEnvelope}) = ${bytes(SIZES.linkNote)}`,
        ),
        check(
            'drive_links_record_valid',
            sql`(${table.record} is null) = (${table.recordSignature} is null) and (${table.record} is null) = (${table.recordMlDsaKey} is null) and (${table.record} is null or (octet_length(${table.record}) <= 1024 and ${personSignature(table.recordMlDsaKey, table.recordSignature)}))`,
        ),
        check(
            'drive_links_valid',
            sql`${table.revokedAt} is not null or (${table.keyEpoch} >= 1 and ${table.tokenHash} is not null and octet_length(${table.tokenHash}) = 32 and octet_length(${table.linkEnvelope}) = ${bytes(SIZES.keyEnvelope)} and octet_length(${table.linkSalt}) = 16 and (${table.secretEnvelope} is null or octet_length(${table.secretEnvelope}) in (104, 136)) and ${table.useCount} >= 0)`,
        ),
        check(
            'drive_links_ended_empty',
            sql`${table.revokedAt} is null or (${table.tokenHash} is null and ${table.linkEnvelope} = ''::bytea and ${table.linkSalt} = ''::bytea and ${table.secretEnvelope} is null and not ${table.hasPassword} and ${table.expiresAt} is null and ${table.useCount} = 0 and ${table.lastUsedAt} is null and ${table.noteEnvelope} is null and ${table.record} is null)`,
        ),
        check(
            'drive_links_kind_valid',
            sql`${table.generation} >= 0 and (${table.revokedAt} is null or (${table.generation} = 0 and ${table.choice} is null)) and case when ${table.role} = 'viewer' then num_nonnulls(${table.writerRecord}, ${table.writerRecordKeyVersion}, ${table.spaceLimit}) = 0 else ${table.generation} > 0 and ${table.secretEnvelope} is null and ${table.expiresAt} is not null and ${table.writerRecord} is not null and octet_length(${table.writerRecord}) = ${bytes(SIZES.linkWriter.record)} and (${table.writerRecordKeyVersion} is null) = (${table.record} is null) and (${table.spaceLimit} is null or ${table.spaceLimit} > 0) end`,
        ),
        check(
            'drive_links_choice_valid',
            sql`(${table.choice} is null) = (${table.choiceSince} is null) and (${table.choice} is null or ${table.choice} in ('left', 'removed') or (${table.choice} = 'old' and ${table.role} = 'viewer'))`,
        ),
    ],
);

/*
 * The keys an edit link writes with, a pair for each generation (docs/editable-links-design.md 4 and
 * 18), and who says that they are the link's: its maker's word in My files, the link's signed record in
 * a family folder. A reader needs both to say of a name or a version that it came "by link", so a row
 * outlives its generation, its link and the item the link was on, and `node_id` still names that item:
 * no foreign key takes a row with either. It goes with its workspace. What else may let go of one, once
 * nothing names it any more, comes with what a link writes.
 *
 * `last_key_epoch` is the last key of the linked item that the generation went with, set as it ends, by
 * whatever ends it (drive_links_end, or edit-links.ts for one that another takes over from).
 */
export const driveLinkGenerations = pgTable(
    'drive_link_generations',
    {
        linkId: uuid('link_id').notNull(),
        generation: integer().notNull(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id').notNull(),
        signingPublicKey: bytea('signing_public_key').notNull(),
        mlDsaPublicKey: bytea('ml_dsa_public_key').notNull(),
        /* In My files: the maker's word, for the linked item's key at one epoch, by their keys of one version. */
        word: bytea(),
        wordKeyEpoch: integer('word_key_epoch'),
        wordKeyVersion: integer('word_key_version'),
        // Whoever says so, in either: the drive's owner, or the member who signed the record.
        granterUserId: uuid('granter_user_id').references(() => users.id, { onDelete: 'set null' }),
        /* In a family folder: the link's record as drive_links has it while the generation is present. */
        record: bytea(),
        recordSignature: bytea('record_signature'),
        recordMlDsaKey: bytea('record_ml_dsa_key'),
        lastKeyEpoch: integer('last_key_epoch'),
        endedAt: timestamp('ended_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.linkId, table.generation] }),
        index('drive_link_generations_workspace_idx').on(table.workspaceId),
        check(
            'drive_link_generations_keys_valid',
            sql`${table.generation} > 0 and octet_length(${table.signingPublicKey}) = ${bytes(SIZES.ed25519.publicKey)} and octet_length(${table.mlDsaPublicKey}) = ${bytes(SIZES.mlDsa[87].publicKey)}`,
        ),
        check(
            'drive_link_generations_vouched',
            sql`case when ${table.word} is not null then octet_length(${table.word}) = ${bytes(SIZES.linkWriter.word)} and ${table.wordKeyEpoch} is not null and ${table.wordKeyVersion} is not null and num_nonnulls(${table.record}, ${table.recordSignature}, ${table.recordMlDsaKey}) = 0 else num_nonnulls(${table.wordKeyEpoch}, ${table.wordKeyVersion}) = 0 and num_nulls(${table.record}, ${table.recordSignature}, ${table.recordMlDsaKey}) = 0 and octet_length(${table.record}) <= 1024 and ${personSignature(table.recordMlDsaKey, table.recordSignature)} end`,
        ),
        check(
            'drive_link_generations_ended',
            sql`(${table.endedAt} is null) = (${table.lastKeyEpoch} is null)`,
        ),
    ],
);

/*
 * A link that lets whoever has it add files to one folder and see nothing of it
 * (docs/editable-links-design.md 3 and 17). It holds no key of the folder, so it has a table of
 * its own: a key change, a released app and a share's record know nothing of it and end none.
 *
 * Everything sealed is the maker's device's work. `maker_record` goes to the maker alone. The
 * server keeps a hash of the token and one of the pass, never either. `generation` counts the
 * passwords the link has had: a visit opened under an earlier one is over.
 *
 * One that ends keeps its ids, its maker and when it ended. The table's trigger clears the rest in
 * the statement that sets `revoked_at`, so no path that ends one can forget to; and the checks take
 * neither a live row that lacks something nor an ended one that kept it. `created_at` then says when
 * it ended too.
 *
 * `notices_due` names what is still to be said about it (NOTIFICATION_KINDS), `notices_told` what is
 * said once, and `files_told_at` when new files last were (link-notices.ts).
 *
 * But for what was sent and is still to be taken in: only `maker_record` opens it, bound to its
 * `generation`. While `waiting` counts any, an ended row keeps those two, and what is still to be
 * said: that the files came is news to whoever is to take them in. The trigger of
 * `drive_sent_files` keeps the count, and as the last one goes the row is cleared of them too. A record
 * from before addresses had a pin is 32 bytes shorter: those links have ended, all of them.
 *
 * In a family's folder the folder's document opens the files (section 19), and the link goes on without
 * its maker. Once their account is gone the row names nobody and holds no record: the table's trigger
 * clears that too. `record_generation` is the generation the record was sealed for, where a manager gave
 * the link another password since; null while it is the link's own.
 *
 * `choice` is what the family's managers have still to decide about it, since `choice_since`: its maker
 * 'left' by themself, and it goes on meanwhile; they were 'removed', and it takes nothing; or the folder's
 * document 'lost' it and its maker is gone, so what it would take could be opened by nobody.
 *
 * `departed_user_id` is whose going that is, for as long as group_departures has them and no longer: a
 * removal that lands after they went finds their links by it, also once `maker_user_id` is empty. No foreign
 * key, as there. `title_by` is whoever sealed the title there is, the one to ask about it, or null once their
 * account is gone or nobody can say: somebody else sealed it anew and says it is the same.
 */
export const driveAddLinks = pgTable(
    'drive_add_links',
    {
        id: uuid().primaryKey(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        makerUserId: uuid('maker_user_id').references(() => users.id, { onDelete: 'set null' }),
        titleBy: uuid('title_by').references(() => users.id, { onDelete: 'set null' }),
        generation: integer().notNull().default(1),
        tokenHash: bytea('token_hash').unique(),
        passHash: bytea('pass_hash'),
        salt: bytea(),
        box: bytea(),
        title: bytea(),
        makerRecord: bytea('maker_record'),
        recordGeneration: integer('record_generation'),
        hasPassword: boolean('has_password').notNull().default(false),
        // The most that what it brought may take up, in bytes; null for no limit of its own.
        spaceLimit: bigint('space_limit', { mode: 'bigint' }),
        expiresAt: timestamp('expires_at', { withTimezone: true }),
        useCount: integer('use_count').notNull().default(0),
        lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
        // Files received and not yet taken in. Written by the trigger of drive_sent_files alone.
        waiting: integer().notNull().default(0),
        noticesDue: text('notices_due').$type<LinkNotice>().array().notNull().default([]),
        noticesTold: text('notices_told').$type<LinkNotice>().array().notNull().default([]),
        filesToldAt: timestamp('files_told_at', { withTimezone: true }),
        choice: text().$type<AddLinkChoice>(),
        choiceSince: timestamp('choice_since', { withTimezone: true }),
        departedUserId: uuid('departed_user_id'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        revokedAt: timestamp('revoked_at', { withTimezone: true }),
    },
    (table) => [
        // By item first: deleting a node looks for its links by the node alone.
        index('drive_add_links_node_idx').on(table.nodeId),
        index('drive_add_links_workspace_idx').on(table.workspaceId),
        // What waits for somebody, wherever it is.
        index('drive_add_links_maker_waiting_idx')
            .on(table.makerUserId)
            .where(sql`waiting > 0`),
        index('drive_add_links_notices_idx')
            .on(table.id)
            .where(sql`notices_due <> '{}'`),
        index('drive_add_links_expiry_idx')
            .on(table.expiresAt)
            .where(sql`revoked_at is null`),
        check(
            'drive_add_links_live',
            sql`${table.revokedAt} is not null or (num_nulls(${table.tokenHash}, ${table.passHash}, ${table.salt}, ${table.box}, ${table.title}, ${table.expiresAt}) = 0 and (${table.makerRecord} is null) = (${table.makerUserId} is null) and octet_length(${table.tokenHash}) = 32 and octet_length(${table.passHash}) = 32 and octet_length(${table.salt}) = 16 and octet_length(${table.box}) = ${bytes(SIZES.addFiles.box)} and octet_length(${table.title}) = ${bytes(SIZES.addFiles.title)} and octet_length(${table.makerRecord}) = ${bytes(SIZES.addFiles.makerRecord)} and ${table.generation} >= 1 and ${table.useCount} >= 0 and (${table.spaceLimit} is null or ${table.spaceLimit} > 0))`,
        ),
        check(
            'drive_add_links_ended_empty',
            sql`${table.revokedAt} is null or (num_nonnulls(${table.tokenHash}, ${table.passHash}, ${table.salt}, ${table.box}, ${table.title}, ${table.expiresAt}, ${table.spaceLimit}, ${table.lastUsedAt}, ${table.filesToldAt}, ${table.titleBy}, ${table.departedUserId}) = 0 and cardinality(${table.noticesTold}) = 0 and not ${table.hasPassword} and ${table.useCount} = 0 and ((${table.waiting} = 0 and ${table.makerRecord} is null and ${table.generation} = 1 and cardinality(${table.noticesDue}) = 0) or (${table.waiting} > 0 and (${table.makerRecord} is null) = (${table.makerUserId} is null) and octet_length(${table.makerRecord}) in (${bytes(SIZES.addFiles.makerRecordBefore)}, ${bytes(SIZES.addFiles.makerRecord)}))))`,
        ),
        check('drive_add_links_waiting', sql`${table.waiting} >= 0`),
        check(
            'drive_add_links_record_generation',
            sql`${table.recordGeneration} is null or (${table.makerRecord} is not null and ${table.recordGeneration} between 1 and ${table.generation})`,
        ),
        check(
            'drive_add_links_choice',
            sql`(${table.choice} is null) = (${table.choiceSince} is null) and (${table.choice} is null or (${table.revokedAt} is null and ${table.choice} in ('left', 'removed', 'lost')))`,
        ),
    ],
);

/*
 * Files sent through an "add files" link, until a device of whoever holds the drive takes them in: its
 * owner's, or any member's of the family (docs/editable-links-design.md 3, 17 and 19). They are no items
 * of the drive: no folder lists them and no feed names them. The bytes are an object like any other,
 * counted as reserved while it is uploaded and as used once it is here.
 *
 * `key_envelope` and `body` are what the sender's device sealed to the link's keys, which the server
 * never saw. They come with the end of the upload, in the step that makes it `completing`: what they hold
 * may only be known once every byte was sent. The id is the sender's too: both are bound to it. It is one's own within its link, so
 * nobody learns from a refusal that an id is in use anywhere else. `visit_id` is the ticket's: only
 * that visit may go on with an upload or call it off, and once it is whole nobody who sends can. It
 * names no one, and no address is kept. The body's lengths are those of a drop (@hushos/crypto,
 * add-files.ts): 296 bytes, then steps of 256 up to 4,392.
 *
 * `open`, then `completing` while the store puts it together, then `waiting`, with no time limit. One
 * that is refused, called off, taken in or deleted leaves no row. `shut_at`: its link was shut meanwhile
 * (shutSentFiles). It never lands, also if the link opens again, and stays until its parts are off the store.
 *
 * But for one taken into a family's folder by a device that will read the file back first: `taken`, with
 * which file it became, its version, its change number then, and when. Until somebody closes it, it can
 * be sealed anew if it opens for nobody. The bytes are the version's by then, counted there alone. This row
 * goes when that version is purged, whether or not a copy of the file keeps the object.
 */
export const driveSentFiles = pgTable(
    'drive_sent_files',
    {
        id: uuid().notNull(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        linkId: uuid('link_id')
            .notNull()
            .references(() => driveAddLinks.id, { onDelete: 'cascade' }),
        // The password it was sent under: another by the time it is whole, and it is refused.
        generation: integer().notNull(),
        visitId: uuid('visit_id').notNull(),
        objectId: uuid('object_id')
            .notNull()
            .unique()
            .references(() => driveObjects.id, { onDelete: 'cascade' }),
        multipartId: text('multipart_id'),
        // None while it is `open`.
        keyEnvelope: bytea('key_envelope'),
        body: bytea(),
        status: text()
            .notNull()
            .$type<'open' | 'completing' | 'waiting' | 'taken'>()
            .default('open'),
        // While it is uploaded; none once it waits.
        expiresAt: timestamp('expires_at', { withTimezone: true }),
        completingAt: timestamp('completing_at', { withTimezone: true }),
        shutAt: timestamp('shut_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        receivedAt: timestamp('received_at', { withTimezone: true }),
        nodeId: uuid('node_id'),
        versionId: uuid('version_id'),
        takenSeq: bigint('taken_seq', { mode: 'number' }),
        takenAt: timestamp('taken_at', { withTimezone: true }),
    },
    (table) => [
        primaryKey({ columns: [table.linkId, table.id] }),
        index('drive_sent_files_workspace_idx').on(table.workspaceId),
        // What the clean-up looks through: never those that wait.
        index('drive_sent_files_unfinished_idx')
            .on(table.expiresAt)
            .where(sql`status in ('open', 'completing')`),
        check(
            'drive_sent_files_sealed',
            sql`case when ${table.status} = 'open' then num_nonnulls(${table.keyEnvelope}, ${table.body}) = 0 else num_nulls(${table.keyEnvelope}, ${table.body}) = 0 and octet_length(${table.keyEnvelope}) = ${bytes(SIZES.addFiles.dropKey)} and octet_length(${table.body}) between 296 and 4392 end`,
        ),
        check(
            'drive_sent_files_taken',
            sql`case when ${table.status} = 'taken' then num_nulls(${table.nodeId}, ${table.versionId}, ${table.takenSeq}, ${table.takenAt}) = 0 else num_nonnulls(${table.nodeId}, ${table.versionId}, ${table.takenSeq}, ${table.takenAt}) = 0 end`,
        ),
        check(
            'drive_sent_files_status',
            sql`(${table.status} in ('open', 'completing') and num_nulls(${table.multipartId}, ${table.expiresAt}) = 0 and ${table.receivedAt} is null and (${table.status} = 'completing') = (${table.completingAt} is not null)) or (${table.status} in ('waiting', 'taken') and num_nonnulls(${table.multipartId}, ${table.expiresAt}, ${table.completingAt}, ${table.shutAt}) = 0 and ${table.receivedAt} is not null)`,
        ),
    ],
);

/*
 * A family folder's item whose share or link ended and that still needs new
 * keys (docs/family-sharing-design.md 4, as built): ending a share there
 * replaces the item's keys, as Stop sharing does in My files. The device that
 * ended it starts the key change; any manager's device takes one up that was
 * left unfinished. A key change that re-keys the item clears its row.
 */
export const familyRekeysDue = pgTable(
    'family_rekeys_due',
    {
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        dueSince: timestamp('due_since', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [primaryKey({ columns: [table.workspaceId, table.nodeId] })],
);

/*
 * Wrapped keys that a move or a restore to the top folder replaced (kept.ts), until the owner's
 * device (in a family folder, a manager's) has seen that the item's present key opens it and
 * everything in it. Anyone who may edit an item can send an envelope that opens for nobody, or a
 * different key that does open, and the server can't tell: without these rows the only wrap of a key
 * would be gone, and with it everything sealed under that key. Served to the owner or a manager only.
 */
export const driveKeptKeys = pgTable(
    'drive_kept_keys',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        // The change number of the write that replaced it.
        replacedSeq: bigint('replaced_seq', { mode: 'number' }).notNull(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        keyEnvelope: bytea('key_envelope').notNull(),
        keyEpoch: integer('key_epoch').notNull(),
        // The folder it is wrapped under, perhaps deleted forever since, so no reference:
        // drive_kept_steps leads up from there.
        parentId: uuid('parent_id').notNull(),
        parentKeyEpoch: integer('parent_key_epoch').notNull(),
        // Whose write that was. A plain id, as an origin's signer is: the row outlives the account.
        replacedBy: uuid('replaced_by'),
        // That someone was not the owner (or a manager): what a limit on an item's kept rows would
        // count. None is enforced yet.
        byOther: boolean('by_other').notNull(),
        // Replaced by the owner's device putting another kept key back. A device that still has
        // this one passes every check of the epoch, so only new keys settle the item.
        repaired: boolean().notNull(),
        /*
         * Not replaced at all: the item's envelope as a key change went by that nothing could open.
         * While the item has this key epoch it is frozen (kept.ts, isFrozen): no change's work, and
         * nothing in it is written. Only new keys or deletion end that, so it is never confirmed.
         */
        frozen: boolean().notNull().default(false),
        // Kept past the item's key change, which carried something that may open with a key that was
        // out of reach (kept.ts, HELD).
        held: boolean().notNull().default(false),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.replacedSeq] }),
        index('drive_kept_keys_workspace_idx').on(table.workspaceId, table.nodeId),
        // Whether a step is still needed (kept.ts, dropSteps).
        index('drive_kept_keys_parent_idx').on(table.parentId, table.parentKeyEpoch),
        check(
            'drive_kept_keys_valid',
            sql`octet_length(${table.keyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${table.keyEpoch} >= 1 and ${table.parentKeyEpoch} >= 1`,
        ),
    ],
);

/*
 * The wrapped keys above a kept key, copied as they stood: a folder's key at one epoch, under its
 * parent's at another, up to the top folder, whose parent is null and whose `parent_key_epoch` is the
 * workspace key's version. The workspace's key alone opens the path, whatever becomes of those
 * folders later, so nothing here references them. A folder has several rows for one epoch when its
 * key was swapped or it was moved: a reader tries each. A wrap is its bytes and the folder it is
 * under: the same bytes sent under another folder are garbage there, and a row of their own here.
 * Shared by every item moved out of a folder, and gone when no kept key leads through it.
 */
export const driveKeptSteps = pgTable(
    'drive_kept_steps',
    {
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id').notNull(),
        keyEpoch: integer('key_epoch').notNull(),
        keyEnvelope: bytea('key_envelope').notNull(),
        parentId: uuid('parent_id'),
        parentKeyEpoch: integer('parent_key_epoch').notNull(),
        // Copied from the folder's previous envelope, while a key change ran. A family's top folder
        // seals that one under a label of its own (previousRootKeyContext): readers must know.
        previous: boolean().notNull(),
    },
    (table) => [
        unique('drive_kept_steps_wrap')
            .on(
                table.workspaceId,
                table.nodeId,
                table.keyEpoch,
                table.keyEnvelope,
                table.parentId,
                table.parentKeyEpoch,
            )
            .nullsNotDistinct(), // the top folder has no parent
        index('drive_kept_steps_parent_idx').on(table.parentId, table.parentKeyEpoch),
        check(
            'drive_kept_steps_valid',
            sql`octet_length(${table.keyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${table.keyEpoch} >= 1 and ${table.parentKeyEpoch} >= 1`,
        ),
    ],
);

/*
 * Names (the whole metadata envelope) that a rename replaced, kept for as long and served to the
 * same people: under the item's key at `key_epoch`, with all that says who wrote them, as on
 * drive_nodes.
 */
export const driveKeptNames = pgTable(
    'drive_kept_names',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        metadataVersion: integer('metadata_version').notNull(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        keyEpoch: integer('key_epoch').notNull(),
        metadataEnvelope: bytea('metadata_envelope').notNull(),
        metadataSignerId: uuid('metadata_signer'),
        metadataSignature: recordSignature('metadata_signature'),
        metadataOriginEnvelope: bytea('metadata_origin_envelope'),
        metadataOriginKeyEnvelope: bytea('metadata_origin_key_envelope'),
        metadataOriginSignerId: uuid('metadata_origin_signer'),
        metadataOriginSignature: recordSignature('metadata_origin_signature'),
        metadataRekeySignature: recordSignature('metadata_rekey_signature'),
        byOther: boolean('by_other').notNull(),
        // As metadata_unopened on drive_nodes, and held on drive_kept_keys.
        unopened: boolean().notNull().default(false),
        held: boolean().notNull().default(false),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.metadataVersion] }),
        index('drive_kept_names_workspace_idx').on(table.workspaceId, table.nodeId),
        check(
            'drive_kept_names_valid',
            sql`octet_length(${table.metadataEnvelope}) between 42 and 4136 and ${table.keyEpoch} >= 1 and ${table.metadataVersion} >= 1`,
        ),
    ],
);

/*
 * What a key change's batch replaced when a member who doesn't manage the family sent it (kept.ts,
 * keepReplaced): the server opens nothing, so it keeps the item's wrapped key, its name and each
 * version's record until a manager's device has compared them with what took their place. No limit in
 * time. The rows go when that device confirms the item (kept-repair.ts, confirmReplaced), when the item
 * or the version is deleted for good, and with the family folder.
 *
 * Tables of their own, not drive_kept_keys and its two: a released app reads those and would settle
 * what it can't judge.
 *
 * Here the wrapped keys, one for each batch whose parts below were newly kept, and with it whatever was
 * kept of the item at that key epoch by a move.
 */
export const driveReplacedKeys = pgTable(
    'drive_replaced_keys',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        // The change number of the write that replaced it.
        replacedSeq: bigint('replaced_seq', { mode: 'number' }).notNull(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        keyEnvelope: bytea('key_envelope').notNull(),
        keyEpoch: integer('key_epoch').notNull(),
        // As on drive_kept_keys: drive_replaced_steps leads up from there.
        parentId: uuid('parent_id').notNull(),
        parentKeyEpoch: integer('parent_key_epoch').notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.replacedSeq] }),
        index('drive_replaced_keys_workspace_idx').on(table.workspaceId, table.nodeId),
        index('drive_replaced_keys_parent_idx').on(table.parentId, table.parentKeyEpoch),
        check(
            'drive_replaced_keys_valid',
            sql`octet_length(${table.keyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${table.keyEpoch} >= 1 and ${table.parentKeyEpoch} >= 1`,
        ),
    ],
);

/*
 * The names and the versions' records: under the item's key at `key_epoch`, with all that says who
 * wrote them. The first since the item was last confirmed is enough: a version's content key never
 * changes, and a name only with its version number, so a later one is compared with the same record.
 */
export const driveReplacedParts = pgTable(
    'drive_replaced_parts',
    {
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        kind: text({ enum: ['name', 'version'] }).notNull(),
        metadataVersion: integer('metadata_version'),
        // No reference: a version's row goes only with its item's.
        versionId: uuid('version_id'),
        keyEpoch: integer('key_epoch').notNull(),
        envelope: bytea().notNull(),
        signerId: uuid('signer'),
        signature: recordSignature('signature'),
        originEnvelope: bytea('origin_envelope'),
        originKeyEnvelope: bytea('origin_key_envelope'),
        originSignerId: uuid('origin_signer'),
        originSignature: recordSignature('origin_signature'),
        rekeySignature: recordSignature('rekey_signature'),
        // A key change had carried it unopened (metadata_unopened, file_versions.unopened).
        unopened: boolean().notNull().default(false),
        // Everyone whose batch has replaced this part since, this record or a later one. Plain ids.
        replacedBy: uuid('replaced_by').array().notNull(),
    },
    (table) => [
        unique('drive_replaced_parts_once')
            .on(table.nodeId, table.metadataVersion, table.versionId)
            .nullsNotDistinct(),
        index('drive_replaced_parts_workspace_idx').on(table.workspaceId, table.nodeId),
        check(
            'drive_replaced_parts_valid',
            sql`${table.keyEpoch} >= 1 and case ${table.kind}
                when 'name' then ${table.metadataVersion} is not null and ${table.versionId} is null
                when 'version' then ${table.metadataVersion} is null and ${table.versionId} is not null
                else false end`,
        ),
    ],
);

/* The entries of a file's past keys as they were, sealed under its key at `key_epoch`: the first since it was confirmed. */
export const driveReplacedHistory = pgTable(
    'drive_replaced_history',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        keyId: bytea('key_id').notNull(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        keyEpoch: integer('key_epoch').notNull(),
        keyEnvelope: bytea('key_envelope').notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.keyId] }),
        index('drive_replaced_history_workspace_idx').on(table.workspaceId),
        check(
            'drive_replaced_history_valid',
            sql`octet_length(${table.keyId}) = 16 and octet_length(${table.keyEnvelope}) = ${bytes(SIZES.historyEntry)} and ${table.keyEpoch} >= 1`,
        ),
    ],
);

/*
 * The wrapped keys above those, as drive_kept_steps has them above a kept key. Not in that table: the
 * release before this one drops from it whatever its own kept keys no longer lead through.
 */
export const driveReplacedSteps = pgTable(
    'drive_replaced_steps',
    {
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id').notNull(),
        keyEpoch: integer('key_epoch').notNull(),
        keyEnvelope: bytea('key_envelope').notNull(),
        parentId: uuid('parent_id'),
        parentKeyEpoch: integer('parent_key_epoch').notNull(),
        previous: boolean().notNull(),
    },
    (table) => [
        unique('drive_replaced_steps_wrap')
            .on(
                table.workspaceId,
                table.nodeId,
                table.keyEpoch,
                table.keyEnvelope,
                table.parentId,
                table.parentKeyEpoch,
            )
            .nullsNotDistinct(), // the top folder has no parent
        index('drive_replaced_steps_parent_idx').on(table.parentId, table.parentKeyEpoch),
        check(
            'drive_replaced_steps_valid',
            sql`octet_length(${table.keyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${table.keyEpoch} >= 1 and ${table.parentKeyEpoch} >= 1`,
        ),
    ],
);

/*
 * Reports. Anyone who can see content through a share or a link can report it;
 * their device seals the node key to every operator's identity key, so the
 * server, holding only sealed bodies, still reads nothing. The row keeps what
 * triage needs after the tree moves on: who reported what, how they saw it,
 * whose it was, and where the report stands. Nothing here cascades from the
 * workspace or the node, because a report outlives what it is about.
 *
 * The page of an "add files" link is reported by itself (docs/editable-links-design.md 7). Such a
 * report names the link and no item, has no snapshot and nothing to copy or hold, and its evidence is
 * `page_title`: the link's sealed title as the server had it then. The uploader is the link's maker.
 */
export const REPORT_CATEGORIES = [
    'csam',
    'terrorism',
    'ncii',
    'malware',
    'copyright',
    'harassment',
    'other',
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];
export type ReportStatus = 'open' | 'dismissed' | 'removed' | 'filed';
export type EvidenceStatus = 'pending' | 'copied' | 'skipped' | 'failed' | 'purged';

export const driveReports = pgTable(
    'drive_reports',
    {
        id: uuid().primaryKey(), // client-generated: it is sealed into every key envelope's context
        workspaceId: uuid('workspace_id').notNull(),
        // All three null for a page.
        nodeId: uuid('node_id'),
        nodeKind: text('node_kind').$type<'folder' | 'file'>(),
        keyEpoch: integer('key_epoch'),
        pageTitle: bytea('page_title'),
        // The link it was seen through: a `drive_links` id with an item, a `drive_add_links` id with
        // none, for its page.
        linkId: uuid('link_id'),
        shareId: uuid('share_id'),
        category: text().notNull().$type<ReportCategory>(),
        // The reporter's own words, and who they are: cleared, with the share they saw it
        // through (which names them too), when the report is released.
        reason: text(),
        reporterUserId: uuid('reporter_user_id'),
        reporterEmail: text('reporter_email'),
        reporterAddressHash: bytea('reporter_address_hash'),
        uploaderUserId: uuid('uploader_user_id'),
        uploaderEmail: text('uploader_email'),
        status: text().notNull().$type<ReportStatus>().default('open'),
        // Keeps the bytes past resolution: the deletion outbox skips what an open or held report names.
        heldAt: timestamp('held_at', { withTimezone: true }),
        // Closed without a hold: the keys and personal details are gone, and nothing reopens or holds it again.
        releasedAt: timestamp('released_at', { withTimezone: true }),
        evidenceStatus: text('evidence_status')
            .notNull()
            .$type<EvidenceStatus>()
            .default('pending'),
        itemCount: integer('item_count').notNull().default(0),
        itemsTruncated: boolean('items_truncated').notNull().default(false),
        filedWith: text('filed_with'),
        filedReference: text('filed_reference'),
        resolvedAt: timestamp('resolved_at', { withTimezone: true }),
        resolvedBy: uuid('resolved_by'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('drive_reports_queue_idx').on(table.status, table.createdAt),
        index('drive_reports_node_idx').on(table.nodeId),
        // An item, or a page, whose title goes with the report's release.
        check(
            'drive_reports_about_valid',
            sql`(num_nulls(${table.nodeId}, ${table.nodeKind}, ${table.keyEpoch}) = 0 and ${table.pageTitle} is null) or (num_nonnulls(${table.nodeId}, ${table.nodeKind}, ${table.keyEpoch}, ${table.shareId}) = 0 and ${table.linkId} is not null and ${table.itemCount} = 0 and ${table.evidenceStatus} = 'skipped' and ((${table.releasedAt} is null and ${table.pageTitle} is not null and octet_length(${table.pageTitle}) = ${bytes(SIZES.addFiles.title)}) or (${table.releasedAt} is not null and ${table.pageTitle} is null)))`,
        ),
        check(
            'drive_reports_category_valid',
            sql`${table.category} in ('csam', 'terrorism', 'ncii', 'malware', 'copyright', 'harassment', 'other')`,
        ),
        check(
            'drive_reports_status_valid',
            sql`${table.status} in ('open', 'dismissed', 'removed', 'filed')`,
        ),
        check(
            'drive_reports_release_valid',
            sql`${table.releasedAt} is null or (${table.status} <> 'open' and ${table.heldAt} is null and ${table.reason} is null and ${table.reporterUserId} is null and ${table.reporterEmail} is null and ${table.reporterAddressHash} is null and ${table.uploaderEmail} is null and ${table.shareId} is null)`,
        ),
        check(
            'drive_reports_reason_valid',
            sql`${table.reason} is not null or ${table.releasedAt} is not null`,
        ),
        check(
            'drive_reports_evidence_valid',
            sql`${table.evidenceStatus} in ('pending', 'copied', 'skipped', 'failed', 'purged')`,
        ),
        check(
            'drive_reports_values_valid',
            sql`${table.keyEpoch} >= 1 and (${table.reason} is null or char_length(${table.reason}) between 1 and 2000) and (${table.reporterEmail} is null or char_length(${table.reporterEmail}) <= 254) and (${table.reporterAddressHash} is null or octet_length(${table.reporterAddressHash}) = 32) and ${table.itemCount} >= 0 and (${table.filedWith} is null or char_length(${table.filedWith}) <= 200) and (${table.filedReference} is null or char_length(${table.filedReference}) <= 200)`,
        ),
    ],
);

/* The node key, or a page's title key, sealed to one operator, opened only under that operator's identity: a sealed box (112 bytes) or, since the hybrid suite, 1224 bytes with an ML-KEM-768 ciphertext beside it, 1704 with an ML-KEM-1024 one for an operator on version 3 keys. */
export const driveReportKeys = pgTable(
    'drive_report_keys',
    {
        reportId: uuid('report_id')
            .notNull()
            .references(() => driveReports.id, { onDelete: 'cascade' }),
        operatorUserId: uuid('operator_user_id')
            .notNull()
            .references(() => users.id, { onDelete: 'cascade' }),
        keyEnvelope: bytea('key_envelope').notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.reportId, table.operatorUserId] }),
        check(
            'drive_report_keys_envelope_valid',
            sql`octet_length(${table.keyEnvelope}) ${oneOf(SIZES.report[1], SIZES.report[2], SIZES.reportV3)}`,
        ),
    ],
);

/*
 * What the reported subtree looked like when it was reported: every live node
 * beneath the reported one (bounded), with the envelopes and object framing
 * an operator needs to open it, kept here so the owner purging the tree does
 * not empty the report. The object keys name what the hold keeps and what the
 * worker copies to the evidence store. A release clears the envelopes, the
 * signatures and who wrote what, keeping the tree's shape and the object ids
 * the evidence purge needs to find the copies it deletes.
 */
export const driveReportItems = pgTable(
    'drive_report_items',
    {
        reportId: uuid('report_id')
            .notNull()
            .references(() => driveReports.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id').notNull(),
        parentId: uuid('parent_id'),
        depth: integer().notNull(),
        kind: text().notNull().$type<'folder' | 'file'>(),
        keyEpoch: integer('key_epoch').notNull(),
        parentKeyEpoch: integer('parent_key_epoch').notNull(),
        keyEnvelope: bytea('key_envelope'),
        metadataVersion: integer('metadata_version').notNull(),
        metadataEnvelope: bytea('metadata_envelope'),
        versionId: uuid('version_id'),
        objectId: uuid('object_id'),
        objectKey: text('object_key'),
        contentKeyEnvelope: bytea('content_key_envelope'),
        contentNonce: bytea('content_nonce'),
        contentSuite: smallint('content_suite'),
        contentRoot: bytea('content_root'), // as on drive_objects, whose row may be gone by then
        chunkSize: integer('chunk_size'),
        chunkCount: integer('chunk_count'),
        // Suite 1 only; under the others the operator learns the size from the envelope, as any reader does.
        plaintextSize: bigint('plaintext_size', { mode: 'bigint' }),
        ciphertextSize: bigint('ciphertext_size', { mode: 'bigint' }),
        // The writers' signatures as they stood, so an operator can tell who wrote what.
        // No reference to the account: the snapshot outlives it.
        metadataSignerId: uuid('metadata_signer'),
        metadataSignature: recordSignature('metadata_signature'),
        versionSignerId: uuid('version_signer'),
        versionSignature: recordSignature('version_signature'),
        // A re-keyed record's writer (its origin's signer) beside the re-keyer above, so the
        // evidence keeps who wrote it, not only who last locked it (decision D10, the minimum).
        metadataOriginSignerId: uuid('metadata_origin_signer'),
        versionOriginSignerId: uuid('version_origin_signer'),
        // The rest of that, whole as the record's row has it: what they signed, the key that opens it, and
        // the re-keyer's signature, which ties it to the present record. Not in reports from before it was kept.
        metadataOriginEnvelope: bytea('metadata_origin_envelope'),
        metadataOriginKeyEnvelope: bytea('metadata_origin_key_envelope'),
        metadataOriginSignature: recordSignature('metadata_origin_signature'),
        metadataRekeySignature: recordSignature('metadata_rekey_signature'),
        versionOriginEnvelope: bytea('version_origin_envelope'),
        versionOriginKeyEnvelope: bytea('version_origin_key_envelope'),
        versionOriginSignature: recordSignature('version_origin_signature'),
        versionRekeySignature: recordSignature('version_rekey_signature'),
        // A key change carried the name, or the version, as it was: no key is tried on it.
        metadataUnopened: boolean('metadata_unopened').notNull().default(false),
        versionUnopened: boolean('version_unopened').notNull().default(false),
        /*
         * What came through a link people can add to (docs/editable-links-design.md 7), as it was:
         * whether a link wrote the version, and whether nobody else had done anything to the item,
         * nor shared a folder it was in.
         * Which link isn't kept.
         */
        linkWrote: boolean('link_wrote').notNull().default(false),
        linkAlone: boolean('link_alone').notNull().default(false),
        // An operator had it removed, by itself or with a folder it was in.
        removedAt: timestamp('removed_at', { withTimezone: true }),
        evidenceCopiedAt: timestamp('evidence_copied_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.reportId, table.nodeId] }),
        index('drive_report_items_object_idx').on(table.objectId),
        index('drive_report_items_parent_idx').on(table.reportId, table.parentId),
        // What isn't as every other item is, which is what the review page asks for.
        index('drive_report_items_marked_idx')
            .on(table.reportId)
            .where(sql`link_wrote or removed_at is not null`),
        check(
            'drive_report_items_signatures_valid',
            sql`(${table.metadataSignature} is null or ${anySignature(table.metadataSignature)}) and (${table.versionSignature} is null or ${anySignature(table.versionSignature)})`,
        ),
        // Each is there whole or not at all, and gone with the rest of the content.
        check(
            'drive_report_items_metadata_origin_valid',
            sql`(${table.metadataOriginEnvelope} is null and ${table.metadataOriginKeyEnvelope} is null and ${table.metadataOriginSignature} is null and ${table.metadataRekeySignature} is null) or (${table.metadataEnvelope} is not null and ${table.metadataOriginEnvelope} is not null and ${table.metadataOriginKeyEnvelope} is not null and ${table.metadataOriginSignature} is not null and ${table.metadataRekeySignature} is not null and octet_length(${table.metadataOriginEnvelope}) between 42 and 4136 and octet_length(${table.metadataOriginKeyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${writerSignature(table.metadataOriginSignature)} and ${originSigner(table.metadataOriginSignerId, table.metadataOriginSignature)} and ${rekeySignature(table.metadataRekeySignature)})`,
        ),
        check(
            'drive_report_items_version_origin_valid',
            sql`(${table.versionOriginEnvelope} is null and ${table.versionOriginKeyEnvelope} is null and ${table.versionOriginSignature} is null and ${table.versionRekeySignature} is null) or (${table.contentKeyEnvelope} is not null and ${table.versionOriginEnvelope} is not null and ${table.versionOriginKeyEnvelope} is not null and ${table.versionOriginSignature} is not null and ${table.versionRekeySignature} is not null and octet_length(${table.versionOriginEnvelope}) ${VERSION_ENVELOPES} and octet_length(${table.versionOriginKeyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${writerSignature(table.versionOriginSignature)} and ${originSigner(table.versionOriginSignerId, table.versionOriginSignature)} and ${rekeySignature(table.versionRekeySignature)})`,
        ),
        check(
            'drive_report_items_valid',
            sql`${table.depth} >= 0 and ${table.keyEpoch} >= 1 and ${table.parentKeyEpoch} >= 1 and ((${table.kind} = 'folder' and ${table.versionId} is null) or (${table.kind} = 'file' and (${table.versionId} is null or (${table.objectId} is not null and ${table.objectKey} is not null))))`,
        ),
        // As snapshotted, everything an operator needs to open it; once released, none of it.
        check(
            'drive_report_items_sealed_valid',
            sql`(${table.keyEnvelope} is not null and octet_length(${table.keyEnvelope}) = ${bytes(SIZES.keyEnvelope)} and ${table.metadataEnvelope} is not null and octet_length(${table.metadataEnvelope}) between 42 and 4136 and (${table.versionId} is null or (${table.contentKeyEnvelope} is not null and octet_length(${table.contentKeyEnvelope}) ${VERSION_ENVELOPES} and ${table.contentNonce} is not null and octet_length(${table.contentNonce}) = 16 and ${table.chunkSize} > 0 and ${table.chunkCount} >= 1 and (${table.plaintextSize} is null or ${table.plaintextSize} >= 0) and ${table.ciphertextSize} >= 0)) and (${table.contentRoot} is null) = (${table.contentSuite} is distinct from 4) and (${table.contentRoot} is null or octet_length(${table.contentRoot}) = 32)) or (${table.keyEnvelope} is null and ${table.metadataEnvelope} is null and ${table.contentKeyEnvelope} is null and ${table.contentNonce} is null and ${table.contentRoot} is null and ${table.metadataSignerId} is null and ${table.metadataSignature} is null and ${table.versionSignerId} is null and ${table.versionSignature} is null)`,
        ),
    ],
);

/* The audit trail: every look and every decision, by whom, in order. */
export const driveReportEvents = pgTable(
    'drive_report_events',
    {
        id: uuid().defaultRandom().primaryKey(),
        reportId: uuid('report_id')
            .notNull()
            .references(() => driveReports.id, { onDelete: 'cascade' }),
        actorUserId: uuid('actor_user_id'),
        action: text().notNull(),
        note: text(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('drive_report_events_report_idx').on(table.reportId, table.createdAt),
        check(
            'drive_report_events_valid',
            sql`char_length(${table.action}) between 1 and 40 and (${table.note} is null or char_length(${table.note}) <= 2000)`,
        ),
    ],
);

/*
 * An operator's request for the evidence copy of a report's bytes, answered by
 * the worker, which alone holds the evidence store's credentials: it presigns
 * a short-lived URL per copied object and writes them here for the page to
 * pick up. Every request is on the report's record.
 */
export const driveReportRequests = pgTable(
    'drive_report_requests',
    {
        id: uuid().defaultRandom().primaryKey(),
        reportId: uuid('report_id')
            .notNull()
            .references(() => driveReports.id, { onDelete: 'cascade' }),
        requestedBy: uuid('requested_by').notNull(),
        status: text().notNull().$type<'pending' | 'ready' | 'failed'>().default('pending'),
        // { [versionId]: url } once ready.
        urls: jsonb().$type<Record<string, string>>(),
        urlExpiresAt: timestamp('url_expires_at', { withTimezone: true }),
        error: text(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        answeredAt: timestamp('answered_at', { withTimezone: true }),
    },
    (table) => [
        index('drive_report_requests_pending_idx')
            .on(table.createdAt)
            .where(sql`status = 'pending'`),
        check(
            'drive_report_requests_status_valid',
            sql`${table.status} in ('pending', 'ready', 'failed')`,
        ),
    ],
);

/*
 * A subtree key rotation in progress, at most one per workspace: the root and
 * the target epoch, drawn from the workspace's counter so it is above every
 * epoch any node ever carried. Previous envelopes and grants live until it
 * finishes; a crashed client resumes from the work query.
 */
export const driveRotations = pgTable(
    'drive_rotations',
    {
        id: uuid().defaultRandom().primaryKey(),
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => driveNodes.id, { onDelete: 'cascade' }),
        targetEpoch: integer('target_epoch').notNull(),
        startedBy: uuid('started_by'),
        // Started to give a frozen item new keys: its root is work, frozen as it is.
        frozen: boolean().notNull().default(false),
        startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
        /*
         * Whether it is being walked now: when it started, a batch of it last landed, or a device last
         * asked for its work; and how many asks since it started or a batch last landed. Only the first
         * few move `walked_at` (drive.ts, rotationAsked).
         */
        walkedAt: timestamp('walked_at', { withTimezone: true }).notNull().defaultNow(),
        walkAsks: smallint('walk_asks').notNull().default(0),
        /*
         * A manager's device started it to put back what a key change replaced (StartRotationInput):
         * until then only managers' batches are taken. Null, or past: an ordinary one, for good.
         */
        repairUntil: timestamp('repair_until', { withTimezone: true }),
        finishedAt: timestamp('finished_at', { withTimezone: true }),
    },
    (table) => [
        uniqueIndex('drive_rotations_one_active')
            .on(table.workspaceId)
            .where(sql`finished_at is null`),
        check('drive_rotations_epoch_valid', sql`${table.targetEpoch} >= 1`),
    ],
);

/*
 * Membership changes a share's feed cannot read off the ancestry filter: a
 * node moved out of the shared subtree, or a subtree moved in, at the
 * workspace's change sequence of the move. A client drops the subtree on
 * `left` and lists it on `entered`.
 */
export const driveShareEvents = pgTable(
    'drive_share_events',
    {
        shareId: uuid('share_id')
            .notNull()
            .references(() => driveShares.id, { onDelete: 'cascade' }),
        changeSeq: bigint('change_seq', { mode: 'number' }).notNull(),
        nodeId: uuid('node_id').notNull(),
        kind: text().notNull().$type<'entered' | 'left'>(),
    },
    (table) => [
        primaryKey({ columns: [table.shareId, table.changeSeq] }),
        check('drive_share_events_kind_valid', sql`${table.kind} in ('entered', 'left')`),
    ],
);

/*
 * One sealed JSON document per kind a workspace keeps beside its tree, opened
 * with the workspace key: the tag registry is the first. The server sees a
 * kind, a version and bytes. A write names the version it saw and becomes the
 * next; a stale one is refused with the current row, like every Drive write.
 */
export const workspaceDocuments = pgTable(
    'workspace_documents',
    {
        workspaceId: uuid('workspace_id')
            .notNull()
            .references(() => workspaces.id, { onDelete: 'cascade' }),
        kind: text().notNull(),
        version: integer().notNull(),
        envelope: bytea().notNull(),
        envelopeSuite: smallint('envelope_suite').notNull().default(1),
        updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.workspaceId, table.kind] }),
        check('workspace_documents_kind_valid', sql`${table.kind} ~ '^[a-z][a-z0-9-]{0,31}$'`),
        check('workspace_documents_version_valid', sql`${table.version} >= 1`),
        check(
            'workspace_documents_envelope_valid',
            sql`octet_length(${table.envelope}) between 42 and 1048616`,
        ),
    ],
);
