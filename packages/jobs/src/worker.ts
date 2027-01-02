import {
    billingEnabled,
    setCutRetryQueue,
    setDissolveCancelQueue,
    setEndPersonalPlanQueue,
} from '@hushos/billing/server';
import { LATEST_MIGRATION, missingTablePrivileges, schemaState } from '@hushos/db';
import { initProcessLogger, log, sanitizeFailure } from '@hushos/logging';
import type { Job } from 'pg-boss';
import { createBoss, ensureQueues, queues, reportQueueError, type JobPayloads } from './client';
import { groupsEnv } from '@hushos/env/groups';
import { evidenceConfigured, replicaConfigured } from '@hushos/env/storage';
import { cleanupExpired } from './jobs/cleanup-expired';
import { groupsDissolveNotices, groupsPurgeDissolved } from './jobs/groups';
import { groupsTakeoverNotices } from './jobs/takeover-notices';
import { twoStepReseal } from './jobs/two-step';
import { driveVersionNotices } from './jobs/version-notices';
import { folderPingsOn, pingChangedFolders } from '@hushos/auth/folder-pings';
import { currentRelease, startReleaseTasks } from './jobs/release';
import {
    driveAuditObjects,
    driveAuditReplica,
    driveCleanHalves,
    driveAuditUsage,
    driveDeleteObjects,
    driveExpireUploads,
    driveFinishUploads,
    driveOrphanSweep,
    driveMakeRoom,
    drivePurge,
    driveRepairObjects,
    driveReplicate,
    driveReplicateLarge,
    driveTier,
    driveEndAddLinks,
    driveEndEditLinks,
    reportsEvidence,
    reportsRequests,
} from './jobs/drive';
import {
    cancelDissolvedFamilyPlan,
    endPersonalPlan,
    reconcileBilling,
    reissueGroupCut,
} from './jobs/reconcile-billing';
import { readOrderRefunds } from './jobs/read-refunds';
import { settleAffiliateCodes } from './jobs/settle-affiliates';

/*
 * The background worker: one process, started with `bun run --cwd packages/jobs start`
 * (source) or `bun worker.js` (the bundled entry that is the whole worker image).
 * It owns pg-boss maintenance and schedules; the web app only ever sends jobs.
 */
initProcessLogger('HushOS Worker');

/*
 * The worker never migrates the application schema: the migrate job or the web
 * image does, once per release. It waits for the migration this build was made
 * against, up to ten minutes, and refuses to run without the table privileges
 * its jobs need, so a role missing a grant fails here once, by name, instead of
 * failing every job in a loop.
 */
function refuse(message: string): never {
    log.error({ message });
    process.exit(1);
}
const deadline = Date.now() + 10 * 60_000;
for (;;) {
    const state = await schemaState();
    if (state === 'current') break;
    if (state === 'unreadable')
        refuse(
            'The worker cannot read the migrations ledger: grant USAGE on schema drizzle and SELECT on drizzle.__drizzle_migrations to its role.',
        );
    if (Date.now() >= deadline)
        refuse(`The database is behind this build: migration ${LATEST_MIGRATION} is not applied.`);
    log.warn({ message: 'Waiting for the database to be migrated', migration: LATEST_MIGRATION });
    await Bun.sleep(5_000);
}
const missing = await missingTablePrivileges();
if (missing.length)
    refuse(
        `The worker's role lacks SELECT, INSERT, UPDATE or DELETE on: ${missing.join(', ')}. See docs/self-hosting.md.`,
    );

const boss = createBoss('worker');
boss.on('error', reportQueueError);

await boss.start();
await ensureQueues(boss);
log.info({ message: 'Worker started', schema: 'pgboss' });

/*
 * Once per release (jobs/release.ts): each release task that is on gets its consumer and this
 * build's job; a task that is off gets neither. A development worker has no commit and queues
 * nothing; a restart queues the same ids again, which pg-boss skips.
 */
await startReleaseTasks(boss, currentRelease());

