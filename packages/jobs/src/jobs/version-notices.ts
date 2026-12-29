import { versionNoticesRepository } from '@hushos/db';
import { createLogger, sanitizeFailure } from '@hushos/logging';
import type { Job } from 'pg-boss';
import { failed } from './failed';

/* Loaded with the first run and not with the worker, which starts without email settings too (jobs/groups.ts). */
async function versionsMail() {
    try {
        const { checkEmailSettings, sendVersionsGoing } = await import('@hushos/emails/server');
        checkEmailSettings();
        const { appEnv } = await import('@hushos/env/app');
        return (notice: versionNoticesRepository.VersionNotice) =>
            sendVersionsGoing(notice.email, {
                kind: notice.kind,
                deletedFrom: day.format(notice.deletedFrom),
                appUrl: appEnv.APP_ORIGIN,
            });
    } catch (error) {
        return { failure: sanitizeFailure(error) };
    }
}
const day = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
});
const DAY_MS = 24 * 60 * 60 * 1000;
let saidUnsent = -Infinity;
/*
 * The emails about older versions that go once a plan has ended (packages/db version-notices.ts). Nothing goes before
 * they are out. A worker that can't send any says so once a day, and only while somebody is to be told.
 */
export async function driveVersionNotices(job: Job<unknown>) {
    const event = createLogger({ job: { id: job.id, queue: job.name } });
    const started = performance.now();
    try {
        const mail = await versionsMail();
        const send = typeof mail === 'function' ? mail : null;
        const { failure, ...done } = await versionNoticesRepository.tellOfEndedPlans({ send });
        event.set({ ...done, durationMs: Math.round(performance.now() - started) });
        if (failure) {
            event.set({ failure: sanitizeFailure(failure) });
            event.warn('Email about older versions not sent: tried again later');
        } else if (typeof mail !== 'function' && done.unsent && Date.now() - saidUnsent >= DAY_MS) {
            saidUnsent = Date.now();
            event.set(mail);
            event.warn(
                'Emails about older versions not sent: check the worker’s APP_ORIGIN and email settings, of which EMAIL_ADAPTER=log sends none. No version is deleted before they are',
            );
        }
        return done;
    } catch (error) {
        throw failed(event, error);
    } finally {
        event.emit();
    }
}
