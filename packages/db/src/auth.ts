import {
    and,
    asc,
    count,
    desc,
    eq,
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    ne,
    or,
    sql,
    type SQL,
} from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { encodeLink, type ServedLink, type UpgradeLink } from '@hushos/crypto/identity-v3';
import {
    keysStatementV3,
    replacementStatement,
    upgradeStatement,
    verifyHybridV3,
    verifyUpgradeSignature,
} from '@hushos/crypto/signatures-v3';
import { SIZES } from '@hushos/crypto/sizes';
import { versionsEnv } from '@hushos/env/versions';
import { db } from './client';
import { isUpgradeLink } from './upgraded';
import { endAddLinks } from './add-links-end';
import { lockWorkspace } from './drive';
import { departAllForDeletion, endLinksIfAlone, endTakeoversOf } from './groups';
import { endAffiliatesOf } from './growth';
import { dropEndedTakeovers, takesOverIn } from './takeovers';
import { uuids } from './kept';
import { ownStorage, poolName, storageFigures } from './pool';
import { besideVersions } from './version-space';
import { pgCode } from './readiness';
import { retireWorkspaceObjects } from './retire-objects';
import { asked, lookAtDrives, settle, type WaitingTold } from './waiting';
import {
    driveAddLinks,
    driveFormerSealers,
    driveLinks,
    driveShares,
    driveUploads,
    folderRegistrations,
    groupMemberships,
    notificationRegistrations,
    personalWorkspaces,
    workspaceKeys,
    workspaceStorage,
    workspaces,
} from './schema';
import {
    REPLACEMENT_SESSION_SECONDS,
    lockSignIn,
    provenDevice,
    rememberedStep,
    returningDevice,
    sessionIsCurrent,
    writeSession,
    type DeviceProof,
    type Tx,
} from './sessions';
import {
    keysStatement,
    successionConsentHolds,
    successionStatement,
    verifyHybrid,
    type SuccessionStatementInput,
} from './signatures';
import { tell, type Telling } from './security-notices';
import {
    PENDING_FACTOR_SECONDS,
    SECURITY_EVENT_DAYS,
    passStepIfOn,
    settleRefusal,
    stepIsOn,
    type StepProof,
    type TwoStepRefusal,
} from './two-step.core';
import {
    affiliateInvitations,
    accountDevices,
    accountEnrollments,
    accountIntents,
    accountRecoveryKeys,
    accountIdentities,
    accountIdentityHistory,
    accountSettingsKeys,
    accountRecoveryAttempts,
    accountKeys,
    authRateLimits,
    opaqueCredentials,
    opaqueLoginAttempts,
    referralCodes,
    referrals,
    removedSessionTokens,
    serverSecrets,
    accountSecurityEvents,
    sessions,
    twoStepAttempts,
    twoStepDeviceRequests,
    twoStepFactors,
    twoStepKeyRegistrations,
    userSettings,
    users,
    type DeviceKind,
} from './schema';

export {
    consumeRateLimit,
    rateLimitEndsAt,
    rateLimitHasRoom,
    releaseRateLimit,
    reserveRateLimit,
} from './rate-limits';
export { consumeDeviceNotice } from './security-notices';

const userFields = { id: users.id, name: users.name, email: users.email, role: users.role };
// For writers that touch enrollments by email; never returned to a client.
const userFieldsWithEmailKey = { ...userFields, normalizedEmail: users.normalizedEmail };

export async function createEnrollment(input: typeof accountEnrollments.$inferInsert) {
    await db.insert(accountEnrollments).values(input);
}

export async function removeEnrollment(verificationTokenHash: Buffer) {
    await db
        .delete(accountEnrollments)
        .where(eq(accountEnrollments.verificationTokenHash, verificationTokenHash));
}

export async function verifyEnrollment(
    verificationTokenHash: Buffer,
    enrollmentTokenHash: Buffer,
    expiresAt: Date,
) {
    const [enrollment] = await db
        .update(accountEnrollments)
        .set({
            verificationTokenHash: null,
            enrollmentTokenHash,
            verifiedAt: new Date(),
            expiresAt,
        })
        .where(
            and(
                eq(accountEnrollments.verificationTokenHash, verificationTokenHash),
                isNull(accountEnrollments.verifiedAt),
                gt(accountEnrollments.expiresAt, new Date()),
            ),
        )
        .returning({
            id: accountEnrollments.id,
            email: accountEnrollments.email,
            purpose: accountEnrollments.purpose,
        });
    return enrollment ?? null;
}

/*
 * The code typed in the tab that asked. One statement, so of two that carry the right code one
 * is taken. It spends the link too. An opened link does not stop it: a mail scanner may have
 * opened that one, and the enrollment token it was given is replaced here. `used`: this
 * handle's code was already taken, which only whoever took it can learn.
 */
export async function verifyEnrollmentCode(input: {
    codeHandleHash: Buffer;
    codeHash: Buffer;
    enrollmentTokenHash: Buffer;
    expiresAt: Date;
}) {
    const [enrollment] = await db
        .update(accountEnrollments)
        .set({
            verificationTokenHash: null,
            codeHash: null,
            enrollmentTokenHash: input.enrollmentTokenHash,
            verifiedAt: new Date(),
            expiresAt: input.expiresAt,
        })
        .where(
            and(
                eq(accountEnrollments.codeHandleHash, input.codeHandleHash),
                eq(accountEnrollments.codeHash, input.codeHash),
                eq(accountEnrollments.purpose, 'register'),
                gt(accountEnrollments.expiresAt, new Date()),
            ),
        )
        .returning({
            id: accountEnrollments.id,
            email: accountEnrollments.email,
            purpose: accountEnrollments.purpose,
        });
    if (enrollment) return { status: 'verified' as const, enrollment };
    const [used] = await db
        .select({ id: accountEnrollments.id })
        .from(accountEnrollments)
        .where(
            and(
                eq(accountEnrollments.codeHandleHash, input.codeHandleHash),
                isNull(accountEnrollments.codeHash),
            ),
        );
    return used ? { status: 'used' as const } : { status: 'wrong' as const };
}

export async function getEnrollment(enrollmentTokenHash: Buffer) {
    const [enrollment] = await db
        .select()
        .from(accountEnrollments)
        .where(
            and(
                eq(accountEnrollments.enrollmentTokenHash, enrollmentTokenHash),
                isNotNull(accountEnrollments.verifiedAt),
                gt(accountEnrollments.expiresAt, new Date()),
            ),
        );
    return enrollment ?? null;
}

/*
 * Notes the seal key's id of the server that starts a sign-up. An enrollment is started as often
 * as its tabs ask: once servers with two setups have, which of them made the record is unknown,
 * and the id stays empty.
 */
export async function noteRegistrationStart(enrollmentId: string, sealKeyId: Buffer) {
    await db
        .update(accountEnrollments)
        .set({
            sealKeyId: sql`case when coalesce(${accountEnrollments.sealKeyId}, ${sealKeyId}) = ${sealKeyId} then ${sealKeyId} else ''::bytea end`,
        })
        .where(eq(accountEnrollments.id, enrollmentId));
}

export async function registerAccount(input: {
    enrollmentTokenHash: Buffer;
    initialQuotaBytes: bigint;
    name: string;
    registrationRecord: string;
    profileVersion: number;
    serverSetupId: string;
    identity: Omit<typeof accountIdentities.$inferInsert, 'userId'>;
    recovery: Omit<typeof accountRecoveryKeys.$inferInsert, 'userId'>;
    workspace: WorkspaceGrantInput;
    envelope: Pick<
        typeof accountKeys.$inferInsert,
        'envelopeVersion' | 'wrappingSalt' | 'wrappingNonce' | 'encryptedKey'
    >;
}) {
    return db.transaction(async (tx) => {
        const [enrollment] = await tx
            .select()
            .from(accountEnrollments)
            .where(
                and(
                    eq(accountEnrollments.enrollmentTokenHash, input.enrollmentTokenHash),
                    isNotNull(accountEnrollments.verifiedAt),
                    gt(accountEnrollments.expiresAt, new Date()),
                ),
            )
            .for('update');
        if (!enrollment?.verifiedAt || enrollment.purpose !== 'register')
            return { status: 'expired' as const };

        const [user] = await tx
            .insert(users)
            .values({
                id: enrollment.id,
                name: input.name,
                email: enrollment.email,
                normalizedEmail: enrollment.normalizedEmail,
                emailVerifiedAt: enrollment.verifiedAt,
            })
            .onConflictDoNothing({ target: users.normalizedEmail })
            .returning(userFields);
        if (!user) return { status: 'exists' as const };
        if (enrollment.intent && (enrollment.intent.plan || enrollment.intent.referral))
            await tx.insert(accountIntents).values({
                userId: user.id,
                planProductId: enrollment.intent.plan ?? null,
                currency: enrollment.intent.currency ?? null,
                people: enrollment.intent.people ?? null,
                referralCode: enrollment.intent.referral ?? null,
                source: enrollment.intent.source ?? null,
            });

        // The client chose the workspace id because its grant is bound to it.
        const [workspace] = await tx
            .insert(workspaces)
            .values({ id: input.workspace.id, ownerKind: 'personal' })
            .onConflictDoNothing()
            .returning({ id: workspaces.id });
        if (!workspace) throw new Error('Could not create workspace.');
        await tx.insert(personalWorkspaces).values({ userId: user.id, workspaceId: workspace.id });
        await tx
            .insert(workspaceStorage)
            .values({ workspaceId: workspace.id, baseQuotaBytes: input.initialQuotaBytes });
        await tx
            .insert(workspaceKeys)
            .values({ ...input.workspace.grant, workspaceId: workspace.id, userId: user.id });
        await tx.insert(opaqueCredentials).values({
            userId: user.id,
            registrationRecord: input.registrationRecord,
            profileVersion: input.profileVersion,
            serverSetupId: input.serverSetupId,
        });
        await tx.insert(accountKeys).values({ ...input.envelope, userId: user.id });
        await tx.insert(accountRecoveryKeys).values({ ...input.recovery, userId: user.id });
        await tx.insert(accountIdentities).values({ ...input.identity, userId: user.id });
        await tx.delete(accountEnrollments).where(eq(accountEnrollments.id, enrollment.id));
        return { status: 'created' as const, user };
    });
}

export async function getAccountKeyVersion(userId: string) {
    const [row] = await db
        .select({ keyVersion: accountKeys.keyVersion })
        .from(accountKeys)
        .where(eq(accountKeys.userId, userId));
    return row?.keyVersion ?? null;
}

/* A secret the server keeps for itself, as stored, or null when it was never made. Never makes one. */
export async function getServerSecret(name: string) {
    const [row] = await db
        .select({ value: serverSecrets.value })
        .from(serverSecrets)
        .where(eq(serverSecrets.name, name));
    return row?.value ?? null;
}

/*
 * A secret the server keeps for itself, made once: the first caller's value is
 * the one everyone reads afterwards, however many processes start at once, and
 * a value already there is never replaced.
 */
export async function ensureServerSecret(name: string, generate: () => Promise<string> | string) {
    const [existing] = await db
        .select({ value: serverSecrets.value })
        .from(serverSecrets)
        .where(eq(serverSecrets.name, name));
    if (existing) return existing.value;
    await db
        .insert(serverSecrets)
        .values({ name, value: await generate() })
        .onConflictDoNothing({ target: serverSecrets.name });
    const [row] = await db
        .select({ value: serverSecrets.value })
        .from(serverSecrets)
        .where(eq(serverSecrets.name, name));
    if (!row) throw new Error(`The server secret "${name}" could not be stored.`);
    return row.value;
}

export async function hasCredentialsOutside(profileVersion: number, serverSetupId: string) {
    const [row] = await db
        .select({ userId: opaqueCredentials.userId })
        .from(opaqueCredentials)
        .where(
            or(
                ne(opaqueCredentials.profileVersion, profileVersion),
                ne(opaqueCredentials.serverSetupId, serverSetupId),
            ),
        )
        .limit(1);
    return row !== undefined;
}

/*
 * Whether an account uses the address. Sign-up and recovery ask before minting a link, so
 * neither sends one that could only fail at the end; a suspended account still counts.
 */
export async function accountExists(normalizedEmail: string) {
    const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.normalizedEmail, normalizedEmail))
        .limit(1);
    return row !== undefined;
}

export async function findCredential(normalizedEmail: string) {
    const [credential] = await db
        .select({
            userId: users.id,
            registrationRecord: opaqueCredentials.registrationRecord,
            version: opaqueCredentials.version,
            profileVersion: opaqueCredentials.profileVersion,
            serverSetupId: opaqueCredentials.serverSetupId,
        })
        .from(users)
        .innerJoin(opaqueCredentials, eq(users.id, opaqueCredentials.userId))
        .where(eq(users.normalizedEmail, normalizedEmail));
    return credential ?? null;
}

export async function createLoginAttempt(input: typeof opaqueLoginAttempts.$inferInsert) {
    await db.insert(opaqueLoginAttempts).values(input);
}

// Commit consumption before protocol verification so a failed finish cannot replay.
export async function consumeLoginAttempt(tokenHash: Buffer) {
    const [attempt] = await db
        .delete(opaqueLoginAttempts)
        .where(eq(opaqueLoginAttempts.tokenHash, tokenHash))
        .returning();
    return attempt ?? null;
}

