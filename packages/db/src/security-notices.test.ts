import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { bytes, registered, sha256 } from '../test/accounts';
import { closeDatabase, onLastConnection, resetDatabase } from '../test/helpers';
import * as auth from './auth';
import { db } from './client';
import { keyedHash } from './hash-key';
import {
    accountDevices,
    accountIdentities,
    accountSecurityEvents,
    authRateLimits,
    notificationEvents,
    twoStepAttempts,
    twoStepDeviceRequests,
    twoStepFactors,
    twoStepState,
    workspaceKeys,
    type TwoStepMethod,
    type TwoStepSessionPurpose,
} from './schema';
import type { OwedNotice, Telling } from './security-notices';
import { deviceTurnOnCodeDigest } from './signatures';
import * as twoStep from './two-step';

/*
 * What tells an account of a change to its sign-in (docs/two-step-design.md 7): the change, the
 * event its devices fetch and the line of its security log are there together or not at all. Each
 * kind of change is made three times: with the events' table refusing, with the log refusing, and
 * then for real, when it must tell exactly what it did and nothing of the two tries before.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const fixed = (label: string, length: number) =>
    createHash('sha512').update(`hushos-notices-test:${label}`).digest().subarray(0, length);
const CODES = {
    keyId: fixed('key', 8),
    hashes: Array.from({ length: 10 }, (_, index) => fixed(`code:${index}`, 32)),
};
const SEALED = {
    keyId: fixed('totp:key', 8),
    nonce: fixed('totp:nonce', 24),
    sealedSecret: fixed('totp:secret', 36),
};
const KEY = {
    credentialId: fixed('credential', 32),
    publicKey: fixed('public', 77),
    signCount: 5,
    transports: ['usb'],
    backupEligible: false,
    backupState: false,
};
const PHRASE: twoStep.StepSpend = { method: 'phrase' };
const CODE: twoStep.StepSpend = { method: 'backup', codeHash: CODES.hashes[0]! };
const envelope = (keyVersion = 1) => ({
    keyVersion,
    wrappingSalt: bytes(32),
    wrappingNonce: bytes(24),
    encryptedKey: bytes(48),
});
const recovery = (keyVersion = 1) => ({
    recoveryVersion: 2,
    keyVersion,
    wrappingSalt: bytes(32),
    wrappingNonce: bytes(24),
    encryptedKey: bytes(48),
    backupNonce: bytes(24),
    encryptedRecoveryKey: bytes(48),
    publicKey: bytes(32),
});
const newSession = () => ({
    tokenHash: sha256(randomUUID()),
    expiresAt: new Date(Date.now() + HOUR),
});

type Session = { token: Buffer; deviceId: string };

/* Signs in with the password alone: a device of its own. */
async function signIn(userId: string): Promise<Session> {
    const { tokenHash: token, expiresAt } = newSession();
    const opened = await auth.createSession({
        userId,
        credentialVersion: 1,
        tokenHash: token,
        previousTokenHash: null,
        expiresAt,
    });
    if (!opened || 'suspended' in opened || 'twoStep' in opened) throw new Error('No session.');
    return { token, deviceId: opened.device.id };
}

/* An account with the step off, signed in on one device and on `others` more. */
async function plain(others = 0) {
    const email = `${randomUUID()}@hushos.test`;
    const { user, workspaceId } = await registered(email);
    const session = await signIn(user.id);
    for (let index = 0; index < others; index++) await signIn(user.id);
    return { userId: user.id, email, workspaceId, session, credentialVersion: 1 };
}

const startApp = async (userId: string, step?: twoStep.SessionStep) => {
    const id = randomUUID();
    const started = await twoStep.startTotpFactor({ id, userId, ...SEALED, step });
    if (started.status !== 'ok') throw new Error(`Start ${started.status}.`);
    return id;
};
type Who = Awaited<ReturnType<typeof plain>>;
const asked = (who: Who) => ({
    userId: who.userId,
    sessionTokenHash: who.session.token,
    credentialVersion: 1,
});

/* The same with the step on: an app and ten backup codes. */
async function stepped() {
    const who = await plain();
    const factorId = await startApp(who.userId);
    const on = await twoStep.confirmTotpFactor({
        ...asked(who),
        factorId,
        step: 1_000,
        backupCodes: CODES,
    });
    if (on.status !== 'ok') throw new Error(`Confirmation ${on.status}.`);
    return { ...who, factorId };
}

