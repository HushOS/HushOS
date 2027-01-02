import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import {
    createHash,
    createPrivateKey,
    createPublicKey,
    randomBytes,
    randomUUID,
    sign,
} from 'node:crypto';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { Client, Pool } from 'pg';
import { SIZES } from '@hushos/crypto/sizes';
import type { AddLinkSeal, CreateAddLink } from '../src/add-links';
import { db } from '../src/client';
import { keepFamilySpace } from '../src/earlier-versions';
import type { CreateLink, CreateShare } from '../src/drive';
import type { BeginSentFile, SentFileBox } from '../src/sent-files';
import {
    areaGrants,
    accountKeys,
    accountIdentities,
    accountIdentityHistory,
    driveAddLinks,
    driveLinks,
    driveShares,
    groupMemberships,
    groupStorage,
    groups,
    personalWorkspaces,
    users,
    workspaceKeys,
    workspaceStorage,
    workspaces,
} from '../src/schema';
import type { GroupRole } from '../src/schema';
import type { KeptSignature } from '../src/schema/signatures';

/*
 * Empties every application table between tests; migrations and pg-boss are left alone. DELETE,
 * not TRUNCATE: the tables hold a few rows, and giving every one of them a new file takes sixty
 * times as long (58 ms against 1). What TRUNCATE also did is done here: the locks wait for a
 * transaction a finished test left open, so its rows can't land in the next test; sequences
 * start over; and as a replica no trigger or foreign key has a say in the order. Only a superuser
 * may be one (the compose files' is); any other role truncates.
 */
export async function resetDatabase() {
    emptyTables ??= await emptyingStatement();
    await settled();
    await db.execute(sql.raw(emptyTables));
}

/*
 * Until nothing else is running on this database: a test that timed out leaves its queries going, and
 * emptying every table beside them deadlocks (40P01), failing the next test for the last one's sake.
 * Bounded: one that never ends is the reset's to report.
 */