export { DEVICE_ENROLMENT_SECONDS, type CreatedDevice } from './sessions';
/* How long a removed device's session tokens are remembered, so it learns it was removed. */
export const REMOVED_TOKEN_SECONDS = 7 * 24 * 60 * 60;
/* A keyed device with no session for this long is revoked; a revoked row this old is deleted. */
export const DEVICE_IDLE_DAYS = 90;
export const DEVICE_REVOKED_DAYS = 90;

/*
 * Opens a session, on a device. In one transaction under the account's lock:
 * - a device that proves it holds its key (`device`, a signature over this
 *   attempt) comes back to its own row, keeping how it was approved;
 * - otherwise the browser's previous session, if it is this account's and its
 *   device never got a key, lends its device: holding the cookie is the proof;
 * - otherwise a new device, `enrolment` when the account is fresh and has none,
 *   `password` in every other case.
 * A bad or revoked proof never fails the sign-in; it just makes a new device.
 * The device's other session, if any, ends: one live session per device.
 *
 * An account that has the second step on (docs/two-step-design.md 4) gets a
 * session here only when the sign-in is exempt: the browser's previous session
 * is live, on the same device, and passed the step less than 30 days ago. The
 * new session inherits that moment and does not extend it. Every other sign-in
 * is answered `{ twoStep: true }` with nothing written, and must pass the step
 * (`twoStepRepository.openSteppedSession`). The check is made under the lock,
 * so a method confirmed while this waited counts. The stamp is never the
 * caller's to give, and the trigger `sessions_two_step_guard` stands behind
 * this check.
 */
export async function createSession(input: {
    userId: string;
    credentialVersion: number;
    tokenHash: Buffer;
    previousTokenHash: Buffer | null;
    expiresAt: Date;
    device?: DeviceProof;
}) {
    return db.transaction(async (tx) => {
        const account = await lockSignIn(tx, input.userId, input.credentialVersion);
        if (!account) return null;
        if (account.suspended) return { suspended: true as const };
        const device = await returningDevice(tx, {
            userId: account.user.id,
            provenDeviceId: await provenDevice(tx, account.user.id, input.device),
            previousTokenHash: input.previousTokenHash,
        });
        let twoStepAt: Date | null = null;
        if (await stepIsOn(tx, account.user.id)) {
            // A new device has no session that could have passed the step.
            twoStepAt = device
                ? await rememberedStep(tx, {
                      userId: account.user.id,
                      credentialVersion: input.credentialVersion,
                      previousTokenHash: input.previousTokenHash,
                      deviceId: device.id,
                  })
                : null;
            if (!twoStepAt) return { twoStep: true as const };
        }
        const written = await writeSession(tx, {
            user: account.user,
            credentialVersion: input.credentialVersion,
            tokenHash: input.tokenHash,
            previousTokenHash: input.previousTokenHash,
            expiresAt: input.expiresAt,
            device,
            twoStepAt,
        });
        const { createdAt: _createdAt, ...user } = account.user;
        return { user, key: account.key, device: written };
    });
}

/*
 * The session behind a token, with its device, or null. Only a session on a
 * device that is approved and not revoked resolves: removing a device ends its
 * sessions in the same step, and this join is the second line. A session
 * without a device (written by a container of the previous release during a
 * rolling update) does not resolve either; that person signs in again.
 */
export async function getSession(
    tokenHash: Buffer,
    lifetime: { idleSeconds: number; maxSeconds: number },
    /* `touch: false` reads without counting as use: the deadline and last-seen times stay. */
    options: { touch?: boolean } = {},
) {
    const now = new Date();
    const absoluteCutoff = new Date(now.getTime() - lifetime.maxSeconds * 1000);
    const [result] = await db
        .select({
            user: { ...userFields, credentialVersion: sessions.credentialVersion },
            sessionId: sessions.id,
            createdAt: sessions.createdAt,
            deviceId: accountDevices.id,
            deviceKind: accountDevices.kind,
        })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .innerJoin(
            opaqueCredentials,
            and(
                eq(opaqueCredentials.userId, users.id),
                eq(opaqueCredentials.version, sessions.credentialVersion),
            ),
        )
        .innerJoin(
            accountDevices,
            and(
                eq(accountDevices.id, sessions.deviceId),
                eq(accountDevices.userId, sessions.userId),
                isNull(accountDevices.revokedAt),
                isNotNull(accountDevices.approvedAt),
            ),
        )
        .where(
            and(
                eq(sessions.tokenHash, tokenHash),
                gt(sessions.expiresAt, now),
                gt(sessions.createdAt, absoluteCutoff),
                isNull(users.suspendedAt),
            ),
        );
    if (!result) return null;
    if (options.touch === false)
        return {
            user: result.user,
            device: { id: result.deviceId, registered: result.deviceKind !== null },
        };
    // Slide the idle deadline on activity, at most every five minutes, never past the cap; the
    // device's last-seen moves with its own session, and only then. A replacement session
    // (`changeAccountSecurity`) is never slid: it is written to end within
    // REPLACEMENT_SESSION_SECONDS of its creation, which is how it is told apart here, and
    // being used must not turn its ten minutes into an ordinary session's days.
    const absoluteExpiry = new Date(result.createdAt.getTime() + lifetime.maxSeconds * 1000);
    const idleExpiry = new Date(now.getTime() + lifetime.idleSeconds * 1000);
    const expiresAt = idleExpiry < absoluteExpiry ? idleExpiry : absoluteExpiry;
    const throttle = new Date(now.getTime() - 5 * 60_000);
    await db.execute(sql`
        with touched as (
            update ${sessions}
            set last_seen_at = ${now},
                expires_at = case
                    when ${sessions.expiresAt} <= ${sessions.createdAt} + make_interval(secs => ${REPLACEMENT_SESSION_SECONDS})
                    then ${sessions.expiresAt}
                    else ${expiresAt}
                end
            where ${sessions.id} = ${result.sessionId}
              and (${sessions.lastSeenAt} is null or ${sessions.lastSeenAt} < ${throttle})
            returning ${sessions.deviceId} as device_id
        )
        update ${accountDevices} set last_seen_at = ${now}
        where ${accountDevices.id} in (select device_id from touched)
    `);
    return {
        user: result.user,
        device: { id: result.deviceId, registered: result.deviceKind !== null },
    };
}

export async function getSessionUser(
    tokenHash: Buffer,
    lifetime: { idleSeconds: number; maxSeconds: number },
) {
    return (await getSession(tokenHash, lifetime))?.user ?? null;
}

/* Whether this token's session ended because its device was removed, in the last week. */
export async function wasRemoved(tokenHash: Buffer) {
    const [row] = await db
        .select({ tokenHash: removedSessionTokens.tokenHash })
        .from(removedSessionTokens)
        .where(
            and(
                eq(removedSessionTokens.tokenHash, tokenHash),
                gt(removedSessionTokens.expiresAt, new Date()),
            ),
        );
    return row !== undefined;
}

export async function updateUserName(userId: string, name: string) {
    const [user] = await db
        .update(users)
        .set({ name, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning(userFields);
    return user ?? null;
}

/*
 * Signing out: the session's device is revoked with every session it has, so a
 * shared computer keeps nothing tied to the account. A session without a device
 * (the previous release's) just ends.
 */
export async function signOutDevice(tokenHash: Buffer) {
    await db.transaction(async (tx) => {
        const [session] = await tx
            .select({ userId: sessions.userId, deviceId: sessions.deviceId })
            .from(sessions)
            .where(eq(sessions.tokenHash, tokenHash));
        if (!session) return;
        await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, session.userId))
            .for('update');
        if (session.deviceId) {
            await tx
                .update(accountDevices)
                .set({ revokedAt: new Date() })
                .where(
                    and(eq(accountDevices.id, session.deviceId), isNull(accountDevices.revokedAt)),
                );
            await tx.delete(sessions).where(eq(sessions.deviceId, session.deviceId));
            // Signed out, the device gets no more pushes.
            await endPushes(tx, (table) => eq(table.deviceId, session.deviceId!));
        }
        await tx.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
    });
}

/* ------------------------------------------------------------------------- */
/* Devices                                                                    */
/* ------------------------------------------------------------------------- */

const deviceFields = {
    id: accountDevices.id,
    kind: accountDevices.kind,
    name: accountDevices.name,
    approvedBy: accountDevices.approvedBy,
    approvedByDeviceId: accountDevices.approvedByDeviceId,
    createdAt: accountDevices.createdAt,
    lastSeenAt: accountDevices.lastSeenAt,
};

/*
 * The account's devices that are not revoked, whether each has a live session,
 * and which one is asking: that one first, then the most recently seen. Only
 * this account's rows, ever.
 */
export async function listDevices(userId: string, currentDeviceId: string) {
    const rows = await db
        .select({
            ...deviceFields,
            // Written out in full: inside a select's field list, column references render unqualified.
            signedIn: sql<boolean>`exists (select 1 from "sessions" as "live" join "opaque_credentials" as "credential" on "credential"."user_id" = "live"."user_id" and "credential"."version" = "live"."credential_version" where "live"."device_id" = "account_devices"."id" and "live"."expires_at" > now())`,
        })
        .from(accountDevices)
        .where(and(eq(accountDevices.userId, userId), isNull(accountDevices.revokedAt)))
        // By the hour the list shows, then by id: the exact order would say which was used last.
        .orderBy(
            desc(sql`date_trunc('hour', ${accountDevices.lastSeenAt})`),
            asc(accountDevices.id),
        );
    const devices = rows.map((row) => ({
        ...row,
        signedIn: Boolean(row.signedIn),
        current: row.id === currentDeviceId,
    }));
    return [...devices.filter((d) => d.current), ...devices.filter((d) => !d.current)];
}

export type RegisterDeviceResult =
    | { status: 'ok'; device: Awaited<ReturnType<typeof listDevices>>[number] }
    | { status: 'session' | 'registered' | 'key-in-use' };

/*
 * The session's own device describes itself: its kind, its name and, when the
 * client could make one, its signing key. Once: a device that already
 * described itself is refused, so a key is set exactly once and only on the
 * device the session belongs to.
 */
export async function registerDevice(input: {
    sessionTokenHash: Buffer;
    kind: DeviceKind;
    name: string;
    signingPublicKey: Buffer | null;
}): Promise<RegisterDeviceResult> {
    return db.transaction(async (tx) => {
        const [session] = await tx
            .select({ userId: sessions.userId, deviceId: sessions.deviceId })
            .from(sessions)
            .where(
                and(
                    eq(sessions.tokenHash, input.sessionTokenHash),
                    gt(sessions.expiresAt, new Date()),
                ),
            );
        if (!session?.deviceId) return { status: 'session' };
        const [device] = await tx
            .select({ kind: accountDevices.kind, revokedAt: accountDevices.revokedAt })
            .from(accountDevices)
            .where(
                and(
                    eq(accountDevices.id, session.deviceId),
                    eq(accountDevices.userId, session.userId),
                ),
            )
            .for('update');
        if (!device || device.revokedAt) return { status: 'session' };
        if (device.kind !== null) return { status: 'registered' };
        if (input.signingPublicKey) {
            const [taken] = await tx
                .select({ id: accountDevices.id })
                .from(accountDevices)
                .where(
                    and(
                        eq(accountDevices.userId, session.userId),
                        eq(accountDevices.signingPublicKey, input.signingPublicKey),
                    ),
                );
            if (taken) return { status: 'key-in-use' };
        }
        const now = new Date();
        const [row] = await tx
            .update(accountDevices)
            .set({
                kind: input.kind,
                name: input.name,
                signingPublicKey: input.signingPublicKey,
                lastSeenAt: now,
            })
            .where(eq(accountDevices.id, session.deviceId))
            .returning(deviceFields);
        if (!row) return { status: 'session' };
        return { status: 'ok', device: { ...row, signedIn: true, current: true } };
    });
}

/* Any of the account's devices, renamed from any of them. Another account's, or a revoked one, is missing. */
export async function renameDevice(input: { userId: string; deviceId: string; name: string }) {
    const [row] = await db
        .update(accountDevices)
        .set({ name: input.name })
        .where(
            and(
                eq(accountDevices.id, input.deviceId),
                eq(accountDevices.userId, input.userId),
                isNull(accountDevices.revokedAt),
            ),
        )
        .returning(deviceFields);
    return row ?? null;
}

/*
 * The acting session's device under the account's lock, read after the lock is
 * held: a device removed by a request that ran first has no session left.
 */
async function actingDevice(tx: Tx, userId: string, sessionTokenHash: Buffer) {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
    const [acting] = await tx
        .select({ deviceId: accountDevices.id })
        .from(sessions)
        .innerJoin(accountDevices, eq(accountDevices.id, sessions.deviceId))
        .where(
            and(
                eq(sessions.tokenHash, sessionTokenHash),
                eq(sessions.userId, userId),
                gt(sessions.expiresAt, new Date()),
                isNull(accountDevices.revokedAt),
            ),
        );
    return acting?.deviceId ?? null;
}

/* No more pushes to these devices: neither notices nor word that a Mac's folder changed. */
async function endPushes(
    tx: Tx,
    which: (
        table: typeof notificationRegistrations | typeof folderRegistrations,
    ) => SQL | undefined,
) {
    await tx.delete(notificationRegistrations).where(which(notificationRegistrations));
    await tx.delete(folderRegistrations).where(which(folderRegistrations));
}