/* A step token with a slot taken for `spend`: a sign-in's, or bound to the account's session. */
async function proof(
    who: Who,
    spend: twoStep.StepSpend,
    purpose: 'login' | TwoStepSessionPurpose = 'two-step',
): Promise<twoStep.SessionStep & { attempt: twoStep.StepAttempt }> {
    const tokenHash = sha256(randomUUID());
    const signedIn = purpose === 'login' ? null : who.session.token;
    const common = {
        tokenHash,
        userId: who.userId,
        credentialVersion: 1,
        expiresAt: new Date(Date.now() + 5 * MINUTE),
    };
    await twoStep.createStepAttempt(
        purpose === 'login'
            ? { ...common, purpose, previousTokenHash: null }
            : { ...common, purpose, sessionTokenHash: who.session.token },
    );
    const taken = await twoStep.takeStepAnswer({
        tokenHash,
        method: spend.method,
        purpose,
        sessionTokenHash: signedIn,
    });
    if (taken.status !== 'ok') throw new Error(`No slot: ${taken.status}.`);
    return { tokenHash, spend, sessionTokenHash: signedIn ?? bytes(32), attempt: taken.attempt };
}

/* A confirmed method of `kind` beside the account's app. */
async function another(userId: string, kind: 'webauthn' | 'device') {
    const [row] = await db
        .insert(twoStepFactors)
        .values({
            userId,
            kind,
            confirmedAt: new Date(),
            ...(kind === 'webauthn' ? { name: 'Security key', ...KEY } : {}),
        })
        .returning({ id: twoStepFactors.id });
    return row!.id;
}

/* A second device that may approve, on the account for a month: its key, and a session that passed the step. */
async function approver(userId: string) {
    const opened = await twoStep.openSteppedSession({
        ...(await proof({ userId } as Who, PHRASE, 'login')),
        session: newSession(),
    });
    if (opened.status !== 'ok') throw new Error(`Step ${opened.status}.`);
    return keyed(opened.device.id);
}
async function keyed(deviceId: string) {
    const { publicKey } = generateKeyPairSync('ed25519');
    await db
        .update(accountDevices)
        .set({
            kind: 'web',
            signingPublicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'),
            approvedAt: new Date(Date.now() - 30 * 24 * HOUR),
        })
        .where(eq(accountDevices.id, deviceId));
    return deviceId;
}
const sessionOf = async (deviceId: string) =>
    (
        await db.execute<{ token: Buffer }>(
            sql`select token_hash as token from sessions where device_id = ${deviceId}`,
        )
    ).rows[0]!.token;

/* A sign-in that asked another device: the account, the request, and the device that may answer. */
async function askedDevice() {
    const who = await stepped();
    await another(who.userId, 'device');
    const approverId = await approver(who.userId);
    const { tokenHash } = await proof(who, PHRASE, 'login');
    const made = await twoStep.createDeviceRequest({ tokenHash, commitment: bytes(32) });
    if (made.status !== 'ok') throw new Error(`Request ${made.status}.`);
    return { who, tokenHash, requestId: made.id, approverToken: await sessionOf(approverId) };
}

/* The pending method another device approved, up to the code typed on this one. */
async function approvedSetup(who: Who, step?: twoStep.SessionStep) {
    await keyed(who.session.deviceId);
    const [other] = await db
        .select({ id: accountDevices.id })
        .from(accountDevices)
        .where(
            sql`${accountDevices.userId} = ${who.userId} and ${accountDevices.id} <> ${who.session.deviceId}`,
        )
        .orderBy(asc(accountDevices.createdAt))
        .limit(1);
    const approverId = await keyed(other!.id);
    const tokenHash = sha256(randomUUID());
    const started = await twoStep.startDeviceFactor({
        ...asked(who),
        tokenHash,
        expiresAt: new Date(Date.now() + 5 * MINUTE),
        step,
    });
    if (started.status !== 'ok') throw new Error(`Start ${started.status}.`);
    const made = await twoStep.createDeviceRequest({
        tokenHash,
        commitment: bytes(32),
        approverDeviceId: approverId,
    });
    if (made.status !== 'ok') throw new Error(`Request ${made.status}.`);
    // As an approval leaves it: the signature was checked where it was given.
    await db
        .update(twoStepDeviceRequests)
        .set({
            state: 'approved',
            approverDeviceId: approverId,
            approverKey: bytes(32),
            deviceKey: bytes(32),
            nonce: bytes(32),
            signature: bytes(64),
            codeHash: deviceTurnOnCodeDigest(made.id, '47 river'),
        })
        .where(eq(twoStepDeviceRequests.id, made.id));
    return (code: string, telling: Telling, removeOthers = false) =>
        twoStep.confirmDeviceFactor({
            ...asked(who),
            factorId: started.id,
            tokenHash,
            requestId: made.id,
            code,
            backupCodes: CODES,
            removeOthers,
            telling,
        });
}

