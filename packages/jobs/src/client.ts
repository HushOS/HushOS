import { dbEnv } from '@hushos/env/db';
import { log, sanitizeFailure } from '@hushos/logging';
import { PgBoss } from 'pg-boss';

/*
 * Every queue is named here, with its payload type and its policy, so the API and
 * the worker agree on both. pg-boss keeps its own tables in the `pgboss` schema of
 * the application database; the worker migrates that schema on start.
 */
export const queues = {
    cleanupExpired: 'auth.cleanup-expired',
    twoStepReseal: 'auth.two-step-reseal',
    reconcileBilling: 'billing.reconcile',
    billingReissueCut: 'billing.reissue-cut',
    billingReissuePending: 'billing.reissue-pending',
    billingEndPersonalPlan: 'billing.end-personal-plan',
    billingCancelDissolved: 'billing.cancel-dissolved',
    billingSettleAffiliates: 'billing.settle-affiliates',
    billingReadRefunds: 'billing.read-refunds',
    driveExpireUploads: 'drive.expire-uploads',
    driveFinishUploads: 'drive.finish-uploads',
    driveDeleteObjects: 'drive.delete-objects',
    driveReplicate: 'drive.replicate',
    driveReplicateLarge: 'drive.replicate-large',
    drivePurge: 'drive.purge',
    driveMakeRoom: 'drive.make-room',
    driveVersionNotices: 'drive.version-notices',
    driveAuditUsage: 'drive.audit-usage',
    driveAuditObjects: 'drive.audit-objects',
    driveAuditReplica: 'drive.audit-replica',
    driveRepairObjects: 'drive.repair-objects',
    driveOrphanSweep: 'drive.orphan-sweep',
    driveTier: 'drive.tier',
    driveCleanHalves: 'drive.clean-halves',
    driveEndAddLinks: 'drive.end-add-links',
    driveEndEditLinks: 'drive.end-edit-links',
    reportsEvidence: 'reports.evidence',
    reportsRequests: 'reports.requests',
    groupsPurgeDissolved: 'groups.purge-dissolved',
    groupsDissolveNotices: 'groups.dissolve-notices',
    groupsTakeoverNotices: 'groups.takeover-notices',
    releaseIndexNow: 'release.indexnow',
} as const;

export type QueueName = (typeof queues)[keyof typeof queues];

export type JobPayloads = {
    [queues.cleanupExpired]: { batchSize?: number };
    [queues.twoStepReseal]: { batchSize?: number };
    [queues.reconcileBilling]: Record<string, never>;
    [queues.billingReissueCut]: { groupId: string };
    [queues.billingReissuePending]: { groupId: string };
    [queues.billingEndPersonalPlan]: {
        userId: string;
        /* Null for a payment taken for a lapsed plan HushOS revoked, refunded whole. */
        groupId: string | null;
        admittedAt: string;
        seenAt: string;
    };
    [queues.billingCancelDissolved]: { groupId: string };
    [queues.billingSettleAffiliates]: Record<string, never>;
    [queues.billingReadRefunds]: Record<string, never>;
    [queues.driveExpireUploads]: Record<string, never>;
    [queues.driveFinishUploads]: Record<string, never>;
    [queues.driveDeleteObjects]: Record<string, never>;
    [queues.driveReplicate]: Record<string, never>;
    [queues.driveReplicateLarge]: Record<string, never>;
    [queues.drivePurge]: Record<string, never>;
    [queues.driveMakeRoom]: Record<string, never>;
    [queues.driveVersionNotices]: Record<string, never>;
    [queues.driveAuditUsage]: Record<string, never>;
    [queues.driveAuditObjects]: Record<string, never>;
    [queues.driveAuditReplica]: Record<string, never>;
    [queues.driveRepairObjects]: Record<string, never>;
    [queues.driveOrphanSweep]: Record<string, never>;
    [queues.driveTier]: Record<string, never>;
    [queues.driveCleanHalves]: Record<string, never>;
    [queues.driveEndAddLinks]: Record<string, never>;
    [queues.driveEndEditLinks]: Record<string, never>;
    [queues.reportsEvidence]: Record<string, never>;
    [queues.reportsRequests]: Record<string, never>;
    [queues.groupsPurgeDissolved]: { batchSize?: number };
    [queues.groupsDissolveNotices]: Record<string, never>;
    [queues.groupsTakeoverNotices]: Record<string, never>;
    // The release's commit (HUSHOS_RELEASE_SHA), 40 hex characters.
    [queues.releaseIndexNow]: { release: string };
};

export const SCHEMA = 'pgboss';

/* pg-boss's own errors, by class and code: the database's detail names the rows it refused. */
export function reportQueueError(error: object & { queue?: string }) {
    log.error({
        message: 'The job queue reported an error.',
        queue: error.queue,
        failure: sanitizeFailure(error),
    });
}