/* Ends every session of `deviceIds` and remembers their tokens for a week, so the devices learn why. */
async function endDeviceSessions(tx: Tx, deviceIds: string[]) {
    if (deviceIds.length === 0) return;
    // A removed device gets no more pushes (docs/devices-design.md 5).
    await endPushes(tx, (table) => inArray(table.deviceId, deviceIds));
    const ended = await tx
        .delete(sessions)
        .where(inArray(sessions.deviceId, deviceIds))
        .returning({ tokenHash: sessions.tokenHash });
    if (ended.length === 0) return;
    const expiresAt = new Date(Date.now() + REMOVED_TOKEN_SECONDS * 1000);
    await tx
        .insert(removedSessionTokens)
        .values(ended.map(({ tokenHash }) => ({ tokenHash, expiresAt })))
        .onConflictDoNothing();
}

export type RevokeResult =
    | { status: 'ok'; removed: number }
    | { status: 'session' | 'missing' | 'current' };

/*
 * Removes one of the account's other devices: it is revoked and its sessions
 * end at once. Under the account's lock, so two devices removing each other at
 * the same moment cannot both succeed: the second finds its own device gone.
 * The device asking cannot remove itself (that is signing out).
 */
export async function revokeDevice(input: {
    userId: string;
    deviceId: string;
    sessionTokenHash: Buffer;
}): Promise<RevokeResult> {
    return db.transaction(async (tx) => {
        const acting = await actingDevice(tx, input.userId, input.sessionTokenHash);
        if (!acting) return { status: 'session' };
        if (acting === input.deviceId) return { status: 'current' };
        const [target] = await tx
            .update(accountDevices)
            .set({ revokedAt: new Date() })
            .where(
                and(
                    eq(accountDevices.id, input.deviceId),
                    eq(accountDevices.userId, input.userId),
                    isNull(accountDevices.revokedAt),
                ),
            )
            .returning({ id: accountDevices.id });
        if (!target) return { status: 'missing' };
        await endDeviceSessions(tx, [target.id]);
        return { status: 'ok', removed: 1 };
    });
}

/* Removes every device of the account but the one asking. */
export async function revokeOtherDevices(input: {
    userId: string;
    sessionTokenHash: Buffer;
    /* One other device to leave signed in: the one that approves for this one (two-step design 12). */
    keepDeviceId?: string | null;
}): Promise<RevokeResult> {
    return db.transaction((tx) => revokeOthersIn(tx, input));
}

/*
 * The same inside a change of its own, so both happen or neither: turning two-step sign-in on
 * removes the other devices with it. Refused (`session`) before anything is written.
 */
export async function revokeOthersIn(
    tx: Tx,
    input: { userId: string; sessionTokenHash: Buffer; keepDeviceId?: string | null },
): Promise<{ status: 'ok'; removed: number } | { status: 'session' }> {
    const acting = await actingDevice(tx, input.userId, input.sessionTokenHash);
    if (!acting) return { status: 'session' };
    const revoked = await tx
        .update(accountDevices)
        .set({ revokedAt: new Date() })
        .where(
            and(
                eq(accountDevices.userId, input.userId),
                ne(accountDevices.id, acting),
                input.keepDeviceId ? ne(accountDevices.id, input.keepDeviceId) : undefined,
                isNull(accountDevices.revokedAt),
            ),
        )
        .returning({ id: accountDevices.id });
    await endDeviceSessions(
        tx,
        revoked.map((row) => row.id),
    );
    // Sessions a container of the previous release opened during a rolling update have no
    // device, and that release still accepts them: they end here too, and are told why.
    const deviceless = await tx
        .delete(sessions)
        .where(and(eq(sessions.userId, input.userId), isNull(sessions.deviceId)))
        .returning({ tokenHash: sessions.tokenHash });
    if (deviceless.length > 0) {
        const expiresAt = new Date(Date.now() + REMOVED_TOKEN_SECONDS * 1000);
        await tx
            .insert(removedSessionTokens)
            .values(deviceless.map(({ tokenHash }) => ({ tokenHash, expiresAt })))
            .onConflictDoNothing();
    }
    return { status: 'ok', removed: revoked.length };
}

/*
 * Removes expired rows in bounded batches so a large backlog never holds a lock or
 * a connection for long. Runs from the background worker, never inside a request.
 */
export async function cleanupExpired(options: { batchSize?: number; signal?: AbortSignal } = {}) {
    const batch = Math.max(1, Math.min(options.batchSize ?? 500, 5_000));
    const now = new Date();
    // `passHeld`: rows someone holds are left for the next sweep, never waited for.
    async function sweep(
        table: PgTable,
        key: PgColumn,
        expiresAt: PgColumn,
        { passHeld = false } = {},
    ) {
        let total = 0;
        while (!options.signal?.aborted) {
            const result = await db.execute<never>(
                sql`delete from ${table} where ${key} in (select ${key} from ${table} where ${expiresAt} < ${now} limit ${batch}${passHeld ? sql` for update skip locked` : sql``})`,
            );
            const deleted = result.rowCount ?? 0;
            total += deleted;
            if (deleted < batch) break;
        }
        return total;
    }
    /* `statement` deletes or updates at most `batch` rows per run; repeated until fewer come back. */
    async function repeat(statement: () => ReturnType<typeof db.execute>) {
        let total = 0;
        while (!options.signal?.aborted) {
            const affected = (await statement()).rowCount ?? 0;
            total += affected;
            if (affected < batch) break;
        }
        return total;
    }
    const sessionsSwept = await sweep(sessions, sessions.id, sessions.expiresAt);
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const idleCutoff = new Date(now.getTime() - DEVICE_IDLE_DAYS * 24 * 60 * 60 * 1000);
    const revokedCutoff = new Date(now.getTime() - DEVICE_REVOKED_DAYS * 24 * 60 * 60 * 1000);
    const noSession = sql`not exists (select 1 from ${sessions} where ${sessions.deviceId} = ${accountDevices.id})`;
    const pendingCutoff = new Date(now.getTime() - PENDING_FACTOR_SECONDS * 1000);
    const logCutoff = new Date(now.getTime() - SECURITY_EVENT_DAYS * 24 * 60 * 60 * 1000);
    const requestCutoff = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
    return {
        enrollments: await sweep(
            accountEnrollments,
            accountEnrollments.id,
            accountEnrollments.expiresAt,
        ),
        loginAttempts: await sweep(
            opaqueLoginAttempts,
            opaqueLoginAttempts.tokenHash,
            opaqueLoginAttempts.expiresAt,
        ),
        recoveryAttempts: await sweep(
            accountRecoveryAttempts,
            accountRecoveryAttempts.tokenHash,
            accountRecoveryAttempts.expiresAt,
        ),
        sessions: sessionsSwept,
        // A change that owes notices holds its account's buckets until it commits, more than one
        // of them: waiting here for one while holding another could stop both.
        rateLimits: await sweep(authRateLimits, authRateLimits.keyHash, authRateLimits.expiresAt, {
            passHeld: true,
        }),
        removedTokens: await sweep(
            removedSessionTokens,
            removedSessionTokens.tokenHash,
            removedSessionTokens.expiresAt,
        ),
        stepAttempts: await sweep(
            twoStepAttempts,
            twoStepAttempts.tokenHash,
            twoStepAttempts.expiresAt,
        ),
        keyRegistrations: await sweep(
            twoStepKeyRegistrations,
            twoStepKeyRegistrations.tokenHash,
            twoStepKeyRegistrations.expiresAt,
        ),
        // Requests to approve on another device, two days after they were made: by then no
        // budget counts them. What was left unanswered was counted long before, by the web
        // service at its readiness checks (two-step.approvals.ts, `settleDeviceRequests`).
        deviceRequests: await repeat(() =>
            db.execute(
                sql`delete from ${twoStepDeviceRequests} where ${twoStepDeviceRequests.id} in (select ${twoStepDeviceRequests.id} from ${twoStepDeviceRequests} where ${twoStepDeviceRequests.createdAt} < ${requestCutoff} limit ${batch})`,
            ),
        ),
        // A second-step method nobody confirmed in its ten minutes: its sealed secret goes. The
        // conditions are on the delete itself too: a row confirmed while this waited on it is
        // read again there, and stays.
        pendingFactors: await repeat(() =>
            db.execute(
                sql`delete from ${twoStepFactors} where ${twoStepFactors.confirmedAt} is null and ${twoStepFactors.createdAt} < ${pendingCutoff} and ${twoStepFactors.id} in (select ${twoStepFactors.id} from ${twoStepFactors} where ${twoStepFactors.confirmedAt} is null and ${twoStepFactors.createdAt} < ${pendingCutoff} limit ${batch})`,
            ),
        ),
        // The security log keeps 90 days (docs/two-step-design.md 7).
        securityEvents: await repeat(() =>
            db.execute(
                sql`delete from ${accountSecurityEvents} where ${accountSecurityEvents.id} in (select ${accountSecurityEvents.id} from ${accountSecurityEvents} where ${accountSecurityEvents.createdAt} < ${logCutoff} limit ${batch})`,
            ),
        ),
        // A device without a key and without a session can never come back: neither a
        // signature nor a cookie leads to it any more. A day's grace for one just made.
        keylessDevices: await repeat(() =>
            db.execute(
                sql`delete from ${accountDevices} where ${accountDevices.id} in (select ${accountDevices.id} from ${accountDevices} where ${accountDevices.signingPublicKey} is null and ${accountDevices.createdAt} < ${dayAgo} and ${noSession} limit ${batch})`,
            ),
        ),
        // A keyed device unseen for 90 days with no session is revoked; it signs in as new.
        idleDevices: await repeat(() =>
            db.execute(
                sql`update ${accountDevices} set revoked_at = ${now} where ${accountDevices.id} in (select ${accountDevices.id} from ${accountDevices} where ${accountDevices.revokedAt} is null and ${accountDevices.signingPublicKey} is not null and ${accountDevices.lastSeenAt} < ${idleCutoff} and ${noSession} limit ${batch})`,
            ),
        ),
        // What a server from before `former_sealer_id` leaves, which it doesn't clear when it seals a
        // share anew, nor a deleted maker's note on a link. The conditions are on the updates too: a
        // row changed while one waited on it is read again there.
        staleSealers: await repeat(() =>
            db.execute(
                sql`update ${driveShares} set former_sealer_id = null where ${driveShares.formerSealerId} is not null and ${driveShares.granterUserId} is not null and ${driveShares.id} in (select ${driveShares.id} from ${driveShares} where ${driveShares.formerSealerId} is not null and ${driveShares.granterUserId} is not null limit ${batch})`,
            ),
        ),
        orphanedNotes: await repeat(() =>
            db.execute(
                sql`update ${driveLinks} set note_envelope = null where ${driveLinks.granterUserId} is null and ${driveLinks.noteEnvelope} is not null and ${driveLinks.id} in (select ${driveLinks.id} from ${driveLinks} where ${driveLinks.granterUserId} is null and ${driveLinks.noteEnvelope} is not null limit ${batch})`,
            ),
        ),
        // Kept keys no live share opens under any more (it ended, or was sealed anew) and no record is said
        // to need (`signed`, which the weekly job clears: halves.ts).
        formerSealers: await repeat(() =>
            db.execute(
                sql`delete from ${driveFormerSealers} where ${driveFormerSealers.userId} in (select ${driveFormerSealers.userId} from ${driveFormerSealers} where not ${driveFormerSealers.signed} and not exists (select 1 from ${driveShares} where ${openedByFormer}) limit ${batch})`,
            ),
        ),
        // A stand-in's asking that ended, once the next may begin (docs/groups-design.md 3.7).
        takeovers: await repeat(() => dropEndedTakeovers(batch)),
        affiliateInvitations: await sweep(
            affiliateInvitations,
            affiliateInvitations.id,
            affiliateInvitations.expiresAt,
        ),
        // Revoked rows, with the names they carried, go 90 days after.
        revokedDevices: await repeat(() =>
            db.execute(
                sql`delete from ${accountDevices} where ${accountDevices.id} in (select ${accountDevices.id} from ${accountDevices} where ${accountDevices.revokedAt} < ${revokedCutoff} limit ${batch})`,
            ),
        ),
    };
}