async function registration(who: Who, step?: twoStep.SessionStep) {
    const tokenHash = sha256(randomUUID());
    const started = await twoStep.startKeyRegistration({
        ...asked(who),
        tokenHash,
        challenge: bytes(32),
        expiresAt: new Date(Date.now() + 5 * MINUTE),
        step,
    });
    if (started.status !== 'ok') throw new Error(`Start ${started.status}.`);
    return (telling: Telling, removeOthers = false) =>
        twoStep.addWebauthnFactor({
            ...asked(who),
            registrationTokenHash: tokenHash,
            name: 'Security key',
            backupCodes: CODES,
            removeOthers,
            telling,
            ...KEY,
        });
}

async function recovering(who: Who) {
    const verification = sha256(randomUUID());
    const enrollmentTokenHash = sha256(randomUUID());
    await auth.createEnrollment({
        purpose: 'recover',
        email: who.email,
        normalizedEmail: who.email,
        verificationTokenHash: verification,
        expiresAt: new Date(Date.now() + HOUR),
    });
    const verified = await auth.verifyEnrollment(
        verification,
        enrollmentTokenHash,
        new Date(Date.now() + HOUR),
    );
    return { enrollmentId: verified!.id, enrollmentTokenHash };
}

const failures = (userId: string, consecutiveFailures: number) =>
    db.update(twoStepState).set({ consecutiveFailures }).where(eq(twoStepState.userId, userId));
/* A gated change's step carries how it is told of, beside the change's own. */
const using = (step: twoStep.SessionStep, telling: Telling) => ({ ...step, telling });

type Told = [kind: string, data?: Record<string, unknown>];
type Line = [kind: string, method?: TwoStepMethod | null];
type Change = {
    does: string;
    /* The account ready for the change, and the change itself. */
    ready: () => Promise<(telling: Telling) => Promise<unknown>>;
    answers: unknown;
    events: Told[];
    lines: Line[];
};

const removes =
    (kind: 'totp' | 'webauthn' | 'device', spend: twoStep.StepSpend = PHRASE) =>
    async () => {
        const who = await stepped();
        const factorId = kind === 'totp' ? who.factorId : await another(who.userId, kind);
        if (kind === 'totp') await another(who.userId, 'webauthn');
        const step = await proof(who, spend);
        return (telling: Telling) =>
            twoStep.removeFactor({
                userId: who.userId,
                factorId,
                step: using(step, telling),
                telling,
            });
    };
const signsIn = (spend: twoStep.StepSpend) => async () => {
    const step = await proof(await stepped(), spend, 'login');
    const session = newSession();
    return (telling: Telling) => twoStep.openSteppedSession({ ...step, session, telling });
};
const secures = (action: 'password' | 'recovery-key' | 'master-key') => async () => {
    const who = await plain();
    const keyVersion = action === 'master-key' ? 2 : 1;
    const [identity] = await db
        .select()
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, who.userId));
    const { userId: _userId, ...kept } = identity!;
    const grants = await db
        .select()
        .from(workspaceKeys)
        .where(eq(workspaceKeys.userId, who.userId));
    return (telling: Telling) =>
        auth.changeAccountSecurity({
            ...asked(who),
            action,
            registrationRecord: 'record-2',
            envelope: envelope(keyVersion),
            ...(action === 'password' ? {} : { recovery: recovery(keyVersion) }),
            ...(action === 'master-key'
                ? {
                      identity: kept,
                      workspaces: grants.map(({ userId: _of, workspaceId: id, ...grant }) => ({
                          id,
                          grant: { ...grant, keyVersion },
                      })),
                  }
                : {}),
            telling,
        });
};
const fails =
    (from: number, purpose: 'login' | TwoStepSessionPurpose, method: TwoStepMethod = 'totp') =>
    async () => {
        const who = await stepped();
        await failures(who.userId, from);
        // A session's failures are its device's own; a sign-in that proved none counts for the account.
        await db.update(accountDevices).set({ twoStepFailures: from });
        const { attempt } = await proof(who, PHRASE, purpose);
        return (telling: Telling) =>
            twoStep.recordStepFailure(attempt, { method, telling, counter: method === 'webauthn' });
    };
