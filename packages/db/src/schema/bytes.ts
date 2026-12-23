import { SIZES } from '@hushos/crypto/sizes';
import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/*
 * A length from the table of sizes (@hushos/crypto/sizes) inside a CHECK, as the plain number the
 * constraint holds. Raw, since drizzle-kit writes the migration from this text and a CHECK takes
 * no parameters. Changing a size changes the constraint: it needs a migration of its own.
 */
export const bytes = (length: number) => sql.raw(String(length));

/* The same for a column that takes several lengths: `octet_length(x) ${oneOf(a, b)}`. */
export const oneOf = (...lengths: readonly number[]) => sql.raw(`in (${lengths.join(', ')})`);

/* An ML-DSA key of a person or a group, of either set (docs/identity-v3-design.md 3). */
export const ML_DSA_KEYS = oneOf(SIZES.mlDsa[65].publicKey, SIZES.mlDsa[87].publicKey);

/* A person's ML-DSA key and what they signed with it, both of one identity version. */
export const personSignature = (mlDsaKey: AnyPgColumn, signature: AnyPgColumn) =>
    sql`(octet_length(${mlDsaKey}) = ${bytes(SIZES.mlDsa[65].publicKey)} and octet_length(${signature}) = ${bytes(SIZES.identity[2].hybridSignature)} or octet_length(${mlDsaKey}) = ${bytes(SIZES.mlDsa[87].publicKey)} and octet_length(${signature}) = ${bytes(SIZES.identity[3].hybridSignature)})`;