export async function getRecoveryKey(userId: string) {
    const [key] = await db
        .select()
        .from(accountRecoveryKeys)
        .where(eq(accountRecoveryKeys.userId, userId));
    return key ?? null;
}
export async function confirmRecoveryKey(userId: string, recoveryVersion: number) {
    const rows = await db
        .update(accountRecoveryKeys)
        .set({ confirmedAt: new Date() })
        .where(
            and(
                eq(accountRecoveryKeys.userId, userId),
                eq(accountRecoveryKeys.recoveryVersion, recoveryVersion),
            ),
        )
        .returning({ userId: accountRecoveryKeys.userId });
    return rows.length === 1;
}
export async function createRecoveryAttempt(input: typeof accountRecoveryAttempts.$inferInsert) {
    await db.insert(accountRecoveryAttempts).values(input);
}
export async function consumeRecoveryAttempt(tokenHash: Buffer) {
    const [attempt] = await db
        .delete(accountRecoveryAttempts)
        .where(eq(accountRecoveryAttempts.tokenHash, tokenHash))
        .returning();
    return attempt ?? null;
}
export async function resetAccountPassword(input: {
    userId: string;
    enrollmentId: string;
    enrollmentTokenHash: Buffer;
    credentialVersion: number;
    registrationRecord: string;
    profileVersion: number;
    serverSetupId: string;
    envelope: Pick<
        typeof accountKeys.$inferInsert,
        'keyVersion' | 'wrappingSalt' | 'wrappingNonce' | 'encryptedKey'
    > &
        // How `encryptedKey` is stored; left as it is when the caller does not say.
        Partial<Pick<typeof accountKeys.$inferInsert, 'envelopeVersion'>>;
    recovery: Omit<typeof accountRecoveryKeys.$inferInsert, 'userId'>;
    telling?: Telling;
}) {
    return db.transaction(async (tx) => {
        const [row] = await tx
            .select(userFieldsWithEmailKey)
            .from(users)
            .where(eq(users.id, input.userId))
            .for('update');
        if (!row) return null;
        const { normalizedEmail, ...user } = row;
        const [enrollment] = await tx
            .select()
            .from(accountEnrollments)
            .where(
                and(
                    eq(accountEnrollments.id, input.enrollmentId),
                    eq(accountEnrollments.enrollmentTokenHash, input.enrollmentTokenHash),
                    eq(accountEnrollments.purpose, 'recover'),
                    eq(accountEnrollments.normalizedEmail, normalizedEmail),
                    isNotNull(accountEnrollments.verifiedAt),
                    gt(accountEnrollments.expiresAt, new Date()),
                ),
            )
            .for('update');
        if (!enrollment) return null;
        const [credential] = await tx
            .select()
            .from(opaqueCredentials)
            .where(
                and(
                    eq(opaqueCredentials.userId, user.id),
                    eq(opaqueCredentials.version, input.credentialVersion),
                ),
            );
        if (!credential) return null;
        const version = input.credentialVersion + 1;
        await tx
            .update(opaqueCredentials)
            .set({
                registrationRecord: input.registrationRecord,
                version,
                profileVersion: input.profileVersion,
                serverSetupId: input.serverSetupId,
                updatedAt: new Date(),
            })
            .where(eq(opaqueCredentials.userId, user.id));
        await tx
            .update(accountKeys)
            .set({ ...input.envelope, credentialVersion: version, updatedAt: new Date() })
            .where(eq(accountKeys.userId, user.id));
        await tx
            .update(accountRecoveryKeys)
            .set({ ...input.recovery, confirmedAt: null, updatedAt: new Date() })
            .where(eq(accountRecoveryKeys.userId, user.id));
        await tx.delete(sessions).where(eq(sessions.userId, user.id));
        // Every device is signed out, so none is pushed to any more: a notice on the lock
        // screen of a device that was just signed out of the account is what signing out
        // ends. Each asks again when it next signs in.
        await endPushes(tx, (table) => eq(table.userId, user.id));
        await tx.delete(opaqueLoginAttempts).where(eq(opaqueLoginAttempts.userId, user.id));
        await tx.delete(accountRecoveryAttempts).where(eq(accountRecoveryAttempts.userId, user.id));
        await tx
            .delete(accountEnrollments)
            .where(
                and(
                    eq(accountEnrollments.normalizedEmail, normalizedEmail),
                    eq(accountEnrollments.purpose, 'recover'),
                ),
            );
        await tell(tx, input.telling, { userId: user.id, kind: 'password-reset', data: {} });
        return user;
    });
}

/*
 * The account's storage, as its meter and the phones show it: its own
 * allowance, or while its files draw from a family's pool
 * (docs/families-shared-pool.md 3.1) the pool's figures and the family, so a
 * shipped phone shows the numbers uploads are checked against without
 * updating. The same rule Drive's free-space check applies (pool.ts).
 */
export async function getStorageAllowance(userId: string) {
    const [personal] = await db
        .select({ workspaceId: personalWorkspaces.workspaceId })
        .from(personalWorkspaces)
        .where(eq(personalWorkspaces.userId, userId));
    if (!personal) return null;
    // With what the files take without earlier versions, for what a plan or an own allowance has to hold.
    const files = versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED;
    const figures = await storageFigures(db, personal.workspaceId, { lock: false, files });
    if (!figures) return null;
    // As an upload is checked: with earlier versions out of its way, where they make room for it.
    const beside = await besideVersions(db, personal.workspaceId, figures);
    const [free, shownFree] = beside
        ? [beside.free, beside.shown?.free]
        : [figures.free, figures.shown?.free];
    const name = figures.pool ? await poolName(db, figures.pool.groupId) : null;
    const own = figures.pool ? await ownStorage(db, personal.workspaceId, { files }) : null;
    const makeRoom = files ? { versionsMakeRoom: beside !== null } : {};
    const filesBytes = (stored: { files?: bigint }) =>
        stored.files === undefined ? {} : { filesBytes: stored.files.toString() };
    // A pool's exact figures never leave here (they would give away another member's usage):
    // if its name or the person's own row went in the meantime, nothing is answered this time.
    if (figures.pool) {
        if (!figures.shown || name === null || !own) return null;
        // The pool's figures as a member may see them (pool.ts PoolPart): each part in whole
        // GiB, and no reserved bytes, which shipped clients still decode, so the field stays "0".
        // Beside them, the person's own: what their files take, exactly (theirs to know), and
        // the allowance they'd have on their own, for the breakdown and the leave dialog.
        return {
            workspaceId: personal.workspaceId,
            quotaBytes: figures.allowance.toString(),
            usedBytes: figures.shown.used.toString(),
            ...filesBytes(figures.shown),
            ...makeRoom,
            reservedBytes: '0',
            availableBytes: (shownFree && shownFree > 0n ? shownFree : 0n).toString(),
            pool: { groupId: figures.pool.groupId, name },
            // What the person's own files may still take, as an upload begin checks it (poolFigures'
            // `free`: the others' parts in whole GiB, their own to the byte). A refused upload's 402
            // already names this figure; the save path checks a run against it before starting.
            own: {
                usedBytes: own.used.toString(),
                ...filesBytes(own),
                allowanceBytes: own.allowance.toString(),
                freeBytes: (free > 0n ? free : 0n).toString(),
            },
        };
    }
    return {
        workspaceId: personal.workspaceId,
        quotaBytes: figures.allowance.toString(),
        usedBytes: figures.used.toString(),
        ...filesBytes(figures),
        ...makeRoom,
        reservedBytes: figures.reserved.toString(),
        availableBytes: (free > 0n ? free : 0n).toString(),
        pool: null,
        own: null,
    };
}

/*
 * Deletes the account and everything hanging off it. Before the account row
 * is locked (the group row comes first in every lock order), the person
 * departs every group they are in as leaving would: their access to the
 * groups' areas ends and holders are told to mark them left. The only
 * `billing` holder, or the last `members` holder of a group with others
 * active, cannot be deleted until they hand over (`group-holder`), and
 * nothing is changed.
 *
 * `rehearse` answers as the deletion would and rolls back: `all` of it, or only
 * the `checks` made before anything is deleted. Asked before anything outside the
 * database ends for the deletion (the plan at Polar), so whatever would refuse or
 * fail it costs the person nothing.
 */
export async function deleteAccount(input: {
    userId: string;
    credentialVersion: number;
    sessionTokenHash: Buffer;
    twoStep?: StepProof;
    rehearse?: 'all' | 'checks';
    /*
     * What they were told waits, sent through links, in their own drive and the folders of a family that ends with
     * them: with more there, FilesWaitingError and nothing is deleted. Null asks nothing yet, for a rehearsal alone.
     */
    waiting?: WaitingTold[] | null;
}): Promise<boolean | 'group-holder' | 'busy' | 'pays' | 'unavailable' | TwoStepRefusal> {
    class Holder extends Error {}
    // They pay for a family's plan: a change to it holds its claim, or it renews (payerHold).
    class Busy extends Error {}
    class Pays extends Error {}
    // Thrown, never returned, so the departures above roll back with it.
    class Refused extends Error {}
    class Rehearsed extends Error {}
    try {
        return await db.transaction(async (tx) => {
            if (!(await sessionIsCurrent(tx, input))) return false;
            const ask =
                input.waiting === null && input.rehearse ? null : asked(input.waiting ?? undefined);
            const departed = await departAllForDeletion(tx, input.userId, ask);
            if (departed.status === 'busy') throw new Busy();
            if (departed.status === 'pays') throw new Pays();
            if (departed.status !== 'ok') throw new Holder();
            const user = await lockForDeletion(tx, input);
            if (!user) throw new Refused();
            const own = await ownDrive(tx, user.id);
            if (ask) {
                if (own) await lookAtDrives(tx, ask, [own]);
                settle(ask);
            }
            if (input.rehearse === 'checks') throw new Rehearsed();
            await deleteAccountRow(tx, user, own);
            if (input.rehearse) throw new Rehearsed();
            return true;
        });
    } catch (error) {
        if (error instanceof Holder) return 'group-holder';
        if (error instanceof Busy) return 'busy';
        if (error instanceof Pays) return 'pays';
        if (error instanceof Refused) return false;
        if (error instanceof Rehearsed) return true;
        // The step did not pass: the departures above rolled back with it.
        const refusal = await settleRefusal(error);
        if (refusal) return refusal;
        // It locks groups, areas and the account: a deadlock with a group write is retried.
        const code = pgCode(error);
        if (code === '40P01' || code === '40001') return 'unavailable';
        throw error;
    }
}

/* The account under its lock, once its session and its second step allow the deletion. */
async function lockForDeletion(
    tx: Tx,
    input: {
        userId: string;
        credentialVersion: number;
        sessionTokenHash: Buffer;
        twoStep?: StepProof;
    },
) {
    // Their own drive before the account, as every write in it takes the two, and with the same lock: a full one
    // would meet what holds the account and only names the drive, as a reward does.
    await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .innerJoin(personalWorkspaces, eq(personalWorkspaces.workspaceId, workspaces.id))
        .where(eq(personalWorkspaces.userId, input.userId))
        .for('no key update', { of: workspaces });
    const [user] = await tx
        .select(userFieldsWithEmailKey)
        .from(users)
        .where(eq(users.id, input.userId))
        .for('update');
    if (!user || !(await sessionIsCurrent(tx, input))) return null;
    // With the step on, deletion needs it, after everything else has been checked: what the
    // answer spends commits with the deletion, or rolls back with it.
    await passStepIfOn(tx, {
        userId: user.id,
        purpose: 'delete',
        sessionTokenHash: input.sessionTokenHash,
        proof: input.twoStep,
    });
    return user;
}

async function ownDrive(tx: Tx, userId: string) {
    const [personal] = await tx
        .select()
        .from(personalWorkspaces)
        .where(eq(personalWorkspaces.userId, userId));
    return personal?.workspaceId ?? null;
}
/*
 * Turns off every link that lets people add files where this account's deletion ends what they lead to: its own drive,
 * and a family it is the last one in (endLinksIfAlone says why).
 */
export async function endLinksBeforeDeletion(userId: string) {
    const families = await db
        .select({ groupId: groupMemberships.groupId })
        .from(groupMemberships)
        .where(and(eq(groupMemberships.userId, userId), eq(groupMemberships.state, 'active')));
    for (const { groupId } of families) await endLinksIfAlone(groupId, userId);
    await db.transaction(async (tx) => {
        const own = await ownDrive(tx, userId);
        if (!own) return;
        await lockWorkspace(tx, own);
        await endAddLinks(tx, eq(driveAddLinks.workspaceId, own));
    });
}

async function deleteAccountRow(
    tx: Tx,
    user: { id: string; normalizedEmail: string },
    own: string | null,
) {
    if (own) {
        await retireWorkspaceObjects(tx, own);
        await tx.delete(workspaces).where(eq(workspaces.id, own));
    }
    await tx
        .delete(accountEnrollments)
        .where(eq(accountEnrollments.normalizedEmail, user.normalizedEmail));
    await forgetInviter(tx, user.id);
    await endAffiliatesOf(tx, user.id);
    await forgetUploader(tx, user.id);
    await keepSealer(tx, user.id);
    await tx.delete(users).where(eq(users.id, user.id));
}

/*
 * The people this account invited keep their own row and the storage it gave them, naming nobody:
 * the invite code goes from it, and from what a sign-up kept of the link it came through. The
 * account's lock is held, so no invitation lands after this.
 */
async function forgetInviter(tx: Tx, userId: string) {
    await tx
        .update(referrals)
        .set({ referrerUserId: null, code: null })
        .where(eq(referrals.referrerUserId, userId));
    const [invite] = await tx
        .select({ code: referralCodes.code })
        .from(referralCodes)
        .where(eq(referralCodes.userId, userId));
    if (!invite) return;
    // Kept as it was typed; the code itself is lower case. Enrollments first: a sign-up finishing
    // now copies its enrollment's code to its intent under the enrollment's lock, so this waits for
    // it, and the intents are read after.
    await tx
        .update(accountEnrollments)
        .set({ intent: sql`${accountEnrollments.intent} - 'referral'` })
        .where(sql`lower(${accountEnrollments.intent}->>'referral') = ${invite.code}`);
    await tx
        .update(accountIntents)
        .set({ referralCode: null })
        .where(sql`lower(${accountIntents.referralCode}) = ${invite.code}`);
}

/*
 * What this account sent into other people's drives stays there, and the record of the upload stays
 * as long as the file: it names nobody from here on. Neither column is a foreign key, so nothing
 * clears them by itself. An editing session goes whole, as the table asks: it was this account's
 * alone, so no later save can amend what it saved.
 * Who signed a file or folder and wrote its versions is no work of this: as the account's row goes, the
 * database empties that outside families' folders and keeps it inside them (20261228230500_former_writers).
 */
async function forgetUploader(tx: Tx, userId: string) {
    await tx.update(driveUploads).set({ begunBy: null }).where(eq(driveUploads.begunBy, userId));
    await tx
        .update(driveUploads)
        .set({ editSessionId: null, editedBy: null, amendsVersionId: null })
        // The session named too: the index on saves from an editor holds only those.
        .where(and(isNotNull(driveUploads.editSessionId), eq(driveUploads.editedBy, userId)));
}

