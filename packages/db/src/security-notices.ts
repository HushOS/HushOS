import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from './client';
import { storeSecurityEvent } from './notifications';
import { consumeRateLimit } from './rate-limits';
import {
    accountDevices,
    accountSecurityEvents,
    type NotificationData,
    type NotificationKind,
    type TwoStepFactorKind,
    type TwoStepMethod,
    type TwoStepPurpose,
} from './schema';
import type { Executor, Tx } from './sessions';

/*
 * What tells an account of a change to its sign-in (docs/two-step-design.md 7): the event its
 * devices fetch, and the line of its security log. Each one that applies is written in the
 * transaction of the change, so the change is never there without them, nor they without it, and
 * one that is refused or rolled back leaves none. Some changes have only an event (a password
 * reset, a new phrase or account key, the other devices removed), some only a line (the default
 * changed, a sign-in with an app, a key or another device, a wrong answer too early or too late in
 * the hour for a notice). The email and the pings follow the commit and are the caller's.
 *
 * The caller holds the account's lock. The order: families, accounts by id, the account's rows,
 * its budgets, its registrations last.
 */

/* The notices that are stored here, each an event of the same kind as its email. */
type StoredKind = Extract<
    NotificationKind,
    | `two-step-${string}`
    | `backup-code${string}`
    | 'phrase-used'
    | 'phrase-replaced'
    | 'account-key-rotated'
    | 'password-reset'
    | 'step-failed'
    | 'change-step-failed'
    | 'totp-frozen'
    | 'key-counter'
    | 'devices-removed'
>;
type Notice = {
    [K in StoredKind]: { userId: string; kind: K; data: NotificationData[K] };
}[StoredKind];

/* A notice a change owes the account: `eventId` names its stored event, null where this server keeps none. */
export type OwedNotice = Notice & { eventId: string | null };

/*
 * How a change is told of. The repository doesn't read the server's settings, so the caller says
 * whether this server keeps notices for the account's devices (`notify`). `told` is handed each
 * notice the change owes, budgets already counted, inside the transaction: the caller mails and
 * pings it only once the change has committed.
 */
export type Telling = { notify?: boolean; told?: (notice: OwedNotice) => void };

/* Stores a notice's event with what it tells of, and hands the notice to the caller. */
export async function tell(tx: Tx, telling: Telling | undefined, notice: Notice) {
    const eventId = telling?.notify ? await storeSecurityEvent(tx, notice) : null;
    telling?.told?.({ ...notice, eventId });
}

/* ------------------------------------------------------------------------- */
/* The security log                                                           */
/* ------------------------------------------------------------------------- */

/*
 * What the log records so far: a sign-in that passed the step, a failed step after a correct
 * password, each change to the step (the default among them, with the kind it moved to as its
 * method), and a key whose counter did not go up. A line carries a kind of event and a kind of
 * method, never a name, an address or a browser.
 */
export const SECURITY_EVENT_KINDS = [
    'sign-in',
    'step-failed',
    'two-step-on',
    'two-step-off',
    'method-added',
    'method-removed',
    'backup-codes-made',
    'backup-code-used',
    'phrase-used',
    'totp-frozen',
    'default-changed',
    'key-counter',
] as const;
export type SecurityEventKind = (typeof SECURITY_EVENT_KINDS)[number];

/*
 * Writes one line, with what it tells of. The device is linked, with its kind as it stands now,
 * only when it is one of this account's own: a line never points at another account's device. The
 * time is the line's own and not the transaction's, so two lines of one change keep their order.
 */
export async function recordSecurityEvent(
    tx: Tx,
    input: {
        userId: string;
        kind: SecurityEventKind;
        method?: TwoStepMethod | null;
        deviceId?: string | null;
    },
) {
    const [device] = input.deviceId
        ? await tx
              .select({ id: accountDevices.id, kind: accountDevices.kind })
              .from(accountDevices)
              .where(
                  and(
                      eq(accountDevices.id, input.deviceId),
                      eq(accountDevices.userId, input.userId),
                  ),
              )
        : [];
    await tx.insert(accountSecurityEvents).values({
        userId: input.userId,
        kind: input.kind,
        method: input.method ?? null,
        deviceId: device?.id ?? null,
        deviceKind: device?.kind ?? null,
        createdAt: sql`clock_timestamp()`,
    });
}

