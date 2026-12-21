import { sql } from 'drizzle-orm';

/*
 * A length from the table of sizes (@hushos/crypto/sizes) inside a CHECK, as the plain number the
 * constraint holds. Raw, since drizzle-kit writes the migration from this text and a CHECK takes
 * no parameters. Changing a size changes the constraint: it needs a migration of its own.
 */
export const bytes = (length: number) => sql.raw(String(length));