/*
 * What this account shared from a family's folders is the family's, and goes on for whoever has it.
 * A share opens under the keys of whoever sealed it last: where that is this account, its public keys
 * stay beside it (driveFormerSealers) until the key change this departure owes seals it anew. Of a link
 * only its maker's private note goes, which nobody else can open. My files went with their workspace.
 *
 * The same keys stay for what they signed (docs/identity-v3-design.md 4): here of an account that has or had version 3
 * keys, whose signatures have a half that is checked with them. Of one that replaced keys of version 2 the database keeps
 * them, whichever release deletes it (20261228230500_former_writers): the row that says so itself (`signed`) where there
 * is one for a share, or one of its own. Whether a record needs any takes reading all of them, which the weekly job does
 * (cleanupHalves): where none does, the keys go with it. The account's row is locked, so whatever it was still writing is
 * there by now, or finds no account.
 */
async function keepSealer(tx: Tx, userId: string) {
    await tx
        .update(driveLinks)
        .set({ noteEnvelope: null })
        .where(and(eq(driveLinks.granterUserId, userId), isNotNull(driveLinks.noteEnvelope)));
    const sealed = await tx
        .update(driveShares)
        .set({ formerSealerId: userId })
        .where(and(eq(driveShares.granterUserId, userId), isNull(driveShares.revokedAt)))
        .returning({ id: driveShares.id });
    const [identity] = await tx
        .select()
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    const { mlDsaPublicKey, kemPublicKey, keysSignature } = identity ?? {};
    // Keys of version 1 seal no share that opens now.
    if (!identity || !mlDsaPublicKey || !kemPublicKey || !keysSignature) return;
    const links = await tx
        .select(linkFields)
        .from(accountIdentityHistory)
        .where(eq(accountIdentityHistory.userId, userId))
        .orderBy(asc(accountIdentityHistory.keyVersion));
    const signed = [mlDsaPublicKey, ...links.map((link) => link.oldMlDsaPublicKey)].some(
        (key) => key?.length === SIZES.mlDsa[87].publicKey,
    );
    if (!sealed.length && !signed) return;
    await tx.insert(driveFormerSealers).values({
        userId,
        version: identity.version,
        keyVersion: identity.keyVersion,
        encryptionPublicKey: identity.encryptionPublicKey,
        signingPublicKey: identity.signingPublicKey,
        mlDsaPublicKey,
        kemPublicKey,
        keysSignature,
        links: links.flatMap(encodeLink),
        signed,
    });
}

/* A live share that opens under the kept keys of somebody who deleted their account. */
const openedByFormer = and(
    eq(driveShares.formerSealerId, driveFormerSealers.userId),
    isNull(driveShares.granterUserId),
    isNull(driveShares.revokedAt),
);

export async function getAccountSetup(userId: string) {
    const [row] = await db
        .select({
            recovery: accountRecoveryKeys.userId,
            identity: accountIdentities.userId,
            workspace: personalWorkspaces.workspaceId,
            workspaceKey: workspaceKeys.userId,
        })
        .from(users)
        .leftJoin(accountRecoveryKeys, eq(accountRecoveryKeys.userId, users.id))
        .leftJoin(accountIdentities, eq(accountIdentities.userId, users.id))
        .leftJoin(personalWorkspaces, eq(personalWorkspaces.userId, users.id))
        .leftJoin(
            workspaceKeys,
            and(
                eq(workspaceKeys.userId, users.id),
                eq(workspaceKeys.workspaceId, personalWorkspaces.workspaceId),
            ),
        )
        .where(eq(users.id, userId));
    if (!row) return null;
    return {
        recovery: !row.recovery,
        identity: !row.identity,
        workspace: !row.workspace,
        workspaceKey: !row.workspaceKey,
        workspaceId: row.workspace ?? null,
    };
}

// Existing accounts can add missing features, but can never overwrite permanent keys here.
export async function initializeAccount(input: {
    userId: string;
    credentialVersion: number;
    sessionTokenHash: Buffer;
    initialQuotaBytes: bigint;
    recovery?: Omit<typeof accountRecoveryKeys.$inferInsert, 'userId'>;
    identity?: Omit<typeof accountIdentities.$inferInsert, 'userId'>;
    workspace?: WorkspaceGrantInput;
}) {
    return db.transaction(async (tx) => {
        const [user] = await tx
            .select({ id: users.id, keyVersion: accountKeys.keyVersion })
            .from(users)
            .innerJoin(accountKeys, eq(accountKeys.userId, users.id))
            .where(eq(users.id, input.userId))
            .for('update', { of: users });
        if (!user) return false;
        const [session] = await tx
            .select({ id: sessions.id })
            .from(sessions)
            .innerJoin(
                opaqueCredentials,
                and(
                    eq(opaqueCredentials.userId, sessions.userId),
                    eq(opaqueCredentials.version, sessions.credentialVersion),
                ),
            )
            .where(
                and(
                    eq(sessions.userId, user.id),
                    eq(sessions.tokenHash, input.sessionTokenHash),
                    eq(sessions.credentialVersion, input.credentialVersion),
                    gt(sessions.expiresAt, new Date()),
                ),
            );
        if (!session) return false;
        // A recovery key passes the second step (docs/two-step-design.md 5). Stored from a
        // session alone while the step is on, it would be a way past the step that no step was
        // asked for: an account that turned the step on has one already, and one that somehow
        // has none keeps none until the step is off.
        if (input.recovery && !(await stepIsOn(tx, user.id)))
            await tx
                .insert(accountRecoveryKeys)
                .values({ ...input.recovery, userId: user.id })
                .onConflictDoNothing();
        if (input.identity)
            await tx
                .insert(accountIdentities)
                .values({ ...input.identity, userId: user.id })
                .onConflictDoNothing();
        const [personal] = await tx
            .select({ workspaceId: personalWorkspaces.workspaceId })
            .from(personalWorkspaces)
            .where(eq(personalWorkspaces.userId, user.id));
        let workspaceId = personal?.workspaceId;
        if (!workspaceId) {
            const [workspace] = await tx
                .insert(workspaces)
                .values({
                    ...(input.workspace ? { id: input.workspace.id } : {}),
                    ownerKind: 'personal',
                })
                .onConflictDoNothing()
                .returning({ id: workspaces.id });
            if (!workspace) throw new Error('Could not create workspace.');
            workspaceId = workspace.id;
            await tx.insert(personalWorkspaces).values({ userId: user.id, workspaceId });
            await tx
                .insert(workspaceStorage)
                .values({ workspaceId, baseQuotaBytes: input.initialQuotaBytes });
        }
        // A grant is bound to its workspace id and root revision; anything else waits for
        // the next setup round, which reports the ids the client should use.
        if (
            input.workspace &&
            input.workspace.id === workspaceId &&
            input.workspace.grant.keyVersion === user.keyVersion
        )
            await tx
                .insert(workspaceKeys)
                .values({ ...input.workspace.grant, workspaceId, userId: user.id })
                .onConflictDoNothing();
        return true;
    });
}

export async function getSecurityBundles(userId: string) {
    const [bundles] = await db
        .select({
            envelope: accountKeys,
            recovery: accountRecoveryKeys,
            identity: accountIdentities,
        })
        .from(accountKeys)
        .innerJoin(accountRecoveryKeys, eq(accountRecoveryKeys.userId, accountKeys.userId))
        .innerJoin(accountIdentities, eq(accountIdentities.userId, accountKeys.userId))
        .where(eq(accountKeys.userId, userId));
    if (!bundles) return null;
    // A group area's self-grant is sealed under its group's context, so a rotation needs
    // the group to rewrap it: the workspace's own group, null for a personal workspace.
    const grants = await db
        .select({ grant: workspaceKeys, groupId: workspaces.groupId })
        .from(workspaceKeys)
        .innerJoin(workspaces, eq(workspaces.id, workspaceKeys.workspaceId))
        .where(eq(workspaceKeys.userId, userId))
        .orderBy(workspaceKeys.workspaceId);
    // Earlier identities and the settings key are sealed under the root too: a master-key
    // rotation re-wraps them.
    return {
        ...bundles,
        workspaces: grants.map(({ grant, groupId }) => ({ ...grant, groupId })),
        identityHistory: await listIdentityHistory(userId),
        settingsKey: await getSettingsKey(userId),
    };
}

/* An identity's wrapped halves, as a rotation re-wraps them; the public keys stay. */
export type IdentityWrap = Pick<
    typeof accountIdentities.$inferInsert,
    | 'keyVersion'
    | 'wrappingSalt'
    | 'encryptionPublicKey'
    | 'encryptionPrivateKeyNonce'
    | 'encryptedEncryptionPrivateKey'
    | 'signingPublicKey'
    | 'signingSeedNonce'
    | 'encryptedSigningSeed'
    | 'version'
    | 'kemPublicKey'
    | 'kemSeedNonce'
    | 'encryptedKemSeed'
    | 'mlDsaPublicKey'
    | 'mlDsaSeedNonce'
    | 'encryptedMlDsaSeed'
    | 'keysSignature'
>;
type PublicKeys = {
    encryptionPublicKey: Buffer;
    signingPublicKey: Buffer;
    kemPublicKey?: Buffer | null;
    mlDsaPublicKey?: Buffer | null;
    keysSignature?: Buffer | null;
};
/* The same public identity: every key, and a version 2 identity's keys statement, unchanged. */
function samePublicKeys(a: PublicKeys, b: PublicKeys) {
    const same = (x?: Buffer | null, y?: Buffer | null) => (x ? Boolean(y?.equals(x)) : !y);
    return (
        a.encryptionPublicKey.equals(b.encryptionPublicKey) &&
        a.signingPublicKey.equals(b.signingPublicKey) &&
        same(a.kemPublicKey, b.kemPublicKey) &&
        same(a.mlDsaPublicKey, b.mlDsaPublicKey) &&
        same(a.keysSignature, b.keysSignature)
    );
}

export type WorkspaceGrantInput = {
    id: string;
    grant: Omit<typeof workspaceKeys.$inferInsert, 'userId' | 'workspaceId'>;
};

export async function changeAccountSecurity(input: {
    userId: string;
    action: 'password' | 'master-key' | 'recovery-key';
    sessionTokenHash: Buffer;
    credentialVersion: number;
    registrationRecord: string;
    envelope: Pick<
        typeof accountKeys.$inferInsert,
        'keyVersion' | 'wrappingSalt' | 'wrappingNonce' | 'encryptedKey'
    > &
        // How `encryptedKey` is stored; left as it is when the caller does not say.
        Partial<Pick<typeof accountKeys.$inferInsert, 'envelopeVersion'>>;
    recovery?: Omit<typeof accountRecoveryKeys.$inferInsert, 'userId'>;
    identity?: Omit<typeof accountIdentities.$inferInsert, 'userId'>;
    /* Every earlier identity, re-wrapped under the new root at its own key version. */
    identityHistory?: IdentityWrap[];
    /* The settings key re-wrapped under the new root, whenever the account has one. */
    settingsKey?: SettingsKeyInput;
    workspaces?: WorkspaceGrantInput[];
    /*
     * The second step, for an account that has it on (docs/two-step-design.md 4): the
     * session's step token for this action, and what the answer spends. Without one that
     * passes, the answer is a `two-step` refusal with its reason and nothing changes; the
     * step is asked last, so a change that would be refused anyway spends nothing.
     */
    twoStep?: StepProof;
    /*
     * A session for the device making the change, asked for by its client. The change ends
     * every session, and the device would then sign in again and be asked for the step a
     * second time, with a code it has to wait for. Written only when the change itself
     * passed the step, on that same device, with `two_step_at` now, and for at most
     * REPLACEMENT_SESSION_SECONDS: the sign-in that follows replaces it and inherits the
     * step. A client that does not ask (the phone apps, an older bundle) gets none, and an
     * account without the step gets none either: nothing changes for them. `'replaced'` says
     * it was written.
     */
    replacement?: { tokenHash: Buffer; expiresAt: Date };
    telling?: Telling;
}): Promise<boolean | 'replaced' | TwoStepRefusal> {
    try {
        return await db.transaction((tx) => changeSecurity(tx, input));
    } catch (error) {
        const refusal = await settleRefusal(error);
        if (!refusal) throw error;
        return refusal;
    }
}