const denies = (reason: 'denied' | 'not-me' | 'mismatch') => async () => {
    const { requestId, approverToken } = await askedDevice();
    return (telling: Telling) =>
        twoStep.denyDeviceRequest({ sessionTokenHash: approverToken, requestId, reason, telling });
};

const ok = expect.objectContaining({ status: 'ok' });
const CHANGES: Change[] = [
    ...([false, true] as const).flatMap((removeOthers): Change[] => {
        const removed: Told[] = removeOthers ? [['devices-removed', { count: 2 }]] : [];
        const beside = removeOthers ? ', and removes the other devices' : '';
        return [
            {
                does: `an app turns the step on${beside}`,
                ready: async () => {
                    const who = await plain(2);
                    const factorId = await startApp(who.userId);
                    return (telling) =>
                        twoStep.confirmTotpFactor({
                            ...asked(who),
                            factorId,
                            step: 1_000,
                            backupCodes: CODES,
                            removeOthers,
                            telling,
                        });
                },
                answers: ok,
                events: [['two-step-on'], ...removed],
                lines: [['two-step-on', 'totp']],
            },
            {
                does: `a key turns the step on${beside}`,
                ready: async () => {
                    const add = await registration(await plain(2));
                    return (telling) => add(telling, removeOthers);
                },
                answers: ok,
                events: [['two-step-on'], ...removed],
                lines: [['two-step-on', 'webauthn']],
            },
            {
                does: `another device turns the step on${beside}`,
                ready: async () => {
                    // The device that approves stays, so one more than for the others.
                    const confirm = await approvedSetup(await plain(3));
                    return (telling) => confirm('47 river', telling, removeOthers);
                },
                answers: ok,
                events: [['two-step-on'], ...removed],
                lines: [['two-step-on', 'device']],
            },
        ];
    }),
    {
        does: 'an app replaces the one before',
        ready: async () => {
            const who = await stepped();
            const factorId = await startApp(who.userId, await proof(who, PHRASE));
            return (telling) =>
                twoStep.confirmTotpFactor({ ...asked(who), factorId, step: 1_001, telling });
        },
        answers: ok,
        events: [['two-step-app-added']],
        lines: [['method-added', 'totp']],
    },
    {
        does: 'a key is added',
        ready: async () => {
            const who = await stepped();
            return registration(who, await proof(who, PHRASE));
        },
        answers: ok,
        events: [['two-step-key-added']],
        lines: [['method-added', 'webauthn']],
    },
    {
        does: 'approving on another device is added',
        ready: async () => {
            const who = await stepped();
            await approver(who.userId);
            const confirm = await approvedSetup(who, await proof(who, PHRASE));
            return (telling) => confirm('47 river', telling);
        },
        answers: ok,
        events: [['two-step-device-added']],
        lines: [['method-added', 'device']],
    },
    {
        does: 'the app is removed, and with it the default',
        ready: removes('totp', CODE),
        answers: ok,
        events: [['backup-code-used', { left: 9 }], ['two-step-app-removed']],
        lines: [
            ['backup-code-used', 'backup'],
            ['method-removed', 'totp'],
            ['default-changed', 'webauthn'],
        ],
    },
    {
        does: 'a key is removed with the phrase',
        ready: removes('webauthn'),
        answers: ok,
        events: [['phrase-used'], ['two-step-key-removed']],
        lines: [
            ['phrase-used', 'phrase'],
            ['method-removed', 'webauthn'],
        ],
    },
    {
        does: 'approving on another device is removed, with a phrase made a moment ago',
        ready: removes('device', { method: 'phrase', fresh: true }),
        answers: ok,
        events: [['two-step-device-removed']],
        lines: [
            ['phrase-used', 'phrase'],
            ['method-removed', 'device'],
        ],
    },
    {
        does: 'the last method is removed with a backup code',
        ready: async () => {
            const who = await stepped();
            const step = await proof(who, CODE);
            return (telling) =>
                twoStep.removeFactor({
                    userId: who.userId,
                    factorId: who.factorId,
                    step: using(step, telling),
                    telling,
                });
        },
        answers: expect.objectContaining({ status: 'ok', turnedOff: true }),
        events: [['two-step-off']],
        lines: [
            ['backup-code-used', 'backup'],
            ['two-step-off', 'totp'],
        ],
    },
    {
        does: 'new backup codes are made with one of the old',
        ready: async () => {
            const who = await stepped();
            const step = await proof(who, CODE);
            const hashes = CODES.hashes.map((_, index) => fixed(`next:${index}`, 32));
            return (telling) =>
                twoStep.replaceBackupCodes({
                    userId: who.userId,
                    keyId: CODES.keyId,
                    hashes,
                    step: using(step, telling),
                    telling,
                });
        },
        answers: ok,
        events: [['backup-codes-made']],
        lines: [['backup-code-used', 'backup'], ['backup-codes-made']],
    },
    {
        does: 'the default is changed',
        ready: async () => {
            const who = await stepped();
            await another(who.userId, 'webauthn');
            // The log is all it is told in: it changes an order.
            return () => twoStep.setDefaultKind({ ...asked(who), kind: 'webauthn' });
        },
        answers: { status: 'ok', changed: true },
        events: [],
        lines: [['default-changed', 'webauthn']],
    },
    {
        does: 'a sign-in with an app’s code',
        ready: async () => {
            const who = await stepped();
            const spend = { method: 'totp', factorId: who.factorId, step: 1_001 } as const;
            const step = await proof(who, spend, 'login');
            const session = newSession();
            return (telling) => twoStep.openSteppedSession({ ...step, session, telling });
        },
        answers: ok,
        events: [],
        lines: [['sign-in', 'totp']],
    },
    {
        does: 'a sign-in with a backup code',
        ready: signsIn(CODE),
        answers: ok,
        events: [['backup-code-used', { left: 9 }]],
        lines: [['sign-in', 'backup']],
    },
    {
        does: 'a sign-in with the phrase',
        ready: signsIn(PHRASE),
        answers: ok,
        events: [['phrase-used']],
        lines: [['sign-in', 'phrase']],
    },
    {
        does: 'the phrase is replaced',
        ready: secures('recovery-key'),
        answers: true,
        events: [['phrase-replaced']],
        lines: [],
    },
    {
        does: 'the account key is rotated',
        ready: secures('master-key'),
        answers: true,
        events: [['account-key-rotated']],
        lines: [],
    },
    {
        does: 'the password is changed',
        ready: secures('password'),
        answers: true,
        events: [],
        lines: [],
    },
    {
        does: 'the password is reset with the phrase',
        ready: async () => {
            const who = await plain();
            const enrollment = await recovering(who);
            return (telling) =>
                auth.resetAccountPassword({
                    userId: who.userId,
                    ...enrollment,
                    credentialVersion: 1,
                    registrationRecord: 'record-2',
                    profileVersion: 1,
                    serverSetupId: 'primary',
                    envelope: envelope(),
                    recovery: recovery(),
                    telling,
                });
        },
        answers: expect.objectContaining({ email: expect.any(String) }),
        events: [['password-reset']],
        lines: [],
    },
    {
        does: 'a wrong answer at a sign-in, the first',
        ready: fails(0, 'login'),
        answers: expect.objectContaining({ status: 'counted', consecutiveFailures: 1 }),
        events: [],
        lines: [['step-failed', 'totp']],
    },
    {
        does: 'the fifth wrong answer in a row at a sign-in',
        ready: fails(4, 'login'),
        answers: expect.objectContaining({ status: 'counted', consecutiveFailures: 5 }),
        events: [['step-failed']],
        lines: [['step-failed', 'totp']],
    },
    {
        does: 'the fifth wrong answer in a row at a change',
        ready: fails(4, 'password'),
        answers: expect.objectContaining({ status: 'counted', consecutiveFailures: 5 }),
        events: [['change-step-failed']],
        lines: [['step-failed', 'totp']],
    },
    {
        does: 'the hundredth wrong answer in a row, which freezes the app',
        ready: fails(99, 'login', 'phrase'),
        answers: expect.objectContaining({ status: 'counted', froze: true }),
        events: [['step-failed'], ['totp-frozen']],
        lines: [
            ['step-failed', 'phrase'],
            ['totp-frozen', 'totp'],
        ],
    },
    {
        does: 'a key’s counter that did not go up',
        ready: fails(0, 'login', 'webauthn'),
        answers: expect.objectContaining({ status: 'counted' }),
        events: [['key-counter']],
        lines: [
            ['key-counter', 'webauthn'],
            ['step-failed', 'webauthn'],
        ],
    },
    {
        // Refused in the change's own transaction, and counted in one of its own.
        does: 'a key’s counter found used as the session is opened',
        ready: async () => {
            const who = await stepped();
            const factorId = await another(who.userId, 'webauthn');
            await failures(who.userId, 4);
            const spend = { method: 'webauthn', factorId, signCount: 5, backedUp: false } as const;
            const step = await proof(who, spend, 'login');
            const session = newSession();
            return (telling) => twoStep.openSteppedSession({ ...step, session, telling });
        },
        answers: expect.objectContaining({ status: 'spent', counter: true }),
        events: [['key-counter'], ['step-failed']],
        lines: [
            ['key-counter', 'webauthn'],
            ['step-failed', 'webauthn'],
        ],
    },
    {
        does: 'another device says Deny',
        ready: denies('denied'),
        answers: ok,
        events: [],
        lines: [['step-failed', 'device']],
    },
    {
        does: 'another device says This wasn’t me',
        ready: denies('not-me'),
        answers: ok,
        events: [['step-failed']],
        lines: [['step-failed', 'device']],
    },
    {
        does: 'a wrong code from the device that approved',
        ready: async () => {
            const who = await plain(1);
            await db.update(accountDevices).set({ twoStepFailures: 4 });
            const confirm = await approvedSetup(who);
            return (telling) => confirm('48 river', telling);
        },
        answers: expect.objectContaining({ status: 'code' }),
        events: [['change-step-failed']],
        lines: [['step-failed', 'device']],
    },
    {
        does: 'a request nobody answered',
        ready: async () => {
            const { who, tokenHash } = await askedDevice();
            await failures(who.userId, 4);
            await db.delete(twoStepAttempts).where(eq(twoStepAttempts.tokenHash, tokenHash));
            return (telling) => twoStep.settleDeviceRequests(who.userId, undefined, telling);
        },
        answers: [expect.objectContaining({ reason: 'expired', consecutiveFailures: 5 })],
        events: [['step-failed']],
        lines: [['step-failed', 'device']],
    },
];