/* ------------------------------------------------------------------------- */
/* Budgets                                                                    */
/* ------------------------------------------------------------------------- */

const HOUR_MS = 60 * 60_000;
/* How many failed-step lines one account's log takes in an hour. */
const FAILED_LINES_AN_HOUR = 10;
/* How many notices about an account's devices go out in an hour. */
const DEVICE_NOTICES_AN_HOUR = 10;

const withinBudget = (on: Executor, bucket: string, limit: number) =>
    consumeRateLimit(createHash('sha256').update(bucket).digest(), limit, HOUR_MS, on);

/* Takes one of the hour's notices about the account's devices, and says whether there was one left. */
export const consumeDeviceNotice = (userId: string, on: Executor = db) =>
    withinBudget(on, `auth:notice:${userId}`, DEVICE_NOTICES_AN_HOUR);

/* ------------------------------------------------------------------------- */
/* What several changes tell the same way                                     */
/* ------------------------------------------------------------------------- */

/* The notice of each kind of method added while the step was on already. */
const ADDED = {
    totp: 'two-step-app-added',
    webauthn: 'two-step-key-added',
    device: 'two-step-device-added',
} as const satisfies Record<TwoStepFactorKind, string>;

/*
 * A method was confirmed: it turned the step on, or was added to it. The other devices it removed
 * have a notice of their own, within the hour's budget of notices about devices.
 */
export async function tellMethodAdded(
    tx: Tx,
    { userId, telling }: { userId: string; telling?: Telling },
    done: { method: TwoStepFactorKind; turnedOn: boolean; devicesRemoved: number },
) {
    const { method, turnedOn, devicesRemoved: count } = done;
    await recordSecurityEvent(tx, {
        userId,
        kind: turnedOn ? 'two-step-on' : 'method-added',
        method,
    });
    await tell(tx, telling, { userId, kind: turnedOn ? 'two-step-on' : ADDED[method], data: {} });
    if (count > 0 && (await consumeDeviceNotice(userId, tx)))
        await tell(tx, telling, { userId, kind: 'devices-removed', data: { count } });
}

/*
 * What a counted wrong answer sets off:
 * - a log line, up to ten an hour for an account. Wrong phrase answers have no budget, so
 *   without the cap whoever has the password could bury every other line under these;
 * - from the fifth in a row (`notice`), the notice, once an hour for each of its two forms: a
 *   sign-in that failed says nobody got in; a change that failed came from a session that is in.
 *   `atOnce` sends it whatever the count and the hour: an owner just said **This wasn't me**, and
 *   only a device that may approve can say it, so nobody can flood with it;
 * - the freeze notice, when this failure froze the app;
 * - `counter`: a key answered with a counter that did not go up (docs/two-step-design.md 3), so it
 *   may have been copied. Once an hour: only the key itself, or a copy of it, can set this off.
 */
export async function tellFailure(
    tx: Tx,
    telling: Telling | undefined,
    input: {
        userId: string;
        purpose: TwoStepPurpose;
        method: TwoStepMethod | null;
        deviceId: string | null;
        notice: boolean;
        froze: boolean;
        atOnce?: boolean;
        counter?: boolean;
    },
) {
    const { userId, deviceId, method } = input;
    if (input.counter && (await withinBudget(tx, `auth:two-step:key-counter:${userId}`, 1))) {
        await recordSecurityEvent(tx, { userId, kind: 'key-counter', method, deviceId });
        await tell(tx, telling, { userId, kind: 'key-counter', data: {} });
    }
    if (await withinBudget(tx, `auth:two-step:failed-log:${userId}`, FAILED_LINES_AN_HOUR))
        await recordSecurityEvent(tx, { userId, kind: 'step-failed', method, deviceId });
    const kind = input.purpose === 'login' ? 'step-failed' : 'change-step-failed';
    if (
        input.atOnce ||
        (input.notice &&
            (await withinBudget(tx, `auth:two-step:failed-notice:${kind}:${userId}`, 1)))
    )
        await tell(tx, telling, { userId, kind, data: {} });
    if (input.froze) {
        await recordSecurityEvent(tx, { userId, kind: 'totp-frozen', method: 'totp' });
        await tell(tx, telling, { userId, kind: 'totp-frozen', data: {} });
    }
}