async function changeSecurity(
    tx: Tx,
    input: Parameters<typeof changeAccountSecurity>[0],
): Promise<boolean | 'replaced'> {
    {
        const [user] = await tx
            .select(userFieldsWithEmailKey)
            .from(users)
            .where(eq(users.id, input.userId))
            .for('update');
        if (!user) return false;
        const [current] = await tx
            .select({
                credential: opaqueCredentials,
                envelope: accountKeys,
                recovery: accountRecoveryKeys,
                identity: accountIdentities,
                deviceId: sessions.deviceId,
            })
            .from(sessions)
            .innerJoin(
                opaqueCredentials,
                and(
                    eq(opaqueCredentials.userId, sessions.userId),
                    eq(opaqueCredentials.version, sessions.credentialVersion),
                ),
            )
            .innerJoin(accountKeys, eq(accountKeys.userId, sessions.userId))
            .innerJoin(accountRecoveryKeys, eq(accountRecoveryKeys.userId, sessions.userId))
            .innerJoin(accountIdentities, eq(accountIdentities.userId, sessions.userId))
            .where(
                and(
                    eq(sessions.tokenHash, input.sessionTokenHash),
                    eq(sessions.userId, user.id),
                    eq(sessions.credentialVersion, input.credentialVersion),
                    gt(sessions.expiresAt, new Date()),
                ),
            );
        if (
            !current ||
            current.envelope.credentialVersion !== input.credentialVersion ||
            input.envelope.keyVersion !==
                current.envelope.keyVersion + (input.action === 'master-key' ? 1 : 0)
        )
            return false;
        if (
            input.action === 'password'
                ? input.recovery !== undefined
                : !input.recovery ||
                  input.recovery.recoveryVersion !== current.recovery.recoveryVersion + 1 ||
                  input.recovery.keyVersion !== input.envelope.keyVersion
        )
            return false;
        if (input.action === 'master-key') {
            // Public identity survives the rotation: the same X25519, signing and, once
            // it exists, KEM key. A KEM key is added by its own path, never here. The key
            // version stays, or (as clients before succession labelled it) follows the
            // root's when that is higher; it never goes back, which would reuse a version
            // the history or a contact's pin already names.
            // A version 2 identity keeps its key version exactly: the keys statement binds it.
            const identityVersion = input.identity?.keyVersion;
            if (
                !input.identity ||
                (input.identity.version ?? 1) !== current.identity.version ||
                !(
                    identityVersion === current.identity.keyVersion ||
                    (current.identity.version === 1 &&
                        identityVersion === input.envelope.keyVersion &&
                        identityVersion > current.identity.keyVersion)
                ) ||
                !samePublicKeys(current.identity, {
                    encryptionPublicKey: input.identity.encryptionPublicKey,
                    signingPublicKey: input.identity.signingPublicKey,
                    kemPublicKey: input.identity.kemPublicKey ?? null,
                    mlDsaPublicKey: input.identity.mlDsaPublicKey ?? null,
                    keysSignature: input.identity.keysSignature ?? null,
                })
            )
                return false;
            // Each earlier identity follows the root as well, unchanged but for its wrapping.
            const history = await tx
                .select()
                .from(accountIdentityHistory)
                .where(eq(accountIdentityHistory.userId, user.id))
                .for('update');
            const rewrapped = new Map(
                (input.identityHistory ?? []).map((wrap) => [wrap.keyVersion, wrap]),
            );
            if (
                rewrapped.size !== (input.identityHistory ?? []).length ||
                rewrapped.size !== history.length ||
                history.some((row) => {
                    const next = rewrapped.get(row.keyVersion);
                    return (
                        !next ||
                        !samePublicKeys(row, {
                            encryptionPublicKey: next.encryptionPublicKey,
                            signingPublicKey: next.signingPublicKey,
                            kemPublicKey: next.kemPublicKey ?? null,
                            mlDsaPublicKey: next.mlDsaPublicKey ?? null,
                            keysSignature: next.keysSignature ?? null,
                        })
                    );
                })
            )
                return false;
            // Every grant this member holds must follow the root, with its workspace key
            // epoch unchanged; folder and file keys hang off the workspace key, not the root.
            const grants = await tx
                .select({
                    workspaceId: workspaceKeys.workspaceId,
                    workspaceKeyVersion: workspaceKeys.workspaceKeyVersion,
                })
                .from(workspaceKeys)
                .where(eq(workspaceKeys.userId, user.id))
                .for('update');
            const replacements = new Map(input.workspaces?.map((w) => [w.id, w.grant]) ?? []);
            if (
                !input.workspaces ||
                replacements.size !== input.workspaces.length ||
                replacements.size !== grants.length ||
                grants.some((grant) => {
                    const next = replacements.get(grant.workspaceId);
                    return (
                        !next ||
                        next.keyVersion !== input.envelope.keyVersion ||
                        next.workspaceKeyVersion !== grant.workspaceKeyVersion
                    );
                })
            )
                return false;
            // The settings key follows the root; one left behind would seal settings nobody opens.
            const [settingsKey] = await tx
                .select({ userId: accountSettingsKeys.userId })
                .from(accountSettingsKeys)
                .where(eq(accountSettingsKeys.userId, user.id))
                .for('update');
            if (Boolean(settingsKey) !== Boolean(input.settingsKey)) return false;
        } else if (input.identity || input.workspaces || input.identityHistory || input.settingsKey)
            return false;
        const stepped = await passStepIfOn(tx, {
            userId: user.id,
            purpose: input.action,
            sessionTokenHash: input.sessionTokenHash,
            proof: input.twoStep,
        });
        const version = input.credentialVersion + 1;
        await tx
            .update(opaqueCredentials)
            .set({ registrationRecord: input.registrationRecord, version, updatedAt: new Date() })
            .where(eq(opaqueCredentials.userId, user.id));
        await tx
            .update(accountKeys)
            .set({ ...input.envelope, credentialVersion: version, updatedAt: new Date() })
            .where(eq(accountKeys.userId, user.id));
        if (input.recovery)
            await tx
                .update(accountRecoveryKeys)
                .set({ ...input.recovery, confirmedAt: null, updatedAt: new Date() })
                .where(eq(accountRecoveryKeys.userId, user.id));
        if (input.identity)
            await tx
                .update(accountIdentities)
                .set(input.identity)
                .where(eq(accountIdentities.userId, user.id));
        if (input.settingsKey)
            await tx
                .update(accountSettingsKeys)
                .set({ ...input.settingsKey, updatedAt: new Date() })
                .where(eq(accountSettingsKeys.userId, user.id));
        for (const wrap of input.identityHistory ?? [])
            await tx
                .update(accountIdentityHistory)
                .set({
                    wrappingSalt: wrap.wrappingSalt,
                    encryptionPrivateKeyNonce: wrap.encryptionPrivateKeyNonce,
                    encryptedEncryptionPrivateKey: wrap.encryptedEncryptionPrivateKey,
                    signingSeedNonce: wrap.signingSeedNonce,
                    encryptedSigningSeed: wrap.encryptedSigningSeed,
                    kemSeedNonce: wrap.kemSeedNonce ?? null,
                    encryptedKemSeed: wrap.encryptedKemSeed ?? null,
                    mlDsaSeedNonce: wrap.mlDsaSeedNonce ?? null,
                    encryptedMlDsaSeed: wrap.encryptedMlDsaSeed ?? null,
                })
                .where(
                    and(
                        eq(accountIdentityHistory.userId, user.id),
                        eq(accountIdentityHistory.keyVersion, wrap.keyVersion!),
                    ),
                );
        for (const workspace of input.workspaces ?? [])
            await tx
                .update(workspaceKeys)
                .set({ ...workspace.grant, updatedAt: new Date() })
                .where(
                    and(
                        eq(workspaceKeys.userId, user.id),
                        eq(workspaceKeys.workspaceId, workspace.id),
                    ),
                );
        await tx.delete(sessions).where(eq(sessions.userId, user.id));
        // The other devices are signed out and need the new password, so they are pushed to
        // no more: each asks again when it next signs in. The device that made the change
        // keeps its registration: it proved the password for this very change, and it is
        // signed in again by the change or by its own next request, as the same device.
        await endPushes(tx, (table) =>
            and(
                eq(table.userId, user.id),
                current.deviceId ? ne(table.deviceId, current.deviceId) : undefined,
            ),
        );
        await tx.delete(opaqueLoginAttempts).where(eq(opaqueLoginAttempts.userId, user.id));
        await tx.delete(accountRecoveryAttempts).where(eq(accountRecoveryAttempts.userId, user.id));
        await tx
            .delete(accountEnrollments)
            .where(
                and(
                    eq(accountEnrollments.normalizedEmail, user.normalizedEmail),
                    eq(accountEnrollments.purpose, 'recover'),
                ),
            );
        if (input.action !== 'password')
            await tell(tx, input.telling, {
                userId: user.id,
                kind: input.action === 'master-key' ? 'account-key-rotated' : 'phrase-replaced',
                data: {},
            });
        // The device that made the change and passed the step with it, signed in again by
        // the change, when its client asked: see `replacement` above.
        if (!input.replacement || !stepped || !current.deviceId) return true;
        const [device] = await tx
            .select({ id: accountDevices.id })
            .from(accountDevices)
            .where(
                and(
                    eq(accountDevices.id, current.deviceId),
                    eq(accountDevices.userId, user.id),
                    isNull(accountDevices.revokedAt),
                    isNotNull(accountDevices.approvedAt),
                ),
            )
            .for('update');
        if (!device) return true;
        const now = new Date();
        const latest = new Date(now.getTime() + REPLACEMENT_SESSION_SECONDS * 1000);
        await tx.insert(sessions).values({
            userId: user.id,
            credentialVersion: version,
            tokenHash: input.replacement.tokenHash,
            deviceId: device.id,
            // Its creation is written from the same clock as its end, not left to the
            // database's: the two are at most the cap apart, exactly, and that distance is
            // what keeps `getSession` from ever extending it.
            createdAt: now,
            expiresAt: input.replacement.expiresAt < latest ? input.replacement.expiresAt : latest,
            lastSeenAt: now,
            twoStepAt: now,
        });
        return 'replaced';
    }
}

/* ------------------------------------------------------------------------- */
/* Identity lookup, settings, and roles                                       */
/* ------------------------------------------------------------------------- */

/* The person's own identity envelope, to open the private keys in the worker. */
export async function getIdentity(userId: string) {
    const [row] = await db
        .select()
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    return row ?? null;
}

/*
 * The link that brought an account to the version 3 keys it has now, or null: on version 2, on
 * version 3 from the start, and once those keys were replaced, when the links are walked instead
 * (successionChain). Served beside the identity, for asking for it would tell the server whom a device
 * has pinned (docs/identity-v3-design.md 2).
 */
export async function upgradeLinkOf(userId: string, keyVersion: number) {
    const [link] = await db
        .select(linkFields)
        .from(accountIdentityHistory)
        .where(
            and(
                eq(accountIdentityHistory.userId, userId),
                eq(accountIdentityHistory.replacedByKeyVersion, keyVersion),
                isUpgradeLink,
            ),
        );
    return link ?? null;
}

/*
 * The upgrade's link of everybody among these who has one, by their id and as it is served, also where
 * those keys were replaced since; and of those whose kept keys still open a share (driveFormerSealers).
 */
export async function upgradeLinksOf(userIds: string[]) {
    const out = new Map<string, { kind: 'upgrade' } & UpgradeLink>();
    if (!userIds.length) return out;
    const add = (userId: string, links: ServedLink[]) => {
        for (const link of links)
            if ('kind' in link && link.kind === 'upgrade') out.set(userId, link);
    };
    const rows = await db
        .select({ userId: accountIdentityHistory.userId, ...linkFields })
        .from(accountIdentityHistory)
        .where(and(inArray(accountIdentityHistory.userId, userIds), isUpgradeLink));
    for (const { userId, ...link } of rows) add(userId, encodeLink(link));
    for (const { userId, links } of await db
        .select({ userId: driveFormerSealers.userId, links: driveFormerSealers.links })
        .from(driveFormerSealers)
        .where(inArray(driveFormerSealers.userId, userIds)))
        add(userId, links);
    return out;
}

/* Another person's public identity, by email: what a share is sealed to. */
export async function lookupIdentity(normalizedEmail: string) {
    const [row] = await db
        .select({
            userId: users.id,
            name: users.name,
            email: users.email,
            identityVersion: accountIdentities.version,
            encryptionPublicKey: accountIdentities.encryptionPublicKey,
            signingPublicKey: accountIdentities.signingPublicKey,
            mlDsaPublicKey: accountIdentities.mlDsaPublicKey,
            kemPublicKey: accountIdentities.kemPublicKey,
            keysSignature: accountIdentities.keysSignature,
            keyVersion: accountIdentities.keyVersion,
        })
        .from(users)
        .innerJoin(accountIdentities, eq(accountIdentities.userId, users.id))
        .where(eq(users.normalizedEmail, normalizedEmail));
    return row ?? null;
}

/*
 * Whether `version`, of the account key that what a request brings is sealed under, is the one
 * the account has now; a request that names none passes. Read under the account's row lock.
 */
async function underAccountKey(tx: Tx, userId: string, version: number | undefined) {
    if (version === undefined) return true;
    const [key] = await tx
        .select({ version: accountKeys.keyVersion })
        .from(accountKeys)
        .where(eq(accountKeys.userId, userId));
    return key?.version === version;
}

export type SuccessionResult =
    | { status: 'ok'; keyVersion: number }
    | {
          status:
              | 'session'
              | 'no-identity'
              | 'not-upgraded'
              | 'stale'
              | 'unchanged'
              | 'bad-signature'
              | 'history-full';
      };

/*
 * The most earlier identities an account can come to by replacing its keys, and
 * the most it keeps: the upgrade to version 3 is never refused for want of room.
 * A master-key rotation carries every one of them re-wrapped in a single
 * request, which is capped to match.
 */
export const IDENTITY_HISTORY_LIMIT = 1000;
export const IDENTITY_HISTORY_MOST = IDENTITY_HISTORY_LIMIT + 1;

/* A version 2 identity as it is stored: every column, the lattice halves present. */
export type IdentityV2 = Omit<typeof accountIdentities.$inferInsert, 'userId'> & {
    version: 2;
    keyVersion: number;
    kemPublicKey: Buffer;
    mlDsaPublicKey: Buffer;
    keysSignature: Buffer;
};
/* The same columns with the larger keys (docs/identity-v3-design.md 1). */
export type IdentityV3 = Omit<IdentityV2, 'version'> & { version: 3 };