/* Everything these changes touch, row for row: what a change that did not happen leaves as it was. */
async function everything() {
    const tables = [
        'account_devices',
        'account_enrollments',
        'account_identities',
        'account_keys',
        'account_recovery_keys',
        'account_security_events',
        'auth_rate_limits',
        'notification_events',
        'opaque_credentials',
        'sessions',
        'two_step_attempts',
        'two_step_backup_codes',
        'two_step_device_requests',
        'two_step_factors',
        'two_step_key_registrations',
        'two_step_state',
        'workspace_keys',
    ];
    const rows: Record<string, unknown> = {};
    for (const table of tables)
        rows[table] = (
            await db.execute<{ row: unknown }>(
                sql.raw(`select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`),
            )
        ).rows;
    return rows;
}

/* Runs `work` while `table` takes no new row, as when the database fails in the middle of a change. */
async function refusing<T>(table: string, work: () => Promise<T>) {
    await db.execute(
        sql.raw(`create or replace function refuse_row() returns trigger language plpgsql
                 as $$ begin raise exception 'refused'; end $$`),
    );
    await db.execute(
        sql.raw(`create trigger refuse_row before insert on ${table}
                 for each row execute function refuse_row()`),
    );
    try {
        return await work();
    } finally {
        await db.execute(sql.raw(`drop trigger refuse_row on ${table}`));
    }
}