async function settled() {
    for (let waited = 0; waited < 60_000; waited += 100) {
        const { rows } = await db.execute<{ busy: number }>(sql`
            select count(*)::int as busy from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle'
        `);
        if (!rows[0]?.busy) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

let emptyTables: string | undefined;

async function emptyingStatement() {
    const tables = await db.execute<{ name: string }>(
        sql`select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname = 'public'`,
    );
    const names = tables.rows.map((row) => row.name);
    if (names.length === 0) return 'select 1';
    const replica = await db.execute<{ may: boolean }>(
        sql`select has_parameter_privilege('session_replication_role', 'set') as may`,
    );
    if (!replica.rows[0]?.may) return `truncate ${names.join(', ')} restart identity cascade`;
    return `do $$ begin
        set local session_replication_role = replica;
        lock table ${names.join(', ')} in access exclusive mode;
        ${names.map((name) => `delete from ${name};`).join('\n        ')}
        perform setval(format('%I.%I', schemaname, sequencename)::regclass, start_value, false)
            from pg_sequences where schemaname = 'public';
    end $$`;
}

/* A user with a personal workspace and base allowance, without the OPAQUE ceremony. */
export async function createTestAccount(input: { email?: string; quotaBytes?: bigint } = {}) {
    const email = input.email ?? `${randomUUID()}@hushos.test`;
    const [user] = await db
        .insert(users)
        .values({ name: 'Test', email, normalizedEmail: email, emailVerifiedAt: new Date() })
        .returning({ id: users.id });
    if (!user) throw new Error('Could not create the test user.');
    const [workspace] = await db
        .insert(workspaces)
        .values({ ownerKind: 'personal' })
        .returning({ id: workspaces.id });
    if (!workspace) throw new Error('Could not create the test workspace.');
    await db.insert(personalWorkspaces).values({ userId: user.id, workspaceId: workspace.id });
    // An account root at key version 1, as an unlocked account has: self-grants are checked against it.
    await db.insert(accountKeys).values({
        userId: user.id,
        envelopeVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
    await db.insert(workspaceStorage).values({
        workspaceId: workspace.id,
        baseQuotaBytes: input.quotaBytes ?? 1_073_741_824n,
    });
    return { userId: user.id, workspaceId: workspace.id, email };
}

/* The account holds its own workspace's key, as every owner does: it is how it may write there. */
export async function holdOwnWorkspace(account: { userId: string; workspaceId: string }) {
    await db
        .insert(workspaceKeys)
        .values({
            workspaceId: account.workspaceId,
            userId: account.userId,
            keyVersion: 1,
            wrappingSalt: randomBytes(32),
            wrappingNonce: randomBytes(24),
            encryptedKey: randomBytes(48),
        })
        .onConflictDoNothing();
}

/* A page of a personal workspace's feed, as its owner reads it. */
export async function ownFeed(input: { workspaceId: string; since: number; limit?: number }) {
    const [owner] = await db
        .select({ userId: personalWorkspaces.userId })
        .from(personalWorkspaces)
        .where(eq(personalWorkspaces.workspaceId, input.workspaceId));
    const page = { ...input, userId: owner!.userId };
    // Not at the top: tests that set the environment first load this file before they do.
    const { listChanges } = await import('../src/drive');
    await holdOwnWorkspace(page);
    const read = await listChanges(page);
    if (!read) throw new Error('The owner was refused their own feed.');
    return read;
}

/*
 * `run` with one connection left in the pool. What asks for a second while it has a transaction open
 * waits for ever there, as a server does once enough requests do so at the same time.
 */
export async function onLastConnection<T>(run: () => Promise<T>) {
    const pool = db.$client;
    const others = await Promise.all(
        Array.from({ length: pool.options.max - 1 }, () => pool.connect()),
    );
    const running = run();
    try {
        return await Promise.race([
            running,
            new Promise<never>((_, reject) => {
                setTimeout(() => reject(new Error('It waits for a second connection.')), 4000);
            }),
        ]);
    } finally {
        for (const other of others) other.release();
        await running.catch(() => {});
    }
}

/* Somebody without a folder's key, as after a key change whose grant to them never came: owed it from then on. */
export async function dropGrants(userId: string) {
    await db.delete(areaGrants).where(eq(areaGrants.granteeUserId, userId));
    const own = db.select({ id: personalWorkspaces.workspaceId }).from(personalWorkspaces);
    await db
        .delete(workspaceKeys)
        .where(and(eq(workspaceKeys.userId, userId), notInArray(workspaceKeys.workspaceId, own)));
}

export async function closeDatabase() {
    await db.$client.end();
}

/*
 * A connection of its own, outside the app's pool: for holding a lock as
 * another process would, and for seeing what waits on a lock. Close it with `end()`.
 */
export function lockObserver() {
    // One connection, so a lock taken here is released on the same session.
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    return {
        /* Holds the two-key advisory lock (space, hashtext(key)) until the returned release. */
        async hold(space: number, key: string) {
            await pool.query('select pg_advisory_lock($1::int, hashtext($2))', [space, key]);
            return async () => {
                await pool.query('select pg_advisory_unlock($1::int, hashtext($2))', [space, key]);
            };
        },
        /* Whether another session's statement naming `table` waits on a lock in this database. */
        async waitingOn(table: string) {
            // Inside a transaction this connection holds open, the view would stay as first read.
            await pool.query('select pg_stat_clear_snapshot()');
            const result = await pool.query<{ waiting: number }>(
                `select count(*)::int as waiting from pg_stat_activity
                 where datname = current_database() and pid <> pg_backend_pid()
                   and wait_event_type = 'Lock' and query like '%' || $1 || '%'`,
                [table],
            );
            return result.rows[0]!.waiting > 0;
        },
        /* A statement on this connection, for a transaction the test holds open itself. */
        async query(text: string, params: unknown[] = []) {
            return (await pool.query(text, params)).rows;
        },
        end: () => pool.end(),
    };
}

/* An Ed25519 key pair from a 32-byte seed, as libsodium's crypto_sign_seed_keypair makes it. */
export function signingKeyFromSeed(seed: Buffer) {
    const privateKey = createPrivateKey({
        key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
        format: 'der',
        type: 'pkcs8',
    });
    const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
    const publicKey = Buffer.from(jwk.x!, 'base64url');
    return {
        publicKey,
        /* As libsodium has it: the seed and the public key. */
        secretKey: Buffer.concat([seed, publicKey]),
        sign: (message: Buffer) => sign(null, message, privateKey),
    };
}

export type TestSigner = ReturnType<typeof signingKeyFromSeed> & { userId: string };

/*
 * A person's hybrid signing keys for tests: Ed25519 from `seed` and ML-DSA-65
 * from its SHA-256, signing Ed25519 || ML-DSA-65 under the identity context,
 * as clients do (docs/identity-pq-design.md).
 */
export function hybridSignerFromSeed(seed: Buffer) {
    const ed = signingKeyFromSeed(seed);
    const lattice = ml_dsa65.keygen(createHash('sha256').update(seed).digest());
    const context = new TextEncoder().encode('hushos/identity/v1');
    return {
        signingPublicKey: ed.publicKey,
        mlDsaPublicKey: Buffer.from(lattice.publicKey),
        /* Ed25519 alone, as a stripped or version 1 signature would be. */
        signClassical: (message: Buffer) => ed.sign(message),
        /* Only the ML-DSA half, to pair with another key's Ed25519 half. */
        signLattice: (message: Buffer) =>
            Buffer.from(ml_dsa65.sign(message, lattice.secretKey, { context })),
        sign: (message: Buffer) =>
            Buffer.concat([
                ed.sign(message),
                Buffer.from(ml_dsa65.sign(message, lattice.secretKey, { context })),
            ]),
    };
}
export type HybridSigner = ReturnType<typeof hybridSignerFromSeed>;

const testSigners = new Map<string, TestSigner>();
/* The signing key createTestIdentity gave an account. */
export function signerFor(userId: string) {
    const signer = testSigners.get(userId);
    if (!signer) throw new Error('Give the account a test identity (createTestIdentity) first.');
    return signer;
}

/*
 * Gives an account an identity whose signing key is real, so writes it signs
 * verify; the other halves are random bytes of the right length, since nothing
 * here opens them. The seed follows from the account, so a failure reproduces.
 */
export async function createTestIdentity(
    userId: string,
    overrides: Partial<typeof accountIdentities.$inferInsert> = {},
): Promise<TestSigner> {
    const key = signingKeyFromSeed(
        createHash('sha256').update(`hushos-test-signing:${userId}`).digest(),
    );
    // A version 2 identity, as every account holds after the post-quantum release: the
    // Ed25519 key signs for real; the lattice fields only have the lengths the table checks.
    await db.insert(accountIdentities).values({
        userId,
        version: 2,
        wrappingSalt: randomBytes(32),
        encryptionPublicKey: randomBytes(32),
        encryptionPrivateKeyNonce: randomBytes(24),
        encryptedEncryptionPrivateKey: randomBytes(48),
        signingPublicKey: key.publicKey,
        signingSeedNonce: randomBytes(24),
        encryptedSigningSeed: randomBytes(48),
        kemPublicKey: randomBytes(1184),
        kemSeedNonce: randomBytes(24),
        encryptedKemSeed: randomBytes(80),
        mlDsaPublicKey: randomBytes(1952),
        mlDsaSeedNonce: randomBytes(24),
        encryptedMlDsaSeed: randomBytes(48),
        keysSignature: randomBytes(3373),
        ...overrides,
    });
    const signer = { ...key, userId };
    testSigners.set(userId, signer);
    return signer;
}

/* The lattice key an account signs with here once it is on version 3. */
export const latticeOf = (userId: string) =>
    ml_dsa87.keygen(createHash('sha256').update(`lattice:${userId}`).digest());
/*
 * Moves an account createTestIdentity gave its keys to the larger ones, as the upgrade does
 * (docs/identity-v3-design.md 2): the same signing key, a lattice key it signs with, the old identity in the history, and a link
 * beside it that only has the length of one.
 */
export const onVersion3 = (userId: string) =>
    nextIdentity(userId, 8000, { mlDsaPublicKey: Buffer.from(latticeOf(userId).publicKey) });
/* And replaces those by hand, signing key and all, with the longer link that takes. */
export const replacedVersion3 = (userId: string) =>
    nextIdentity(userId, 9382, { signingPublicKey: randomBytes(32) });
/* The same by hand on version 2, which its person stays on. */
export const replacedVersion2 = (userId: string) =>
    nextIdentity(userId, 3373, { signingPublicKey: randomBytes(32) }, 2);
async function nextIdentity(
    userId: string,
    linkBytes: number,
    signing: { signingPublicKey?: Buffer; mlDsaPublicKey?: Buffer } = {},
    version: 2 | 3 = 3,
) {
    const [old] = await db
        .select()
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    const next = {
        encryptionPublicKey: randomBytes(32),
        kemPublicKey: randomBytes(version === 3 ? 1568 : 1184),
        mlDsaPublicKey: randomBytes(version === 3 ? 2592 : 1952),
    };
    await db.insert(accountIdentityHistory).values({
        ...old!,
        replacedByKeyVersion: old!.keyVersion + 1,
        newEncryptionPublicKey: next.encryptionPublicKey,
        newSigningPublicKey: signing.signingPublicKey ?? old!.signingPublicKey,
        newKemPublicKey: next.kemPublicKey,
        newMlDsaPublicKey: signing.mlDsaPublicKey ?? next.mlDsaPublicKey,
        successionSignature: randomBytes(linkBytes),
    });
    await db
        .update(accountIdentities)
        .set({
            ...next,
            ...signing,
            version,
            keyVersion: old!.keyVersion + 1,
            keysSignature: randomBytes(version === 3 ? 4691 : 3373),
            kemSignature: null,
        })
        .where(eq(accountIdentities.userId, userId));
}

/*
 * Stores an identity whose public halves are real: the keys and keys
 * statement a client made (the group testkit's `person(n, version, { userId })`
 * makes them for a stored account), so the crypto core's checks hold over what
 * the server serves. The private halves are random bytes of the right length;
 * nothing here opens them.
 */
export async function storeTestIdentity(
    userId: string,
    served: {
        keyVersion: number;
        encryptionPublicKey: string;
        signingPublicKey: string;
        mlDsaPublicKey: string;
        kemPublicKey: string;
        keysSignature: string;
    },
) {
    const b = (value: string) => Buffer.from(value, 'base64url');
    await db.insert(accountIdentities).values({
        userId,
        // The larger keys are version 3's.
        version: b(served.kemPublicKey).length === 1568 ? 3 : 2,
        keyVersion: served.keyVersion,
        wrappingSalt: randomBytes(32),
        encryptionPublicKey: b(served.encryptionPublicKey),
        encryptionPrivateKeyNonce: randomBytes(24),
        encryptedEncryptionPrivateKey: randomBytes(48),
        signingPublicKey: b(served.signingPublicKey),
        signingSeedNonce: randomBytes(24),
        encryptedSigningSeed: randomBytes(48),
        kemPublicKey: b(served.kemPublicKey),
        kemSeedNonce: randomBytes(24),
        encryptedKemSeed: randomBytes(80),
        mlDsaPublicKey: b(served.mlDsaPublicKey),
        mlDsaSeedNonce: randomBytes(24),
        encryptedMlDsaSeed: randomBytes(48),
        keysSignature: b(served.keysSignature),
    });
}

/* The person's keys replaced by `next`, vouched for by `link`'s signatures, as POST /identity/succession leaves it. */
export async function replaceTestIdentity(
    userId: string,
    next: Parameters<typeof storeTestIdentity>[1],
    link: { signature: string; consent?: string },
) {
    const b = (value: string) => Buffer.from(value, 'base64url');
    const [current] = await db
        .select()
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    await db.insert(accountIdentityHistory).values({
        ...current!,
        replacedByKeyVersion: next.keyVersion,
        newEncryptionPublicKey: b(next.encryptionPublicKey),
        newSigningPublicKey: b(next.signingPublicKey),
        newKemPublicKey: b(next.kemPublicKey),
        newMlDsaPublicKey: b(next.mlDsaPublicKey),
        successionSignature: b(link.signature),
        ...(link.consent ? { successionConsent: b(link.consent) } : {}),
    });
    await db.delete(accountIdentities).where(eq(accountIdentities.userId, userId));
    await storeTestIdentity(userId, next);
}

/* The person's keys made anew after a reset, with nothing kept of the ones before. */
export async function resetTestIdentity(
    userId: string,
    next: Parameters<typeof storeTestIdentity>[1],
) {
    await db.delete(accountIdentityHistory).where(eq(accountIdentityHistory.userId, userId));
    await db.delete(accountIdentities).where(eq(accountIdentities.userId, userId));
    await storeTestIdentity(userId, next);
}

/*
 * A family's rows as the group domain leaves them, written directly: the group
 * (no rosters: nothing here reads them), its organizer and members as active
 * memberships, and its areas with their own storage rows. For billing and
 * quota tests, which never check a statement. `pooled` adds the empty pool a
 * group created with billing on has.
 */
export async function createTestFamily(input: {
    organizerId: string;
    members?: { userId: string; roles?: GroupRole[] }[];
    areas?: number;
    pooled?: boolean;
    areaQuotaBytes?: bigint;
    /* The ids a client made it with, whose worker has its real keys; its one area is that client's. */
    made?: { groupId: string; idSeed: string; area: { id: string; idSeed: string } };
}) {
    const { made } = input;
    const id = made?.groupId ?? randomUUID();
    const seed = () => randomBytes(16).toString('base64url');
    await db.insert(groups).values({
        id,
        idSeed: made?.idSeed ?? seed(),
        kind: 'family',
        name: 'The Family',
        creatorUserId: input.organizerId,
        firstEd25519PublicKey: randomBytes(32),
        firstMlDsaPublicKey: randomBytes(1952),
        rosterVersion: 1,
        rosterDigest: randomBytes(32),
        groupKeyVersion: 1,
    });
    const now = new Date();
    await db.insert(groupMemberships).values([
        {
            groupId: id,
            groupKind: 'family' as const,
            userId: input.organizerId,
            state: 'active',
            roles: ['billing', 'guardian', 'members'],
            admittedAt: now,
        },
        ...(input.members ?? []).map((member) => ({
            groupId: id,
            groupKind: 'family' as const,
            userId: member.userId,
            state: 'active' as const,
            roles: member.roles ?? [],
            admittedAt: now,
        })),
    ]);
    const areaIds: string[] = [];
    for (let index = 0; index < (input.areas ?? 1); index++) {
        const [area] = await db
            .insert(workspaces)
            .values({
                ownerKind: 'group',
                groupId: id,
                areaKind: 'shared',
                idSeed: made?.area.idSeed ?? seed(),
                ...(made ? { id: made.area.id } : {}),
            })
            .returning({ id: workspaces.id });
        await db.insert(workspaceStorage).values({
            workspaceId: area!.id,
            baseQuotaBytes: input.areaQuotaBytes ?? (input.pooled ? 0n : 10n * 1_073_741_824n),
        });
        areaIds.push(area!.id);
    }
    if (input.pooled) await db.insert(groupStorage).values({ groupId: id, quotaBytes: 0n });
    return { groupId: id, areaIds };
}

/*
 * A share or link in a family folder as a server before the family-sharing
 * refusal could have stored it (docs/groups-server.md 8): written directly,
 * since the repository makes neither there any more. For what departures,
 * revocations and rotations still do with such rows.
 */
/* What a server before records stored: the row without the record a family share now carries. */
function withoutRecord<T extends { record?: unknown }>(input: T): Omit<T, 'record'> {
    const columns = { ...input };
    delete columns.record;
    return columns;
}
export async function insertLegacyShare(input: CreateShare) {
    const [row] = await db.insert(driveShares).values(withoutRecord(input)).returning();
    return row!;
}
export async function insertLegacyLink(input: CreateLink) {
    const [row] = await db.insert(driveLinks).values(withoutRecord(input)).returning();
    return row!;
}

/* Someone in a test family: accepted (waiting to be let in), active or left, with roles. */
export async function setTestMember(input: {
    groupId: string;
    userId: string;
    state: 'accepted' | 'active' | 'left';
    roles?: GroupRole[];
}) {
    const now = new Date();
    const values = {
        state: input.state,
        roles: input.roles ?? [],
        acceptedAt: now,
        admittedAt: input.state === 'accepted' ? null : now,
        leftAt: input.state === 'left' ? now : null,
    };
    await db
        .insert(groupMemberships)
        .values({ groupId: input.groupId, groupKind: 'family', userId: input.userId, ...values })
        .onConflictDoUpdate({
            target: [groupMemberships.groupId, groupMemberships.userId],
            set: values,
        });
    if (input.state === 'left')
        await db.transaction((tx) => keepFamilySpace(tx, input.groupId, input.userId));
}

/* What a workspace holds, as finished uploads leave it. */
export async function setTestUsedBytes(workspaceId: string, usedBytes: bigint, files?: bigint) {
    await db
        .update(workspaceStorage)
        // `files`: of these, what isn't earlier versions, as if every file had just been counted.
        .set({
            usedBytes,
            ...(files !== undefined && { presentBytes: files, countedAt: new Date() }),
        })
        .where(eq(workspaceStorage.workspaceId, workspaceId));
}

/* An operator, as the role is granted by hand (bun run admin). */
export async function setTestAdmin(userId: string) {
    await db.update(users).set({ role: 'admin' }).where(eq(users.id, userId));
}

/* A workspace's key epoch counter as stored, past every route: what a grantee must not learn. */
export async function testKeyEpochSeq(workspaceId: string) {
    const [row] = await db
        .select({ seq: workspaces.keyEpochSeq })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    return row!.seq;
}

/* An account deleted outright, as deleteAccount leaves the rows that point at it. */
export async function deleteTestAccount(userId: string) {
    await db.delete(users).where(eq(users.id, userId));
}

/* How many of this database's sessions wait for a lock. */
export async function lockWaits() {
    const { rows } = await db.execute<{ waiting: number }>(
        sql`select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
    );
    return rows[0]!.waiting;
}

/*
 * `work` run while another connection holds the one row `lock` takes (`select … for update`), then
 * `between` once it waits there, then the row let go: what it asks after the wait is asked later
 * than `between`, and its transaction began before it. Other work that `between` starts may still get the
 * row before `work` does: to have it come after, hold a row that `work` takes later, and wait for both.
 */
export async function behindRow<T>(
    lock: { text: string; values: unknown[] },
    work: () => Promise<T>,
    between: (held: ReturnType<typeof lockObserver>) => Promise<unknown>,
) {
    const observer = lockObserver();
    try {
        await observer.query('begin');
        await observer.query(lock.text, lock.values);
        const done = work();
        // Settled early, it never waited: said below rather than as an unhandled rejection.
        done.catch(() => {});
        for (let tries = 0; ; tries++) {
            if ((await lockWaits()) > 0) break;
            if (tries > 500) throw new Error('the work never waited for the row');
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await between(observer);
        await observer.query('commit');
        return await done;
    } finally {
        await observer.query('rollback').catch(() => {});
        await observer.end();
    }
}

/*
 * A copy to the replica that begins just as `remove` deletes its object, each going first once: the
 * other waits on its uncommitted row. Gives back what the outbox then says of a copy.
 */
export async function copyRacesDeletion(
    first: 'copy' | 'deletion',
    objectId: string,
    remove: () => Promise<unknown>,
    beginCopy: (objectId: string) => Promise<boolean>,
) {
    if (first === 'copy')
        await behindRow(
            {
                text: 'update drive_objects set copy_begun = true where id = $1',
                values: [objectId],
            },
            remove,
            async () => {},
        );
    else {
        let begun: Promise<boolean> | undefined;
        await behindRow(
            {
                // The deletion has the object's row by the time it comes to this one.
                text: `insert into drive_object_deletions
                           (object_id, workspace_id, object_key, published)
                       values ($1, $1, 'held', false)`,
                values: [objectId],
            },
            remove,
            async (held) => {
                begun = beginCopy(objectId);
                await held.query('select pg_sleep(0.3)');
                await held.query('rollback');
            },
        );
        if (!(await begun)) throw new Error('the copy was not begun');
    }
    const { rows } = await db.execute<{ copy_begun: boolean | null }>(
        sql`select copy_begun from drive_object_deletions where object_id = ${objectId}`,
    );
    return rows[0]?.copy_begun;
}

/* A link that lets people add files, as its maker's device sends it: sizes right, contents random. */
export function addLinkInput(
    on: { workspaceId: string; nodeId: string; makerUserId: string },
    over: Partial<CreateAddLink> = {},
): CreateAddLink {
    return {
        ...on,
        id: randomUUID(),
        tokenHash: randomBytes(32),
        ...addLinkSeal(),
        spaceLimit: 5n << 30n,
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        ...over,
    };
}
export function addLinkSeal(): AddLinkSeal {
    return {
        salt: randomBytes(16),
        box: randomBytes(SIZES.addFiles.box),
        title: randomBytes(SIZES.addFiles.title),
        makerRecord: randomBytes(SIZES.addFiles.makerRecord),
        passHash: randomBytes(32),
        hasPassword: true,
    };
}
/* A file as a visitor sends it, its sealed parts random bytes of the right length. */
export function sentFileInput(
    link: Pick<CreateAddLink, 'id' | 'workspaceId' | 'tokenHash'>,
    over: Partial<BeginSentFile> & { size?: bigint; visitId?: string; generation?: number } = {},
): BeginSentFile & { box: SentFileBox } {
    const { size = 1_048_576n, visitId = randomUUID(), generation = 1, ...rest } = over;
    const objectId = randomUUID();
    return {
        visit: { linkId: link.id, tokenHash: link.tokenHash, generation, visitId },
        id: randomUUID(),
        box: { keyEnvelope: randomBytes(SIZES.addFiles.dropKey), body: randomBytes(296) },
        object: {
            id: objectId,
            objectKey: `ws/${link.workspaceId}/${objectId}`,
            contentSuite: 3,
            chunkSize: 8_388_608,
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: size,
        },
        multipartId: `multipart-${objectId}`,
        expiresAt: new Date(Date.now() + 86_400_000),
        ...rest,
    };
}
/*
 * The columns in which one still holds something: none once it has ended, but which it was, where,
 * whose and when. Read from the row, so a column added later that an ended link keeps shows here.
 */
export async function heldByAddLink(id: string) {
    const [row] = await db.select().from(driveAddLinks).where(eq(driveAddLinks.id, id));
    if (!row) throw new Error('No such link.');
    const { revokedAt } = row;
    const says: Record<string, unknown> = {
        ...row,
        generation: row.generation - 1,
        createdAt: row.createdAt.getTime() - (revokedAt?.getTime() ?? 0),
    };
    for (const kept of ['id', 'workspaceId', 'nodeId', 'makerUserId', 'revokedAt'])
        delete says[kept];
    return Object.keys(says).filter((name) =>
        Array.isArray(says[name]) ? says[name].length : says[name],
    );
}

/* A signature stored as it is, past the check that every write goes through (KeptSignature). */
export const unchecked = (signature: Buffer) => signature as KeptSignature;

/* What the database answers each statement `work` sends it. */
export async function reading(
    each: (answer: { rows: Record<string, any>[] }) => void,
    work: () => Promise<unknown>,
) {
    const query = Object.getOwnPropertyDescriptor(Client.prototype, 'query')!;
    const original = query.value as (this: Client, ...args: unknown[]) => unknown;
    const value = function (this: Client, ...args: unknown[]) {
        // The pool gives a callback, a transaction awaits.
        const then = args.at(-1);
        if (typeof then === 'function')
            args[args.length - 1] = (error: unknown, result?: { rows: Record<string, any>[] }) => {
                if (result) each(result);
                then(error, result);
            };
        const answer = original.apply(this, args);
        if (!(answer instanceof Promise)) return answer;
        return answer.then((result) => {
            each(result);
            return result;
        });
    };
    Object.defineProperty(Client.prototype, 'query', { ...query, value });
    try {
        await work();
    } finally {
        Object.defineProperty(Client.prototype, 'query', query);
    }
}
/* How many statements `work` sends the database. */
export async function statements(work: () => Promise<unknown>) {
    let sent = 0;
    await reading(() => sent++, work);
    return sent;
}