/*
 * Whether an identity's keys statement holds for `userId`: both halves of its
 * hybrid signature, under the keys it names, over its four public keys and its
 * key version. The server checks it before storing any identity, so a stored
 * one always verifies; clients check again.
 */
export async function identityKeysHold(userId: string, identity: IdentityV2 | IdentityV3) {
    if (identity.version === 3)
        return verifyHybridV3(
            await keysStatementV3({
                userId,
                keyVersion: identity.keyVersion,
                encryptionPublicKey: b64(identity.encryptionPublicKey),
                signingPublicKey: b64(identity.signingPublicKey),
                mlDsaPublicKey: b64(identity.mlDsaPublicKey),
                kemPublicKey: b64(identity.kemPublicKey),
            }),
            identity.keysSignature,
            identity,
        );
    return verifyHybrid(
        { signingPublicKey: identity.signingPublicKey, mlDsaPublicKey: identity.mlDsaPublicKey },
        keysStatement({
            userId,
            keyVersion: identity.keyVersion,
            encryptionPublicKey: identity.encryptionPublicKey,
            signingPublicKey: identity.signingPublicKey,
            mlDsaPublicKey: identity.mlDsaPublicKey,
            kemPublicKey: identity.kemPublicKey,
        }),
        identity.keysSignature,
    );
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/*
 * Replaces an account's identity with one minted at the next key version and
 * vouched for by the current identity's hybrid signature
 * (docs/identity-pq-design.md 2). Under the account's row lock, so it cannot
 * interleave with a master-key rotation, an upgrade or a second succession:
 * the session must still be current, the current identity must be version 2,
 * the key version must be the next one, the version 2 statement must verify
 * under both current signing keys, and every key must actually change. The
 * replaced identity moves to the history whole, still sealed, with the
 * succession that replaced it.
 *
 * Version 3 keys are replaced by version 3 keys in the same way, with one
 * signature by the old identity and the new one (docs/identity-v3-design.md 1).
 * Going from 2 to 3 is no replacement but an upgrade (upgradeToV3), and nothing
 * goes back from 3 to 2: which version may come goes by the account's own, read
 * here under the lock, whatever the server's switch says.
 */
export async function succeedIdentity(input: {
    userId: string;
    credentialVersion: number;
    sessionTokenHash: Buffer;
    /* The new identity, its keys statement already checked. */
    identity: IdentityV2 | IdentityV3;
    signature: Buffer;
    /*
     * Version 2 only: version 3's signature has the new identity's part in it.
     * The successor's consent, both halves (6746 bytes). Optional until every
     * client sends it (docs/groups-server.md 5); one that is sent must hold.
     */
    consent?: Buffer | null;
    /* Of the account key the new keys are sealed under. Not every app names it. */
    accountKeyVersion?: number;
}): Promise<SuccessionResult> {
    return db.transaction(async (tx) => {
        const [user] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, input.userId))
            .for('update');
        if (!user || !(await sessionIsCurrent(tx, input))) return { status: 'session' };
        const [current] = await tx
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, user.id));
        if (!current) return { status: 'no-identity' };
        // The account has newer keys than the ones sent: another device upgraded it since this one read them.
        if (current.version > input.identity.version) return { status: 'stale' };
        if (current.version < input.identity.version || !current.mlDsaPublicKey)
            return { status: 'not-upgraded' };
        if (input.identity.keyVersion !== current.keyVersion + 1) return { status: 'stale' };
        if (!(await underAccountKey(tx, user.id, input.accountKeyVersion)))
            return { status: 'stale' };
        const [earlier] = await tx
            .select({ count: count() })
            .from(accountIdentityHistory)
            .where(eq(accountIdentityHistory.userId, user.id));
        if ((earlier?.count ?? 0) >= IDENTITY_HISTORY_LIMIT) return { status: 'history-full' };
        if (
            input.identity.encryptionPublicKey.equals(current.encryptionPublicKey) ||
            input.identity.signingPublicKey.equals(current.signingPublicKey) ||
            input.identity.mlDsaPublicKey.equals(current.mlDsaPublicKey) ||
            (current.kemPublicKey && input.identity.kemPublicKey.equals(current.kemPublicKey))
        )
            return { status: 'unchanged' };
        const link = {
            userId: user.id,
            oldKeyVersion: current.keyVersion,
            newKeyVersion: input.identity.keyVersion,
            oldEncryptionPublicKey: current.encryptionPublicKey,
            oldSigningPublicKey: current.signingPublicKey,
            oldMlDsaPublicKey: current.mlDsaPublicKey,
            newEncryptionPublicKey: input.identity.encryptionPublicKey,
            newSigningPublicKey: input.identity.signingPublicKey,
            newMlDsaPublicKey: input.identity.mlDsaPublicKey,
            newKemPublicKey: input.identity.kemPublicKey,
        };
        if (current.version === 3) {
            if (input.consent != null || !(await replacementHolds(link, input.signature)))
                return { status: 'bad-signature' };
        } else {
            if (
                !verifyHybrid(
                    {
                        signingPublicKey: current.signingPublicKey,
                        mlDsaPublicKey: current.mlDsaPublicKey,
                    },
                    successionStatement(link),
                    input.signature,
                )
            )
                return { status: 'bad-signature' };
            // Consent, when sent, must hold in both halves: the current keys as "old", the new as "new".
            if (input.consent != null && !successionConsentHolds(link, input.consent))
                return { status: 'bad-signature' };
        }
        await moveIdentityOn(tx, current, input.identity, input.signature, input.consent ?? null);
        return { status: 'ok', keyVersion: input.identity.keyVersion };
    });
}

/* The current identity goes to the history, whole and still sealed, with the link that replaced it. */
async function moveIdentityOn(
    tx: Tx,
    current: typeof accountIdentities.$inferSelect,
    next: IdentityV2 | IdentityV3,
    signature: Buffer,
    consent: Buffer | null,
) {
    await tx.insert(accountIdentityHistory).values({
        ...current,
        replacedByKeyVersion: next.keyVersion,
        newEncryptionPublicKey: next.encryptionPublicKey,
        newSigningPublicKey: next.signingPublicKey,
        newKemPublicKey: next.kemPublicKey,
        newMlDsaPublicKey: next.mlDsaPublicKey,
        successionSignature: signature,
        successionConsent: consent,
    });
    await tx
        .update(accountIdentities)
        .set({ ...next, kemSignature: null, createdAt: new Date() })
        .where(eq(accountIdentities.userId, current.userId));
}

/* Whether a replacement of version 3 keys holds under the old identity's keys and the new one's. */
async function replacementHolds(link: SuccessionStatementInput, signature: Uint8Array) {
    const half = SIZES.identity[3].hybridSignature;
    if (signature.length !== SIZES.identity[3].replacement) return false;
    const message = await replacementStatement({
        userId: link.userId,
        oldKeyVersion: link.oldKeyVersion,
        newKeyVersion: link.newKeyVersion,
        oldEncryptionPublicKey: b64(link.oldEncryptionPublicKey),
        oldSigningPublicKey: b64(link.oldSigningPublicKey),
        oldMlDsaPublicKey: b64(link.oldMlDsaPublicKey),
        newEncryptionPublicKey: b64(link.newEncryptionPublicKey),
        newSigningPublicKey: b64(link.newSigningPublicKey),
        newMlDsaPublicKey: b64(link.newMlDsaPublicKey),
        newKemPublicKey: b64(link.newKemPublicKey),
    });
    return (
        (await verifyHybridV3(message, signature.subarray(0, half), {
            signingPublicKey: link.oldSigningPublicKey,
            mlDsaPublicKey: link.oldMlDsaPublicKey,
        })) &&
        verifyHybridV3(message, signature.subarray(half), {
            signingPublicKey: link.newSigningPublicKey,
            mlDsaPublicKey: link.newMlDsaPublicKey,
        })
    );
}

export type UpgradeToV3Result =
    /* The account has these keys now: from this request, or from another device's that was first. */
    | { status: 'ok'; current: typeof accountIdentities.$inferSelect }
    | {
          status:
              | 'session'
              | 'no-identity'
              | 'not-upgraded'
              | 'stale'
              | 'mismatch'
              | 'bad-signature';
      };

/*
 * The upgrade from version 2 to version 3 (docs/identity-v3-design.md 2): the
 * same Ed25519 key, the other three made anew from the old seeds, at the next
 * key version, and one link signed by Ed25519, the old ML-DSA key and the new
 * one. The old identity goes to the history like a replaced one.
 *
 * Every device makes the same keys, so a second one that asks for what is
 * already there is told it is done and handed what is stored: its own copy is
 * wrapped under other nonces, and only one can be kept. Under the account's
 * row lock, like every other change of an identity.
 */
export async function upgradeToV3(input: {
    userId: string;
    credentialVersion: number;
    sessionTokenHash: Buffer;
    /* Its keys statement already checked. */
    identity: IdentityV3;
    signature: Buffer;
    /* Of the account key it is sealed under, as the device that made it knows it. */
    accountKeyVersion: number;
}): Promise<UpgradeToV3Result> {
    return db.transaction(async (tx) => {
        const [user] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, input.userId))
            .for('update');
        if (!user || !(await sessionIsCurrent(tx, input))) return { status: 'session' };
        const [current] = await tx
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, user.id));
        if (!current) return { status: 'no-identity' };
        if (!(await underAccountKey(tx, user.id, input.accountKeyVersion)))
            return { status: 'stale' };
        const next = input.identity;
        if (current.version === 3)
            return current.keyVersion === next.keyVersion &&
                current.encryptionPublicKey.equals(next.encryptionPublicKey) &&
                current.signingPublicKey.equals(next.signingPublicKey) &&
                current.kemPublicKey?.equals(next.kemPublicKey) &&
                current.mlDsaPublicKey?.equals(next.mlDsaPublicKey)
                ? { status: 'ok', current }
                : { status: 'stale' };
        if (current.version !== 2 || !current.mlDsaPublicKey) return { status: 'not-upgraded' };
        if (next.keyVersion !== current.keyVersion + 1) return { status: 'stale' };
        if (
            !next.signingPublicKey.equals(current.signingPublicKey) ||
            next.encryptionPublicKey.equals(current.encryptionPublicKey)
        )
            return { status: 'mismatch' };
        const statement = await upgradeStatement({
            userId: user.id,
            oldKeyVersion: current.keyVersion,
            newKeyVersion: next.keyVersion,
            signingPublicKey: b64(current.signingPublicKey),
            oldEncryptionPublicKey: b64(current.encryptionPublicKey),
            oldMlDsaPublicKey: b64(current.mlDsaPublicKey),
            newEncryptionPublicKey: b64(next.encryptionPublicKey),
            newMlDsaPublicKey: b64(next.mlDsaPublicKey),
            newKemPublicKey: b64(next.kemPublicKey),
        });
        if (
            !(await verifyUpgradeSignature(statement, input.signature, {
                signingPublicKey: current.signingPublicKey,
                oldMlDsaPublicKey: current.mlDsaPublicKey,
                newMlDsaPublicKey: next.mlDsaPublicKey,
            }))
        )
            return { status: 'bad-signature' };
        await moveIdentityOn(tx, current, next, input.signature, null);
        const [stored] = await tx
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, user.id));
        return { status: 'ok', current: stored! };
    });
}

export type ConsentBackfillResult =
    /* `stored` is false when the link already had consent: it is never replaced. */
    | { status: 'ok'; stored: boolean }
    | { status: 'session' | 'no-link' | 'not-upgraded' | 'bad-signature' };

/*
 * The successor's consent for one of the account's own earlier successions,
 * made before clients sent it (docs/groups-server.md 5, the backfill). The
 * link is the history row at `oldKeyVersion` of the signed-in account, and
 * the consent must hold for it as /succession checks it: the old identity's
 * hybrid signature as "old", the new identity's as "new". It is stored only
 * where the row has none, so a stored consent is never replaced, by anyone; a
 * second upload that holds answers `stored: false`. Under the account's row
 * lock, as succeedIdentity and master-key rotations take it, and only for a
 * current session. Links from a version 1 identity have no ML-DSA keys to
 * consent with (`not-upgraded`).
 */
export async function backfillSuccessionConsent(input: {
    userId: string;
    credentialVersion: number;
    sessionTokenHash: Buffer;
    oldKeyVersion: number;
    consent: Buffer;
}): Promise<ConsentBackfillResult> {
    return db.transaction(async (tx) => {
        const [user] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, input.userId))
            .for('update');
        if (!user || !(await sessionIsCurrent(tx, input))) return { status: 'session' };
        const [row] = await tx
            .select()
            .from(accountIdentityHistory)
            .where(
                and(
                    eq(accountIdentityHistory.userId, user.id),
                    eq(accountIdentityHistory.keyVersion, input.oldKeyVersion),
                ),
            );
        if (!row) return { status: 'no-link' };
        if (row.version !== 2 || !row.mlDsaPublicKey || !row.newMlDsaPublicKey)
            return { status: 'not-upgraded' };
        const link = {
            userId: user.id,
            oldKeyVersion: row.keyVersion,
            newKeyVersion: row.replacedByKeyVersion,
            oldEncryptionPublicKey: row.encryptionPublicKey,
            oldSigningPublicKey: row.signingPublicKey,
            oldMlDsaPublicKey: row.mlDsaPublicKey,
            newEncryptionPublicKey: row.newEncryptionPublicKey,
            newSigningPublicKey: row.newSigningPublicKey,
            newMlDsaPublicKey: row.newMlDsaPublicKey,
            newKemPublicKey: row.newKemPublicKey,
        };
        // Checked even when consent is stored already: a forged upload is refused, never "fine".
        if (!successionConsentHolds(link, input.consent)) return { status: 'bad-signature' };
        const stored = await tx
            .update(accountIdentityHistory)
            .set({ successionConsent: input.consent })
            .where(
                and(
                    eq(accountIdentityHistory.userId, user.id),
                    eq(accountIdentityHistory.keyVersion, input.oldKeyVersion),
                    isNull(accountIdentityHistory.successionConsent),
                ),
            )
            .returning({ keyVersion: accountIdentityHistory.keyVersion });
        return { status: 'ok', stored: stored.length > 0 };
    });
}