const events = async () =>
    db.select().from(notificationEvents).orderBy(asc(notificationEvents.seq));
const lines = async () =>
    db
        .select()
        .from(accountSecurityEvents)
        .orderBy(asc(accountSecurityEvents.createdAt), asc(accountSecurityEvents.id));

beforeEach(resetDatabase);
afterAll(closeDatabase);

describe('a change, its event and its line', () => {
    test.each(CHANGES)('$does', async (change) => {
        const run = await change.ready();
        // Whatever getting ready told: only what the change itself tells is looked at.
        await db.delete(notificationEvents);
        await db.delete(accountSecurityEvents);
        const before = await everything();

        if (change.events.length) {
            await expect(
                refusing('notification_events', () => run({ notify: true })),
            ).rejects.toThrow();
            expect(await everything()).toEqual(before);
        }
        if (change.lines.length) {
            await expect(
                refusing('account_security_events', () => run({ notify: true })),
            ).rejects.toThrow();
            expect(await everything()).toEqual(before);
        }

        const owed: OwedNotice[] = [];
        // On one connection: a second asked for in the middle would wait for ever on a busy server.
        const answered = await onLastConnection(() =>
            run({ notify: true, told: (notice) => owed.push(notice) }),
        );
        expect(answered).toEqual(change.answers);
        const stored = await events();
        expect(stored.map(({ kind, data }) => [kind, data])).toEqual(
            change.events.map(([kind, data = {}]) => [kind, data]),
        );
        expect((await lines()).map(({ kind, method }) => [kind, method])).toEqual(
            change.lines.map(([kind, method = null]) => [kind, method]),
        );
        // The caller is handed each event once, by its id, to mail and ping.
        expect(owed).toEqual(
            stored.map(({ id, userId, kind, data }) => ({ userId, kind, data, eventId: id })),
        );
    });

    test('a server that keeps no notices stores no event, and still owes the mail and writes the lines', async () => {
        for (const change of CHANGES) {
            await resetDatabase();
            const run = await change.ready();
            await db.delete(accountSecurityEvents);
            const owed: OwedNotice[] = [];
            await run({ notify: false, told: (notice) => owed.push(notice) });
            expect(await events(), change.does).toEqual([]);
            expect(
                owed.map(({ kind, eventId }) => [kind, eventId]),
                change.does,
            ).toEqual(change.events.map(([kind]) => [kind, null]));
            expect(
                (await lines()).map(({ kind }) => kind),
                change.does,
            ).toEqual(change.lines.map(([kind]) => kind));
        }
    }, 120_000);

    test('a line names the device that answered, and a sign-in the device it opened', async () => {
        const who = await stepped();
        await db.delete(accountSecurityEvents);
        await twoStep.replaceBackupCodes({
            userId: who.userId,
            ...CODES,
            step: await proof(who, CODE),
        });
        const opened = await twoStep.openSteppedSession({
            ...(await proof(who, PHRASE, 'login')),
            session: newSession(),
        });
        if (opened.status !== 'ok') throw new Error(`Step ${opened.status}.`);
        expect((await lines()).map(({ kind, deviceId }) => [kind, deviceId])).toEqual([
            ['backup-code-used', who.session.deviceId],
            ['backup-codes-made', null],
            ['sign-in', opened.device.id],
        ]);
    });
});

