import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from './client';
import { accountKeys, opaqueCredentials, serverSecrets } from './schema';

/*
 * The password-wrapped account keys as they lie in the table: plain, or sealed under a key the
 * server derives and never stores (docs/opaque-auth-design.md, "The password envelope at rest").
 * The sealing itself is the auth package's; here are the rows.
 */

/* Marks a seal key as proved. Kept with the other values the server writes for itself; no secret. */
const provedName = (keyId: Buffer) => `account-key-seal:${keyId.toString('hex')}`;

/* Whether a sign-in has proved the setup this key comes from, on any process (`proveSealKey`). */
export async function sealKeyProved(keyId: Buffer) {
    const [row] = await db
        .select({ name: serverSecrets.name })
        .from(serverSecrets)
        .where(eq(serverSecrets.name, provedName(keyId)));
    return row !== undefined;
}

/*
 * Records that the setup behind `keyId` is this instance's, on the word of an account that has
 * just signed in under it. Not any account's word: with a wrong setup pasted in, the accounts
 * made or reset since do sign in, and sealing everyone else's key under it would lock them out
 * once the right one is back. Those credentials are the newest, so the word counts only from one
 * that is at least as old as half of them. Says whether it was taken.
 */
export async function proveSealKey(input: {
    keyId: Buffer;
    userId: string;
    credentialVersion: number;
}) {
    const [credential] = await db
        .select({ updatedAt: opaqueCredentials.updatedAt })
        .from(opaqueCredentials)
        .where(
            and(
                eq(opaqueCredentials.userId, input.userId),
                eq(opaqueCredentials.version, input.credentialVersion),
            ),
        );
    if (!credential) return false;
    const [others] = await db
        .select({
            older: sql<number>`count(*) filter (where ${opaqueCredentials.updatedAt} < ${credential.updatedAt})::int`,
            newer: sql<number>`count(*) filter (where ${opaqueCredentials.updatedAt} > ${credential.updatedAt})::int`,
        })
        .from(opaqueCredentials);
    if (!others || others.older > others.newer) return false;
    await db
        .insert(serverSecrets)
        .values({ name: provedName(input.keyId), value: 'proved' })
        .onConflictDoNothing({ target: serverSecrets.name });
    return true;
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

const PLAIN = sql`octet_length(${accountKeys.encryptedKey}) = 48`;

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

/* "ake": the advisory lock one process holds while it seals a page. */
const SEAL_LOCK = 0x616b65;

/*
 * Seals up to `limit` plain rows with `seal`, in one short transaction. Each is written only
 * while it still holds the bytes that were read, so a password change at the same moment wins.
 * Every page starts from what is still plain, so a run can stop anywhere and start again.
 * Null when another process is at it.
 */
export async function sealPlainAccountKeys(
    limit: number,
    seal: (row: { userId: string; encryptedKey: Buffer }) => Promise<Buffer>,
) {
    return db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ locked: boolean }>(
            sql`select pg_try_advisory_xact_lock(${SEAL_LOCK}::bigint) as locked`,
        );
        if (!rows[0]?.locked) return null;
        const page = await tx
            .select({ userId: accountKeys.userId, encryptedKey: accountKeys.encryptedKey })
            .from(accountKeys)
            .where(PLAIN)
            .orderBy(asc(accountKeys.userId))
            .limit(limit);
        let moved = 0;
        for (const row of page) {
            const sealed = await tx
                .update(accountKeys)
                .set({ envelopeVersion: 2, encryptedKey: await seal(row) })
                .where(
                    and(
                        eq(accountKeys.userId, row.userId),
                        eq(accountKeys.encryptedKey, row.encryptedKey),
                    ),
                )
                .returning({ userId: accountKeys.userId });
            moved += sealed.length;
        }
        return { moved, read: page.length };
    });
}
