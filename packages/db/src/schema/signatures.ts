import { SIZES } from '@hushos/crypto/sizes';
import { sql } from 'drizzle-orm';
import {
    type AnyPgColumn,
    check,
    customType,
    index,
    pgTable,
    smallint,
    timestamp,
} from 'drizzle-orm/pg-core';
import { bytea } from './auth';
import { bytes, oneOf } from './bytes';

/*
 * A record's signature as a column holds it (@hushos/crypto/record-signature): version 1's 64 bytes, or version 2's
 * with a head that says who signed and how. Only what checks signatures makes one (record-signatures.ts), so
 * whatever stores one it was sent has asked there first, or doesn't compile.
 */
declare const kept: unique symbol;
export type KeptSignature = Buffer & { readonly [kept]: true };
export const recordSignature = customType<{ data: KeptSignature; driverData: Buffer }>({
    dataType: () => 'bytea',
    codec: 'bytea',
});

/* The numbers a version 2 head has for its form and for who signed. */
const FORM = { written: 1, saved: 2, resealed: 3, rekeyed: 4 } as const;
const KIND = { account: 1, link: 2 } as const;
const head = (signature: AnyPgColumn, forms: readonly number[], kind: number) =>
    sql`get_byte(${signature}, 0) = 2 and get_byte(${signature}, 1) ${oneOf(...forms)} and get_byte(${signature}, 2) = ${bytes(kind)}`;
const signedByAccount = (signature: AnyPgColumn, forms: readonly number[]) =>
    sql`octet_length(${signature}) = ${bytes(SIZES.writerSignature[1])} or octet_length(${signature}) = ${bytes(SIZES.writerSignature[2])} and ${head(signature, forms, KIND.account)}`;
export const signedByLink = (signature: AnyPgColumn) =>
    sql`(octet_length(${signature}) = ${bytes(SIZES.linkWriterSignature)} and ${head(signature, [FORM.written], KIND.link)})`;

/* Whoever wrote a record: an account in any form but `rekeyed`, or a link. */
export const writerSignature = (signature: AnyPgColumn) =>
    sql`(${signedByAccount(signature, [FORM.written, FORM.saved, FORM.resealed])} or ${signedByLink(signature)})`;
/* Whoever locked it again in a key change. */
export const rekeySignature = (signature: AnyPgColumn) =>
    sql`(${signedByAccount(signature, [FORM.rekeyed])})`;
/* Whoever closed a file's past key. */
export const listSignature = (signature: AnyPgColumn) =>
    sql`(${signedByAccount(signature, [FORM.written])})`;
/* A report keeps one column for the writer and for whoever locked it again. */
export const anySignature = (signature: AnyPgColumn) =>
    sql`(${signedByAccount(signature, Object.values(FORM))} or ${signedByLink(signature)})`;
/* The kept record's signer: only a link has none, for its id is in the signature. */
export const originSigner = (signer: AnyPgColumn, signature: AnyPgColumn) =>
    sql`(${signer} is null) = ${signedByLink(signature)}`;

/*
 * The lattice halves of version 2 signatures (docs/identity-v3-design.md 4, "The lattice halves are kept apart"):
 * one ML-DSA-87 signature over up to 256 records written together, and for each of them its place under it. They
 * belong to the records and to nothing else: no account, no device and no drive, so whoever goes takes none with
 * them. Readers check them; the server only stores them and hands them out, and is believed in nothing about them.
 */
export const driveSignatureBatches = pgTable(
    'drive_signature_batches',
    {
        // SHA-256 of the signature, so that a batch stored in several transactions is there once.
        id: bytea().primaryKey(),
        signature: bytea().notNull(),
        count: smallint().notNull(),
        // Renewed whenever it is sent again. The clean-up takes only what is old (cleanupHalves).
        storedAt: timestamp('stored_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('drive_signature_batches_stored_idx').on(table.storedAt),
        check(
            'drive_signature_batches_valid',
            sql`octet_length(${table.id}) = 32 and octet_length(${table.signature}) = ${bytes(SIZES.mlDsa[87].signature)} and ${table.count} between 1 and 256`,
        ),
    ],
);
export const driveSignatureHalves = pgTable(
    'drive_signature_halves',
    {
        // SHA-256 of the record's Ed25519 half.
        id: bytea().primaryKey(),
        batchId: bytea('batch_id')
            .notNull()
            .references(() => driveSignatureBatches.id),
        index: smallint().notNull(),
        path: bytea().notNull(),
        storedAt: timestamp('stored_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('drive_signature_halves_batch_idx').on(table.batchId),
        index('drive_signature_halves_stored_idx').on(table.storedAt),
        check(
            'drive_signature_halves_valid',
            sql`octet_length(${table.id}) = 32 and ${table.index} between 0 and 255 and octet_length(${table.path}) <= 256 and octet_length(${table.path}) % 32 = 0`,
        ),
    ],
);