export function createBoss(role: 'worker' | 'client') {
    const worker = role === 'worker';
    return new PgBoss({
        connectionString: dbEnv.DATABASE_URL,
        schema: SCHEMA,
        // Only the worker migrates, supervises (retries, expiry, retention) and fires schedules.
        migrate: worker,
        supervise: worker,
        schedule: worker,
        max: worker ? 4 : 2,
        persistWarnings: true,
        persistQueueStats: true,
    });
}

/* Idempotent: a queue that is there already is left as it is; `updateQueue` changes one. */
export async function ensureQueues(boss: PgBoss) {
    await boss.createQueue(queues.cleanupExpired, {
        // One cleanup queued or running at a time; a second send while one waits is dropped.
        policy: 'singleton',
        retryLimit: 3,
        retryDelay: 30,
        retryBackoff: true,
        expireInSeconds: 10 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    /*
     * Authenticator secrets moved to the current two-step key after a rotation
     * (docs/two-step-design.md 8). Idempotent, and each row is replaced only if it is still
     * the row that was read, so a retry or a second run is harmless; one at a time is enough.
     */
    await boss.createQueue(queues.twoStepReseal, {
        policy: 'singleton',
        retryLimit: 3,
        retryDelay: 60,
        retryBackoff: true,
        expireInSeconds: 30 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    await boss.createQueue(queues.reconcileBilling, {
        policy: 'singleton',
        retryLimit: 2,
        retryDelay: 5 * 60,
        retryBackoff: true,
        expireInSeconds: 30 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    /*
     * A family's scheduled cut Polar lost to a raise and HushOS could not put back
     * at once. Re-issuing sets an absolute count, so a retry or a duplicate is
     * harmless; backoff from a minute up to a few hours, then the daily reconcile.
     */
    await boss.createQueue(queues.billingReissueCut, {
        retryLimit: 8,
        retryDelay: 60,
        retryBackoff: true,
        expireInSeconds: 5 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    /*
     * Its successor, sent with the group id as `singletonKey`: `stately` keeps at most one
     * queued and one active job per family, however many reconciles ask (a queue's policy
     * can't change once made, so billing.reissue-cut stays only to drain what it holds).
     */
    // A failure (Polar down, a 5xx, a timeout) is retried for as long as it takes, backing off to
    // six hours; HushOS gives up only on answers of 200 that Polar didn't keep (MAX_REISSUES).
    await boss.createQueue(queues.billingReissuePending, {
        policy: 'stately',
        retryLimit: 100_000,
        retryDelay: 60,
        retryBackoff: true,
        retryDelayMax: 6 * 60 * 60,
        expireInSeconds: 5 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    /*
     * A pooled member's personal plan, revoked at Polar and its unused days refunded
     * (docs/families-shared-pool.md 5.1), sent with the user id as `singletonKey`: one
     * queued and one active per person. Every step is idempotent (the revoke time is
     * stored once, refunds are matched by their key, and one person's runs hold a lock),
     * so a retry is harmless. A failure is retried ten times, backing off from a minute
     * to six hours (about a day in all); a refund that failed five times in a row is
     * listed for operators, and the daily reconcile queues the job again for as long as
     * anything is owed, so an owed refund is tried at most once a day.
     */
    await boss.createQueue(queues.billingEndPersonalPlan, {
        policy: 'stately',
        retryLimit: 10,
        retryDelay: 60,
        retryBackoff: true,
        retryDelayMax: 6 * 60 * 60,
        expireInSeconds: 10 * 60,
        retentionSeconds: 30 * 24 * 60 * 60,
    });
    /*
     * Dissolved families past their retention: idempotent and bounded, and each family
     * is purged under its own advisory lock, so a second run at once skips it.
     */
    await boss.createQueue(queues.groupsPurgeDissolved, {
        policy: 'singleton',
        retryLimit: 3,
        retryDelay: 60,
        retryBackoff: true,
        expireInSeconds: 30 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    /*
     * The emails a dissolved family owes, every minute: each is claimed before it is sent,
     * so two runs never both send one (a send whose provider reply was lost may be sent
     * again by the next run). One at a time is enough.
     */
    await boss.createQueue(queues.groupsDissolveNotices, {
        policy: 'singleton',
        retryLimit: 3,
        retryDelay: 30,
        retryBackoff: true,
        expireInSeconds: 5 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    // What a family's stand-in taking over owes (jobs/takeover-notices.ts): the same way.
    await boss.createQueue(queues.groupsTakeoverNotices, {
        policy: 'singleton',
        retryLimit: 3,
        retryDelay: 30,
        retryBackoff: true,
        expireInSeconds: 5 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    /*
     * A dissolved family's plan set to end at its period's end (docs/groups-design.md 3.3),
     * sent with the group id as `singletonKey`: one queued and one active per family. Each
     * plan is set under its change claim and read again first, so a retry, a webhook's job
     * and the leave route's never set it twice. A failure (Polar down, the claim held) is
     * retried ten times, backing off from a minute to six hours; the daily reconcile queues
     * it again while the plan can still charge.
     */
    await boss.createQueue(queues.billingCancelDissolved, {
        policy: 'stately',
        retryLimit: 10,
        retryDelay: 60,
        retryBackoff: true,
        retryDelayMax: 6 * 60 * 60,
        expireInSeconds: 5 * 60,
        retentionSeconds: 30 * 24 * 60 * 60,
    });
    /*
     * Affiliates' codes at Polar brought in line with their places. What is left to do is read from
     * their rows each time, and what Polar refused has a pause of its own there, so nothing is retried.
     */
    await boss.createQueue(queues.billingSettleAffiliates, {
        policy: 'singleton',
        retryLimit: 0,
        expireInSeconds: 15 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    // Reads two lists whole, each within ten minutes; a page Polar didn't answer begins it again.
    await boss.createQueue(queues.billingReadRefunds, {
        policy: 'singleton',
        retryLimit: 3,
        retryDelay: 10 * 60,
        retryBackoff: true,
        expireInSeconds: 30 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
    });
    // Drive's sweeps are idempotent and bounded; one of each at a time is enough.
    for (const queue of [
        queues.driveExpireUploads,
        queues.driveFinishUploads,
        queues.driveDeleteObjects,
        queues.drivePurge,
        queues.driveMakeRoom,
        queues.driveVersionNotices,
        queues.driveAuditUsage,
        queues.driveAuditObjects,
        queues.driveAuditReplica,
        queues.driveOrphanSweep,
        queues.driveTier,
        queues.driveCleanHalves,
        queues.driveEndAddLinks,
        queues.driveEndEditLinks,
        queues.reportsEvidence,
        queues.reportsRequests,
    ])
        await boss.createQueue(queue, {
            policy: 'singleton',
            retryLimit: 3,
            retryDelay: 60,
            retryBackoff: true,
            expireInSeconds: 30 * 60,
            retentionSeconds: 7 * 24 * 60 * 60,
        });
    /*
     * The copies to the replica: the small objects, and the large ones beside them. A run goes on
     * where the last one stopped, so what counts is how soon the next begins: a worker that was
     * killed is given up a minute or two after its last heartbeat. Expiry is only the most pg-boss
     * takes, for a run may last: a copy that can't go on where it stopped (a store that lists no
     * uploads), or that has to read the whole object again to be sure, must be let finish.
     */
    const lasting = { expireInSeconds: 23 * 60 * 60, heartbeatSeconds: 60 };
    for (const [queue, policy] of [
        // As it was made: a queue's policy never changes.
        [queues.driveReplicate, 'singleton'],
        // Scheduled every minute: at most one waits behind the one that runs.
        [queues.driveReplicateLarge, 'stately'],
        // And back from it, over what was damaged since: as large, and as long.
        [queues.driveRepairObjects, 'singleton'],
    ] as const) {
        await boss.createQueue(queue, {
            policy,
            retryLimit: 3,
            retryDelay: 60,
            retryBackoff: true,
            ...lasting,
            retentionSeconds: 7 * 24 * 60 * 60,
        });
        // On a server that had this queue before.
        await boss.updateQueue(queue, lasting);
    }
    /*
     * Once per release (jobs/release.ts). An id derived from the release keeps each task to
     * one run however many workers start; finished jobs are kept a month so a restart within
     * it doesn't run them again.
     */
    // Waits for the web app to serve the new release by failing until it does: from a minute
    // apart, doubling, for about two hours before giving up on this release.
    await boss.createQueue(queues.releaseIndexNow, {
        retryLimit: 7,
        retryDelay: 60,
        retryBackoff: true,
        expireInSeconds: 2 * 60,
        retentionSeconds: 7 * 24 * 60 * 60,
        deleteAfterSeconds: 30 * 24 * 60 * 60,
    });
}

/*
 * For the API side: a lazily started, send-only client (billing's cut retries
 * are its first caller). A start that fails is forgotten, so the next send
 * tries again instead of failing for the life of the process.
 */
let client: Promise<PgBoss> | undefined;
export function getJobClient() {
    client ??= (async () => {
        const boss = createBoss('client');
        boss.on('error', reportQueueError);
        await boss.start();
        return boss;
    })().catch((error: unknown) => {
        client = undefined;
        throw error;
    });
    return client;
}

export async function enqueue<N extends QueueName>(
    name: N,
    data: JobPayloads[N],
    options: { startAfterSeconds?: number; singletonKey?: string } = {},
) {
    const boss = await getJobClient();
    const send = {
        ...(options.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {}),
        ...(options.singletonKey ? { singletonKey: options.singletonKey } : {}),
    };
    return Object.keys(send).length ? boss.send(name, data, send) : boss.send(name, data);
}