export type UpgradeResult =
    | { status: 'ok' }
    | { status: 'session' | 'no-identity' | 'mismatch' }
    /* Another device upgraded first: its identity, to adopt. */
    | { status: 'stale'; current: typeof accountIdentities.$inferSelect };

/*
 * The upgrade of a version 1 identity to version 2, in place
 * (docs/identity-pq-design.md 2): the same X25519, Ed25519 and ML-KEM keys
 * (an identity without an ML-KEM key may gain one) and the same key version,
 * plus the ML-DSA key and the keys statement, already checked. No history row
 * and no succession. Under the account's row lock; a device that lost a race
 * is handed the identity that won.
 */
export async function upgradeIdentity(input: {
    userId: string;
    credentialVersion: number;
    sessionTokenHash: Buffer;
    identity: IdentityV2;
}): Promise<UpgradeResult> {
    return db.transaction(async (tx) => {
        const [user] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, input.userId))
            .for('update');
        if (!user || !(await sessionIsCurrent(tx, input))) return { status: 'session' };
        const [current] = await tx
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, user.id));
        if (!current) return { status: 'no-identity' };
        if (current.version >= 2) return { status: 'stale', current };
        // Everything the upgrade keeps must be byte for byte what is stored: the public keys
        // and the wrapped private keys with their salt and nonces. A client that sent new
        // wraps of the same public keys could leave the account unable to open its keys.
        // Only an identity that had no ML-KEM key may gain one here.
        const same = (a: Buffer | null | undefined, b: Buffer | null | undefined) =>
            Boolean(a && b && a.equals(b));
        if (
            input.identity.keyVersion !== current.keyVersion ||
            !same(input.identity.encryptionPublicKey, current.encryptionPublicKey) ||
            !same(input.identity.signingPublicKey, current.signingPublicKey) ||
            !same(input.identity.wrappingSalt, current.wrappingSalt) ||
            !same(input.identity.encryptionPrivateKeyNonce, current.encryptionPrivateKeyNonce) ||
            !same(
                input.identity.encryptedEncryptionPrivateKey,
                current.encryptedEncryptionPrivateKey,
            ) ||
            !same(input.identity.signingSeedNonce, current.signingSeedNonce) ||
            !same(input.identity.encryptedSigningSeed, current.encryptedSigningSeed) ||
            (current.kemPublicKey !== null &&
                (!same(input.identity.kemPublicKey, current.kemPublicKey) ||
                    !same(input.identity.kemSeedNonce, current.kemSeedNonce) ||
                    !same(input.identity.encryptedKemSeed, current.encryptedKemSeed)))
        )
            return { status: 'mismatch' };
        await tx
            .update(accountIdentities)
            .set({ ...input.identity, kemSignature: null })
            .where(eq(accountIdentities.userId, user.id));
        return { status: 'ok' };
    });
}

/* How many earlier identities the account keeps: what a master-key rotation carries. */
export async function countIdentityHistory(userId: string) {
    const [row] = await db
        .select({ count: count() })
        .from(accountIdentityHistory)
        .where(eq(accountIdentityHistory.userId, userId));
    return row?.count ?? 0;
}

/* The account's own earlier identities, oldest first: what opens shares sealed to old keys. */
export async function listIdentityHistory(userId: string) {
    return db
        .select()
        .from(accountIdentityHistory)
        .where(eq(accountIdentityHistory.userId, userId))
        .orderBy(asc(accountIdentityHistory.keyVersion));
}

const linkFields = {
    oldKeyVersion: accountIdentityHistory.keyVersion,
    newKeyVersion: accountIdentityHistory.replacedByKeyVersion,
    oldEncryptionPublicKey: accountIdentityHistory.encryptionPublicKey,
    oldSigningPublicKey: accountIdentityHistory.signingPublicKey,
    oldMlDsaPublicKey: accountIdentityHistory.mlDsaPublicKey,
    newEncryptionPublicKey: accountIdentityHistory.newEncryptionPublicKey,
    newSigningPublicKey: accountIdentityHistory.newSigningPublicKey,
    newMlDsaPublicKey: accountIdentityHistory.newMlDsaPublicKey,
    newKemPublicKey: accountIdentityHistory.newKemPublicKey,
    signature: accountIdentityHistory.successionSignature,
    consent: accountIdentityHistory.successionConsent,
    replacedAt: accountIdentityHistory.replacedAt,
};
/* Every link of these accounts by their id, in order and as they are served. `on`: the read it belongs to. */
export async function linksOf(on: Pick<typeof db, 'select'>, userIds: string[]) {
    const out = new Map<string, ServedLink[]>();
    if (!userIds.length) return out;
    const rows = await on
        .select({ userId: accountIdentityHistory.userId, ...linkFields })
        .from(accountIdentityHistory)
        .where(sql`${accountIdentityHistory.userId} = any(${uuids(userIds)})`)
        .orderBy(asc(accountIdentityHistory.keyVersion));
    for (const { userId, ...link } of rows)
        out.set(userId, [...(out.get(userId) ?? []), ...encodeLink(link)]);
    return out;
}
export type IdentityLinkRow = NonNullable<Awaited<ReturnType<typeof successionChain>>>[number];

/*
 * The succession links of an account from key version `from` on, in order:
 * each names the identity it replaced, the one that replaced it, and the old
 * signing key's signature. Null when the account has no identity at all.
 */
export async function successionChain(userId: string, from: number) {
    const [identity] = await db
        .select({ keyVersion: accountIdentities.keyVersion })
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    if (!identity) return null;
    return db
        .select({
            ...linkFields,
            oldKemPublicKey: accountIdentityHistory.kemPublicKey,
            oldKeysSignature: accountIdentityHistory.keysSignature,
        })
        .from(accountIdentityHistory)
        .where(
            and(
                eq(accountIdentityHistory.userId, userId),
                gte(accountIdentityHistory.keyVersion, from),
            ),
        )
        .orderBy(asc(accountIdentityHistory.keyVersion));
}

/*
 * The same of somebody who deleted their account, as they are served, for whoever still has a share
 * that opens under their kept keys; null for anybody else.
 */
export async function formerSealerLinks(
    userId: string,
    { granteeUserId, from }: { granteeUserId: string; from: number },
) {
    const [kept] = await db
        .select({ links: driveFormerSealers.links })
        .from(driveFormerSealers)
        .innerJoin(driveShares, openedByFormer)
        .where(
            and(
                eq(driveFormerSealers.userId, userId),
                eq(driveShares.granteeUserId, granteeUserId),
            ),
        )
        .limit(1);
    return kept?.links.filter((link) => link.oldKeyVersion >= from) ?? null;
}

/*
 * The person's settings: the document, when it is sealed the only way clients
 * open now (version 2, under the settings key), and the stored sequence number
 * whatever the document is (0 when there is none). A version 1 document (under
 * a key derived from the identity) is served as no document at its sequence:
 * the next save names that sequence and replaces it.
 */
export async function getSettings(userId: string) {
    const [row] = await db
        .select({
            version: userSettings.version,
            settingsVersion: userSettings.settingsVersion,
            nonce: userSettings.nonce,
            ciphertext: userSettings.ciphertext,
        })
        .from(userSettings)
        .where(eq(userSettings.userId, userId));
    return {
        document: row && row.version === 2 ? row : null,
        settingsVersion: row?.settingsVersion ?? 0,
    };
}

/*
 * Compare-and-set: the new document names the stored sequence it was built
 * from (0 when none is stored), and lands only if that is still the stored
 * one, a version 1 document included. It is stored at that sequence plus one,
 * which is the version the client sealed it at (the version is bound into the
 * seal). Only envelope version 2 is taken, and only once the settings key it
 * is sealed under is stored. A conflict reports the stored sequence.
 */
export async function putSettings(input: {
    userId: string;
    expectedVersion: number;
    /* The envelope's version: 2, sealed under the settings key, is the only one taken. */
    version: number;
    nonce: Buffer;
    ciphertext: Buffer;
}) {
    if (input.version !== 2) return { status: 'unsupported' as const, settingsVersion: null };
    return db.transaction(async (tx) => {
        const [current] = await tx
            .select({ settingsVersion: userSettings.settingsVersion })
            .from(userSettings)
            .where(eq(userSettings.userId, input.userId))
            .for('update');
        const stored = current?.settingsVersion ?? 0;
        if (stored !== input.expectedVersion)
            return { status: 'conflict' as const, settingsVersion: stored };
        // Sealed under a settings key the server does not have: no device could open it again.
        if (!(await getSettingsKey(input.userId, tx)))
            return { status: 'no-key' as const, settingsVersion: stored };
        const settingsVersion = input.expectedVersion + 1;
        await tx
            .insert(userSettings)
            .values({
                userId: input.userId,
                version: 2,
                settingsVersion,
                nonce: input.nonce,
                ciphertext: input.ciphertext,
            })
            .onConflictDoUpdate({
                target: userSettings.userId,
                set: {
                    version: 2,
                    settingsVersion,
                    nonce: input.nonce,
                    ciphertext: input.ciphertext,
                    updatedAt: new Date(),
                },
            });
        return { status: 'ok' as const, settingsVersion };
    });
}

export type SettingsKeyInput = { nonce: Buffer; ciphertext: Buffer };

/* The wrapped settings key, if the account has one yet. */
export async function getSettingsKey(userId: string, tx: Tx | typeof db = db) {
    const [row] = await tx
        .select({ nonce: accountSettingsKeys.nonce, ciphertext: accountSettingsKeys.ciphertext })
        .from(accountSettingsKeys)
        .where(eq(accountSettingsKeys.userId, userId));
    return row ?? null;
}

/*
 * Stores the wrapped settings key once. A second device that minted its own
 * meanwhile is refused and must use the stored one, or the two would seal
 * settings the other cannot open. The session is checked again under the account's
 * row lock, as a master-key rotation takes it: one that ran since looked for a
 * settings key to carry, found none and ended every session, so a key let in after
 * it would be wrapped under a root that is gone, and stored for good.
 */
export async function putSettingsKey(
    input: {
        userId: string;
        credentialVersion: number;
        sessionTokenHash: Buffer;
        /* Of the account key it is wrapped under. Not every app names it. */
        accountKeyVersion?: number;
    } & SettingsKeyInput,
): Promise<'stored' | 'exists' | 'stale' | 'session'> {
    const { userId, nonce, ciphertext } = input;
    return db.transaction(async (tx) => {
        const [user] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, userId))
            .for('update');
        if (!user || !(await sessionIsCurrent(tx, input))) return 'session';
        if (!(await underAccountKey(tx, userId, input.accountKeyVersion))) return 'stale';
        const [row] = await tx
            .insert(accountSettingsKeys)
            .values({ userId, nonce, ciphertext })
            .onConflictDoNothing()
            .returning({ userId: accountSettingsKeys.userId });
        return row ? 'stored' : 'exists';
    });
}

/*
 * An operator's suspension on a report: sessions stop being served and sign-in is refused until cleared. What
 * they asked for as a family's stand-in ends for good (docs/groups-design.md 3.7).
 */
export async function setUserSuspended(userId: string, suspended: boolean) {
    for (;;) {
        const row = await suspendOnce(userId, suspended);
        if (row !== 'again') return row;
    }
}

/*
 * One try. An asking holds the account's row until it is stored, so once this has the row, every one that came
 * first can be seen. One that couldn't be seen before that runs in a family whose lock isn't held here, and
 * that lock comes before the account's: all is let go of and begun `again`, which finds it.
 */
async function suspendOnce(userId: string, suspended: boolean) {
    return db
        .transaction(async (tx) => {
            if (suspended) await endTakeoversOf(tx, userId);
            const [row] = await tx
                .update(users)
                .set({
                    suspendedAt: suspended ? sql`coalesce(${users.suspendedAt}, now())` : null,
                    updatedAt: new Date(),
                })
                .where(eq(users.id, userId))
                .returning({
                    id: users.id,
                    email: users.email,
                    suspendedAt: users.suspendedAt,
                });
            if (row && suspended) {
                if ((await takesOverIn(tx, userId)).length > 0) throw AGAIN;
                await tx.delete(sessions).where(eq(sessions.userId, userId));
            }
            return row ?? null;
        })
        .catch((error: unknown) => {
            if (error === AGAIN) return 'again' as const;
            throw error;
        });
}
const AGAIN = Symbol('again');

/* Operator roles are granted from the command line only. */
export async function setUserRole(normalizedEmail: string, role: 'member' | 'admin') {
    const [row] = await db
        .update(users)
        .set({ role, updatedAt: new Date() })
        .where(eq(users.normalizedEmail, normalizedEmail))
        .returning({ id: users.id, email: users.email });
    return row ?? null;
}

export async function getUserById(userId: string) {
    const [row] = await db.select(userFields).from(users).where(eq(users.id, userId));
    return row ?? null;
}
