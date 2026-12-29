import { pingDevices } from '@hushos/auth/push';
import { takeoverNoticesRepository as notices } from '@hushos/db';
import type { sendTakeoverMail } from '@hushos/emails/takeover';
import { createLogger, log, sanitizeFailure } from '@hushos/logging';
import type { Job } from 'pg-boss';
import type { JobPayloads, queues } from '../client';
import { failed } from './failed';

/*
 * What a family's stand-in taking over owes its members (docs/groups-design.md 3.7, "Who is told"): the
 * reminders as their time comes, the pushes, the mails, and what follows from those
 * (packages/db/src/takeover-notices.ts). Each minute; with nobody taking over it reads two small tables by an
 * index. One wide event a run that did something.
 *
 * The mail module and the app origin are loaded here, not with the worker: both read settings when they load,
 * and a worker an operator gave none must still start. Without them the pushes go to the phones and no mail
 * does, and no reminder is written: then nobody takes over, since the managers couldn't hear of it.
 */
export async function groupsTakeoverNotices(
    job: Job<JobPayloads[typeof queues.groupsTakeoverNotices]>,
) {
    const event = createLogger({ job: { id: job.id, queue: job.name } });
    let did = false;
    try {
        const { send, appOrigin, failure } = await settings();
        const expired = await notices.dropOldTakeoverNotices();
        const time = send ? await notices.remindTakeovers() : { done: 0, failure: undefined };
        // Before anything goes, so that what has come true since the last run is said and not what it replaces.
        const before = await notices.passTakeovers();
        const pushes = await notices.sendTakeoverPushes((push) =>
            pingDevices(push, push.kind, appOrigin),
        );
        const mails = send
            ? await notices.sendTakeoverMails((notice) => {
                  const { kind } = notice;
                  // Never owed by mail (oweNamed, oweStopped), and always with a date while it runs.
                  if (kind === 'named' || kind === 'stopped')
                      throw new Error(`No mail says ${kind}.`);
                  return send(notice.email, {
                      kind,
                      toStandIn: notice.as === 'stand-in',
                      groupName: notice.groupName,
                      standIn: notice.standIn,
                      readyAt: notice.readyAt ?? new Date(),
                      appOrigin: appOrigin!,
                  });
              })
            : { mailed: 0, dropped: 0, failed: 0, failure: undefined };
        const after = await notices.passTakeovers();
        const counts = {
            reminded: time.done,
            out: before.out + after.out,
            ready: before.ready + after.ready,
            pushed: pushes.pushed,
            mailed: mails.mailed,
            dropped: pushes.dropped + mails.dropped,
            failed: pushes.failed + mails.failed,
            expired,
        };
        const cause =
            time.failure ?? before.failure ?? pushes.failure ?? mails.failure ?? after.failure;
        did = Object.values(counts).some(Boolean) || Boolean(cause);
        event.set({ takeovers: counts, ...(cause ? { failure: sanitizeFailure(cause) } : {}) });
        await sayWaiting(failure ?? mails.failure);
        return counts;
    } catch (error) {
        did = true;
        throw failed(event, error);
    } finally {
        if (did) event.emit();
    }
}

async function settings(): Promise<{
    send: typeof sendTakeoverMail | null;
    appOrigin: string | null;
    failure?: unknown;
}> {
    let appOrigin: string | null = null;
    try {
        appOrigin = (await import('@hushos/env/app')).appEnv.APP_ORIGIN;
        (await import('@hushos/emails/server')).checkEmailSettings();
        return { send: (await import('@hushos/emails/takeover')).sendTakeoverMail, appOrigin };
    } catch (failure) {
        return { send: null, appOrigin, failure };
    }
}

const DAY_MS = 24 * 60 * 60 * 1000;
let saidAt = -Infinity;
/*
 * Once a day, and as a worker starts: how many families have a take-over whose mails don't go out. Every other
 * failure is tried again by itself; this one is an operator's to mend.
 */
async function sayWaiting(cause: unknown) {
    if (Date.now() - saidAt < DAY_MS) return;
    const families = await notices.takeoversWithoutMail();
    if (!families) return;
    saidAt = Date.now();
    log.error({
        message:
            'Mails about a family’s take-over are not going out: check the worker’s email settings and APP_ORIGIN',
        takeovers: { families },
        ...(cause ? { failure: sanitizeFailure(cause) } : {}),
    });
}