// Every five minutes, and once now so a backlog after downtime is cleared immediately.
await boss.schedule(queues.cleanupExpired, '*/5 * * * *', {}, { tz: 'UTC' });
await boss.send(queues.cleanupExpired, {});

await boss.work<JobPayloads[typeof queues.cleanupExpired]>(
    queues.cleanupExpired,
    { batchSize: 1, pollingIntervalSeconds: 5 },
    async ([job]) => {
        if (job) await cleanupExpired(job);
    },
);

/*
 * Every ten minutes, and once now: authenticator secrets sealed under an older two-step key
 * move to the current one (docs/two-step-design.md 8), once every running web process has
 * sealed under that key for 30 minutes. So after a rotation the first runs wait, and say
 * why; the schedule is what finishes it. It also catches a secret that a web process still
 * on the old settings sealed under the old key meanwhile. A run with nothing to move reads
 * the table once.
 */
await boss.schedule(queues.twoStepReseal, '*/10 * * * *', {}, { tz: 'UTC' });
await boss.send(queues.twoStepReseal, {});
await boss.work<JobPayloads[typeof queues.twoStepReseal]>(
    queues.twoStepReseal,
    { batchSize: 1, pollingIntervalSeconds: 30 },
    async ([job]) => {
        if (job) await twoStepReseal(job);
    },
);

/*
 * Hourly, and once now: dissolved families past DISSOLVED_FAMILY_RETENTION_DAYS go,
 * folders and stored objects (through the deletion outbox) and then their records.
 */
await boss.schedule(queues.groupsPurgeDissolved, '25 * * * *', {}, { tz: 'UTC' });
await boss.send(queues.groupsPurgeDissolved, {});
await boss.work<JobPayloads[typeof queues.groupsPurgeDissolved]>(
    queues.groupsPurgeDissolved,
    { batchSize: 1, pollingIntervalSeconds: 30 },
    async ([job]) => {
        if (job) await groupsPurgeDissolved(job);
    },
);

/*
 * Every minute, and once now, while families are served: the emails a dissolved family
 * owes its last member and whoever was still joining it. With GROUPS_ENABLED=false
 * (hushos.com until families launch) nobody is emailed about a family.
 */
if (groupsEnv.GROUPS_ENABLED) {
    await boss.schedule(queues.groupsDissolveNotices, '* * * * *', {}, { tz: 'UTC' });
    await boss.send(queues.groupsDissolveNotices, {});
    await boss.work<JobPayloads[typeof queues.groupsDissolveNotices]>(
        queues.groupsDissolveNotices,
        { batchSize: 1, pollingIntervalSeconds: 10 },
        async ([job]) => {
            if (job) await groupsDissolveNotices(job);
        },
    );
    // Every minute too: who is told of a family's stand-in, and the reminders before one can take over.
    await boss.schedule(queues.groupsTakeoverNotices, '* * * * *', {}, { tz: 'UTC' });
    await boss.send(queues.groupsTakeoverNotices, {});
    await boss.work<JobPayloads[typeof queues.groupsTakeoverNotices]>(
        queues.groupsTakeoverNotices,
        { batchSize: 1, pollingIntervalSeconds: 10 },
        async ([job]) => {
            if (job) await groupsTakeoverNotices(job);
        },
    );
} else {
    await boss.unschedule(queues.groupsDissolveNotices);
    await boss.unschedule(queues.groupsTakeoverNotices);
}

