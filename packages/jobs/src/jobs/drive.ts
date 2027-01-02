import {
    answerEvidenceRequests,
    auditObjects,
    auditUsage,
    copyEvidence,
    countLeftAtReplica,
    deleteObjects,
    endAddLinks,
    expireUploads,
    makeRoom,
    purgeDue,
    repairObjects,
    replicateObjects,
    sweepCopies,
    sweepHidden,
    sweepOrphans,
    tierObjects,
} from '@hushos/drive/jobs';
import { finishUploads } from '@hushos/drive/finish-uploads';
import { halvesRepository } from '@hushos/db';
import { sweepTrials } from '@hushos/drive/part-check';
import { evidenceStore, primaryStore, replicaStore } from '@hushos/drive/storage';
import { endExpiredEditLinks } from '@hushos/db';
import { storageEnv } from '@hushos/env/storage';
import { createLogger } from '@hushos/logging';
import type { Job } from 'pg-boss';
import { failed } from './failed';

/*
 * Drive's background work, each job one wide event: what it examined, what it
 * did, how long it took. The stores come from the worker's environment; the
 * replica is optional and its absence is a fact the events carry.
 */

function stores() {
    return { primary: primaryStore(), replica: replicaStore() };
}

async function run<T extends Record<string, unknown>>(job: Job<unknown>, work: () => Promise<T>) {
    const event = createLogger({ job: { id: job.id, queue: job.name } });
    const started = performance.now();
    try {
        const result = await work();
        event.set({ ...result, durationMs: Math.round(performance.now() - started) });
        return result;
    } catch (error) {
        throw failed(event, error);
    } finally {
        event.emit();
    }
}

export const driveExpireUploads = (job: Job<unknown>) => run(job, () => expireUploads(stores()));
export const driveFinishUploads = async (job: Job<unknown>, stop: AbortSignal) => {
    const signal = AbortSignal.any([job.signal, stop]);
    const { failed } = await run(job, () => finishUploads(stores(), { signal }));
    // The event says which and why. They stay as they are, and are asked about again in an hour.
    if (failed) throw new Error(`${failed} uploads could not be finished.`);
};
export const driveDeleteObjects = async (job: Job<unknown>) => {
    const { failed } = await run(job, () => deleteObjects(stores()));
    // The event says which and why. They stay queued, and the admin page counts them.
    if (failed) throw new Error(`${failed} objects could not be deleted at the store.`);
};

/* Ends at once when the worker is told to stop. What it was copying goes on in the next run. */
const replicate = (which: 'small' | 'large') => async (job: Job<unknown>, stop: AbortSignal) => {
    const signal = AbortSignal.any([job.signal, stop]);
    const { failed } = await run(job, () => replicateObjects(stores(), which, { signal }));
    // The event says which and why; the job counts as failed, and is tried again in a minute.
    if (failed) throw new Error(`${failed} objects could not be copied to the replica.`);
};
export const driveReplicate = replicate('small');
export const driveReplicateLarge = replicate('large');
export const drivePurge = (job: Job<unknown>) => run(job, () => purgeDue());
export const driveMakeRoom = (job: Job<unknown>) => run(job, () => makeRoom());
export const driveAuditUsage = (job: Job<unknown>) =>
    run(job, async () => {
        const drift = await auditUsage();
        return {
            drifted: drift.length,
            workspaces: drift.map((entry) => ({
                workspaceId: entry.workspaceId,
                usedBytes: entry.usedBytes.toString(),
                computedBytes: entry.computedBytes.toString(),
                presentBytes: entry.presentBytes?.toString(),
                computedPresentBytes: entry.computedPresentBytes.toString(),
            })),
        };
    });
/*
 * Not by the job's own signal: a large file that is copied back may take longer than the job has, and
 * the next run is a night away.
 */
const audit = async (job: Job<unknown>, target: 'primary' | 'replica', signal?: AbortSignal) => {
    const result = await run(job, () => auditObjects(stores(), target, { signal }));
    if ('failed' in result && result.failed)
        throw new Error(`${result.failed} objects could not be looked at.`);
};
export const driveAuditObjects = (job: Job<unknown>, stop: AbortSignal) =>
    audit(job, 'primary', stop);
export const driveAuditReplica = (job: Job<unknown>) => audit(job, 'replica');
export const driveRepairObjects = async (job: Job<unknown>, stop: AbortSignal) => {
    const signal = AbortSignal.any([job.signal, stop]);
    const result = await run(job, () => repairObjects(stores(), { signal }));
    // The event says which and why. They keep their mark, and are tried again.
    if ('failed' in result && result.failed)
        throw new Error(`${result.failed} damaged objects could not be repaired.`);
};
export const driveOrphanSweep = async (job: Job<unknown>) => {
    const { copies } = await run(job, async () => {
        const pausedUntil = storageEnv.DRIVE_ORPHAN_SWEEP_PAUSED_UNTIL
            ? new Date(storageEnv.DRIVE_ORPHAN_SWEEP_PAUSED_UNTIL)
            : null;
        return {
            ...(await sweepOrphans(stores(), { pausedUntil })),
            copies: await sweepCopies(stores(), { pausedUntil }),
            hidden: await sweepHidden(stores(), { pausedUntil }),
            leftAtReplica: await countLeftAtReplica(stores(), { pausedUntil }),
            trials: await sweepTrials(stores()),
        };
    });
    // The event says which and why.
    if ('failed' in copies && copies.failed)
        throw new Error(`${copies.failed} unfinished copies could not be ended at the replica.`);
};
export const driveTier = (job: Job<unknown>) =>
    run(job, () => tierObjects(stores(), { coldClass: storageEnv.STORAGE_COLD_CLASS ?? null }));
export const driveCleanHalves = (job: Job<unknown>) =>
    run(job, () => halvesRepository.cleanupHalves());
export const driveEndAddLinks = (job: Job<unknown>) => run(job, () => endAddLinks(stores()));
/* Past their end date: ended for good, and what they were on is owed new keys. */
export const driveEndEditLinks = (job: Job<unknown>, stop: AbortSignal) =>
    run(job, () => endExpiredEditLinks({ signal: AbortSignal.any([job.signal, stop]) }));
export const reportsEvidence = (job: Job<unknown>) =>
    run(job, () => copyEvidence({ primary: primaryStore(), evidence: evidenceStore() }));
export const reportsRequests = (job: Job<unknown>) =>
    run(job, () => answerEvidenceRequests({ evidence: evidenceStore() }));
