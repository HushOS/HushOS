import { and, eq, sql } from 'drizzle-orm';
import { db } from './client';
import { accountKeys, opaqueCredentials, serverSecrets } from './schema';

/*
 * The password-wrapped account keys as they lie in the table: plain, or sealed under a key the
 * server derives and never stores (docs/opaque-auth-design.md, "The password envelope at rest").
 * The sealing itself is the auth package's; here are the rows.
 */

/* The account's stored key, if its credential is still at this version. */
export async function getAccountKey(userId: string, credentialVersion: number) {
    const [row] = await db
        .select()
        .from(accountKeys)
        .where(
            and(
                eq(accountKeys.userId, userId),
                eq(accountKeys.credentialVersion, credentialVersion),
            ),
        );
    return row ?? null;
}

/*
 * Puts a sealed key in place of the plain one it was made from. Only while the row is still what
 * was read: a password change or a reset at the same moment wins. Says whether it was written.
 */
export async function storeSealedAccountKey(
    read: Pick<typeof accountKeys.$inferSelect, 'userId' | 'credentialVersion' | 'encryptedKey'>,
    sealed: Buffer,
) {
    const written = await db
        .update(accountKeys)
        .set({ envelopeVersion: 2, encryptedKey: sealed })
        .where(
            and(
                eq(accountKeys.userId, read.userId),
                eq(accountKeys.credentialVersion, read.credentialVersion),
                eq(accountKeys.encryptedKey, read.encryptedKey),
            ),
        )
        .returning({ userId: accountKeys.userId });
    return written.length > 0;
}

/*
 * The OPAQUE server setup kept in the database, made on first start. Processes starting at once
 * agree on one. Null, and nothing made, when there is none and accounts exist: they were made
 * under a setup kept elsewhere (OPAQUE_SERVER_SETUP, since taken away), and a new one would open
 * none of them. One statement asks and writes.
 */
export async function ensureServerSetup(name: string, generate: () => string) {
    const stored = async () => {
        const [row] = await db
            .select({ value: serverSecrets.value })
            .from(serverSecrets)
            .where(eq(serverSecrets.name, name));
        return row?.value ?? null;
    };
    const existing = await stored();
    if (existing !== null) return existing;
    await db.execute(sql`
        insert into ${serverSecrets} (name, value)
        select ${name}, ${generate()}
        where not exists (select 1 from ${opaqueCredentials})
        on conflict (name) do nothing
    `);
    return stored();
}

/* How many accounts' keys are sealed under a key other than `keyId`: ones this server can't open. */
export async function countSealedOutside(keyId: Buffer) {
    const [row] = await db
        .select({ accounts: sql<number>`count(*)::int` })
        .from(accountKeys)
        .where(
            sql`octet_length(${accountKeys.encryptedKey}) = 97 and substring(${accountKeys.encryptedKey} from 2 for 8) <> ${keyId}`,
        );
    return row?.accounts ?? 0;
}