// Once a day, and once now: a delivery missed during downtime is caught before its grace ends.
if (billingEnabled()) {
    await boss.schedule(queues.reconcileBilling, '15 3 * * *', {}, { tz: 'UTC' });
    await boss.send(queues.reconcileBilling, {});
    await boss.work<JobPayloads[typeof queues.reconcileBilling]>(
        queues.reconcileBilling,
        { batchSize: 1, pollingIntervalSeconds: 30 },
        async ([job]) => {
            if (job) await reconcileBilling(job);
        },
    );
    // The daily reconcile re-issues a family's lost cut too; a failure there is queued here.
    // One pending retry per family: the stately queue, keyed by the group.
    setCutRetryQueue((groupId, startAfterSeconds) =>
        boss.send(
            queues.billingReissuePending,
            { groupId },
            {
                singletonKey: groupId,
                ...(startAfterSeconds ? { startAfter: startAfterSeconds } : {}),
            },
        ),
    );
    // A pooled member's personal plan ends (docs/families-shared-pool.md 5.1): one job per person.
    setEndPersonalPlanQueue((data) =>
        boss.send(queues.billingEndPersonalPlan, data, { singletonKey: data.userId }),
    );
    await boss.work<JobPayloads[typeof queues.billingEndPersonalPlan]>(
        queues.billingEndPersonalPlan,
        { batchSize: 1, pollingIntervalSeconds: 30 },
        async ([job]) => {
            if (job) await endPersonalPlan(job);
        },
    );
    // A dissolved family's plan set to end at its period's end: one job per family.
    setDissolveCancelQueue((groupId) =>
        boss.send(queues.billingCancelDissolved, { groupId }, { singletonKey: groupId }),
    );
    await boss.work<JobPayloads[typeof queues.billingCancelDissolved]>(
        queues.billingCancelDissolved,
        { batchSize: 1, pollingIntervalSeconds: 30 },
        async ([job]) => {
            if (job) await cancelDissolvedFamilyPlan(job);
        },
    );
    for (const queue of [queues.billingReissuePending, queues.billingReissueCut] as const)
        await boss.work<JobPayloads[typeof queue]>(
            queue,
            { batchSize: 1, pollingIntervalSeconds: 30 },
            async ([job]) => {
                if (job) await reissueGroupCut(job);
            },
        );
    // What an account's deletion, a crash or a Polar that was away left to do for affiliates' codes.
    await boss.schedule(queues.billingSettleAffiliates, '*/5 * * * *', {}, { tz: 'UTC' });
    await boss.send(queues.billingSettleAffiliates, {});
    await boss.work<JobPayloads[typeof queues.billingSettleAffiliates]>(
        queues.billingSettleAffiliates,
        { batchSize: 1, pollingIntervalSeconds: 30 },
        async ([job]) => {
            if (job) await settleAffiliateCodes(job);
        },
    );
    // Refunds and disputes no delivery told of, for the commissions on their orders.
    await boss.schedule(queues.billingReadRefunds, '45 3 * * *', {}, { tz: 'UTC' });
    await boss.send(queues.billingReadRefunds, {});
    await boss.work<JobPayloads[typeof queues.billingReadRefunds]>(
        queues.billingReadRefunds,
        { batchSize: 1, pollingIntervalSeconds: 30 },
        async ([job]) => {
            if (job) await readOrderRefunds(job);
        },
    );
} else {
    await boss.unschedule(queues.reconcileBilling);
    await boss.unschedule(queues.billingSettleAffiliates);
    await boss.unschedule(queues.billingReadRefunds);
}

/*
 * Drive: uploads past their expiry hourly, those left unfinished every ten
 * minutes, the deletion outbox and replication every five (large objects beside
 * the small, every minute), room for uploads every minute, the purge sweep every
 * fifteen, the accounting and object audits and tiering nightly, the replica
 * audit weekly, the repair of damaged objects from the replica nightly, and the
 * orphan sweep a bounded page of the bucket every night.
 * Each also runs once at start so a backlog after downtime clears.
 */