test.each([CODE, PHRASE])(
    'a deletion tried and then made with a $method answer tells nothing: the account goes with its log',
    async (spend) => {
        const who = await stepped();
        const before = [await lines(), await events()];
        const owed: OwedNotice[] = [];
        const telling = { notify: true, told: (notice: OwedNotice) => owed.push(notice) };
        const step = using(await proof(who, spend, 'delete'), telling);
        const input = { ...asked(who), twoStep: step };
        for (const rehearse of ['checks', 'all'] as const)
            expect(await auth.deleteAccount({ ...input, rehearse })).toBe(true);
        expect([await lines(), await events()]).toEqual(before);
        expect(await auth.deleteAccount(input)).toBe(true);
        expect(owed).toEqual([]);
    },
);

describe('what is told of a failure is bounded', () => {
    test('ten lines and one notice of each form an hour, however many fail; This wasn’t me is told every time', async () => {
        const who = await stepped();
        await failures(who.userId, 10);
        await db.update(accountDevices).set({ twoStepFailures: 10 });
        await db.delete(accountSecurityEvents);
        const owed: string[] = [];
        const telling = { notify: true, told: ({ kind }: OwedNotice) => owed.push(kind) };
        for (let index = 0; index < 6; index++)
            for (const purpose of ['login', 'two-step'] as const) {
                const { attempt } = await proof(who, PHRASE, purpose);
                await twoStep.recordStepFailure(attempt, { method: 'phrase', telling });
            }
        expect(await lines()).toHaveLength(10);
        expect(owed).toEqual(['step-failed', 'change-step-failed']);
        expect((await events()).map(({ kind }) => kind)).toEqual(owed);

        await another(who.userId, 'device');
        const approverId = await approver(who.userId);
        const { tokenHash } = await proof(who, PHRASE, 'login');
        const made = await twoStep.createDeviceRequest({ tokenHash, commitment: bytes(32) });
        if (made.status !== 'ok') throw new Error(`Request ${made.status}.`);
        await twoStep.denyDeviceRequest({
            sessionTokenHash: await sessionOf(approverId),
            requestId: made.id,
            reason: 'not-me',
            telling,
        });
        expect(owed).toEqual(['step-failed', 'change-step-failed', 'step-failed']);
    });

    test('past ten notices about devices in an hour, the step still turns on and the devices still go, untold', async () => {
        const who = await plain(1);
        for (let index = 0; index < 10; index++)
            expect(await auth.consumeDeviceNotice(who.userId)).toBe(true);
        const factorId = await startApp(who.userId);
        expect(
            await twoStep.confirmTotpFactor({
                ...asked(who),
                factorId,
                step: 1_000,
                backupCodes: CODES,
                removeOthers: true,
                telling: { notify: true },
            }),
        ).toMatchObject({ status: 'ok', devicesRemoved: 1 });
        expect((await events()).map(({ kind }) => kind)).toEqual(['two-step-on']);
    });

    test('a sweep meets one account that cannot be told and goes on: that one owes nothing, the others are told', async () => {
        const [first, second] = [await askedDevice(), await askedDevice()];
        for (const { who } of [first, second]) await failures(who.userId, 4);
        await db.update(twoStepDeviceRequests).set({
            createdAt: new Date(Date.now() - 2 * MINUTE),
            expiresAt: new Date(Date.now() - MINUTE),
        });
        await db.execute(
            sql.raw(`create function refuse_one() returns trigger language plpgsql as $$ begin
                     if new.user_id = '${first.who.userId}' then raise exception 'refused'; end if;
                     return null; end $$`),
        );
        // At the commit, after everything of that account was written and said.
        await db.execute(
            sql.raw(`create constraint trigger refuse_one after insert on notification_events
                     deferrable initially deferred for each row execute function refuse_one()`),
        );
        const owed: OwedNotice[] = [];
        const failed: string[] = [];
        try {
            await twoStep.settleDeviceRequests(
                undefined,
                (accounts) => failed.push(...accounts.map(({ userId }) => userId)),
                { notify: true, told: (notice) => owed.push(notice) },
            );
        } finally {
            await db.execute(sql.raw('drop trigger refuse_one on notification_events'));
            await db.execute(sql.raw('drop function refuse_one()'));
        }
        expect(failed).toEqual([first.who.userId]);
        expect(owed.map(({ userId, kind }) => [userId, kind])).toEqual([
            [second.who.userId, 'step-failed'],
        ]);
    });
});