const replica = replicaConfigured();
log.info({
    message: replica
        ? 'Object replication is on'
        : 'No replica configured: deletions are immediate',
    schema: 'drive',
});
/* Told to stop, a job that can go on later (the copies to the replica) ends at once. */
const stop = new AbortController();
const driveJobs: [string, string, (job: Job<unknown>, stop: AbortSignal) => Promise<unknown>][] = [
    [queues.driveExpireUploads, '7 * * * *', driveExpireUploads],
    [queues.driveFinishUploads, '*/10 * * * *', driveFinishUploads],
    [queues.driveDeleteObjects, '*/5 * * * *', driveDeleteObjects],
    [queues.drivePurge, '*/15 * * * *', drivePurge],
    // An upload may be waiting for it.
    [queues.driveMakeRoom, '* * * * *', driveMakeRoom],
    [queues.driveAuditUsage, '45 3 * * *', driveAuditUsage],
    [queues.driveAuditObjects, '20 4 * * *', driveAuditObjects],
    [queues.driveTier, '10 5 * * *', driveTier],
    // Halves of signatures that no record names any more, weekly: it reads every one there is.
    [queues.driveCleanHalves, '40 5 * * 0', driveCleanHalves],
    // Every minute, whether or not they are offered: one made while they were still ends on its date.
    [queues.driveEndAddLinks, '* * * * *', driveEndAddLinks],
    [queues.driveEndEditLinks, '* * * * *', driveEndEditLinks],
    [queues.driveOrphanSweep, '30 5 * * *', driveOrphanSweep],
    // Reports: the evidence copy every five minutes, whether or not a store is configured.
    [queues.reportsEvidence, '*/5 * * * *', reportsEvidence],
    // Every minute, and each run answers requests for most of that minute.
    [queues.reportsRequests, '* * * * *', reportsRequests],
];
log.info({
    message: evidenceConfigured()
        ? 'Evidence store is on: reported objects are copied there'
        : 'No evidence store configured: a report holds its bytes in the primary bucket only',
    schema: 'drive',
});
// The email before older versions go once a plan has ended. Without billing none ever does.
if (billingEnabled())
    driveJobs.push([queues.driveVersionNotices, '*/15 * * * *', driveVersionNotices]);
else await boss.unschedule(queues.driveVersionNotices);
if (replica) {
    driveJobs.push([queues.driveReplicate, '*/5 * * * *', driveReplicate]);
    driveJobs.push([queues.driveReplicateLarge, '* * * * *', driveReplicateLarge]);
    driveJobs.push([queues.driveAuditReplica, '40 4 * * 0', driveAuditReplica]);
    // After the audit, which finds some of them.
    driveJobs.push([queues.driveRepairObjects, '50 4 * * *', driveRepairObjects]);
} else {
    await boss.unschedule(queues.driveReplicate);
    await boss.unschedule(queues.driveReplicateLarge);
    await boss.unschedule(queues.driveAuditReplica);
    await boss.unschedule(queues.driveRepairObjects);
}
for (const [queue, cron, handler] of driveJobs) {
    await boss.schedule(queue, cron, {}, { tz: 'UTC' });
    await boss.send(queue, {});
    await boss.work(queue, { batchSize: 1, pollingIntervalSeconds: 10 }, async ([job]) => {
        if (job) await handler(job, stop.signal);
    });
}

/*
 * A Mac's HushOS folder, told that its drive changed: every few seconds, and not a job, as there
 * is nothing to queue, retry or keep. Several workers share the work (takeFolderPings).
 */
const FOLDER_PINGS_EVERY_MS = 5_000;
async function pingFolders() {
    let failing = false;
    while (!stopping) {
        try {
            const { sent, failed } = await pingChangedFolders();
            // Said when it starts and when it ends. A look with nothing to send says neither.
            if (failed && !failing)
                log.warn({ message: 'The push relay is not taking pings for folders.' });
            else if (failing && sent && !failed)
                log.info({ message: 'The push relay takes pings for folders again.' });
            failing = failed > 0 || (failing && !sent);
        } catch (error) {
            log.error({
                message: 'Looking for changed folders failed.',
                failure: sanitizeFailure(error),
            });
            // The database, then: give it a minute.
            await Bun.sleep(60_000);
        }
        await Bun.sleep(FOLDER_PINGS_EVERY_MS);
    }
}

let stopping = false;
if (folderPingsOn()) void pingFolders();

async function shutdown(signal: string) {
    if (stopping) return;
    stopping = true;
    stop.abort();
    log.info({ message: 'Worker stopping', signal });
    try {
        await boss.stop({ graceful: true, timeout: 30_000, close: true });
    } finally {
        process.exit(0);
    }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