describe('waiting', () => {
    test('the sweep of ended budgets passes one a change holds, and does not wait for it', async () => {
        const bucket = sha256('held');
        await auth.consumeRateLimit(bucket, 1, HOUR);
        await auth.consumeRateLimit(sha256('free'), 1, HOUR);
        await db.update(authRateLimits).set({ expiresAt: new Date(Date.now() - MINUTE) });
        await db.transaction(async (tx) => {
            await tx.execute(
                sql`select 1 from ${authRateLimits} where ${authRateLimits.keyHash} = ${keyedHash(bucket)} for update`,
            );
            expect((await auth.cleanupExpired()).rateLimits).toBe(1);
        });
        expect((await auth.cleanupExpired()).rateLimits).toBe(1);
    }, 10_000);

    test('failures, changes and events of one account at the same moment all end, and events commit in order', async () => {
        const who = await stepped();
        // Past the fifth already, and at changes: the sign-ins below that pass start over the
        // account's count and not this device's, whichever comes first.
        await db.update(accountDevices).set({ twoStepFailures: 10 });
        const wrong = await Promise.all(Array.from({ length: 6 }, () => proof(who, PHRASE)));
        const codes = CODES.hashes
            .slice(0, 6)
            .map((codeHash): twoStep.StepSpend => ({ method: 'backup', codeHash }));
        const right = await Promise.all(codes.map((spend) => proof(who, spend, 'login')));
        const { recordEvent } = await import('./notifications');
        const telling = { notify: true };
        await Promise.all([
            ...wrong.map(({ attempt }) => twoStep.recordStepFailure(attempt, { telling })),
            ...right.map((step) =>
                twoStep.openSteppedSession({ ...step, session: newSession(), telling }),
            ),
            ...right.map(() =>
                recordEvent({ userId: who.userId, kind: 'approval-request', data: {} }),
            ),
        ]);
        const kinds = (await events()).map(({ kind }) => kind);
        expect(kinds.filter((kind) => kind === 'backup-code-used')).toHaveLength(6);
        expect(kinds.filter((kind) => kind === 'change-step-failed')).toHaveLength(1);
        expect(kinds.filter((kind) => kind === 'approval-request')).toHaveLength(6);
        // Each code's event counts what was left when it was used: nine, then eight, in that order.
        expect(
            (await events()).flatMap(({ kind, data }) =>
                kind === 'backup-code-used' ? [(data as { left: number }).left] : [],
            ),
        ).toEqual([9, 8, 7, 6, 5, 4]);
    }, 30_000);
});
