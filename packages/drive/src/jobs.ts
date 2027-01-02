import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import {
    damagedObjectsRepository,
    driveRepository,
    endExpiredAddLinks,
    groupsRepository,
    makeRoom as clearRoom,
    reportsRepository,
    sentFilesRepository,
    versionsRepository,
    withReplicaLock,
} from '@hushos/db';
import { sanitizeFailure } from '@hushos/logging';
import {
    ANSWER_WITHIN_MS,
    copyObject,
    endUploads,
    isNotAllowed,
    within,
    type CopyOptions,
} from './copy-object';
import { failing, said, type Failures } from './failures';
import { hashing, isAsSigned, signedList, unfitParts } from './signed-bytes';
import { EMPTIED_VERSION_DAYS, TOMBSTONE_DAYS, TRASH_RETENTION_DAYS } from './protocol';
import type { ObjectStore } from './storage';

/*
 * What the worker does for Drive, as plain functions over the repository and
 * the object stores. The worker wraps each in a job with logging and a
 * schedule; nothing here knows about queues. Every function is bounded per call
 * and safe to run again: a run that stops halfway leaves rows the next run
 * picks up, and no store deletion happens before the row that authorises it.
 */

export const REPLICA_UNDO_DAYS = 30;

/* Where the evidence store keeps a reported object: by report, so one report's copies purge together. */
export function evidenceKey(reportId: string, objectId: string) {
    return `reports/${reportId}/${objectId}`;
}

type Stores = { primary: ObjectStore; replica: ObjectStore | null };

/* A question a store answers at once or not at all: whether an object is there. */
const ASKED_WITHIN_MS = 30_000;

/*
 * Whether a store has an object, and how large: null only where the store says that there is none. No
 * answer, or a refusal, throws, and nobody may take it for a no.
 */
const ask = (store: ObjectStore, key: string, signal?: AbortSignal) =>
    within(ASKED_WITHIN_MS, signal, (abort) => store.head(key, abort));

/*
 * Uploads past their expiry are aborted and their reservations released. Not one that may be whole at the store, which
 * is asked about it first (finishUploads): these wait for no answer. Their parts are dropped with them, for as long as
 * the store answers; it ends what is left of them by itself. A name record an older server left on an ended upload goes
 * with the next run.
 */
export async function expireUploads({ primary }: Stores, limit = 200) {
    await driveRepository.clearSettledNames();
    const rows = await driveRepository.listExpiredUploads(limit);
    const counts = { examined: rows.length, aborted: 0, partsLeft: 0 };
    for (const { workspaceId, id, objectKey, multipartId } of rows) {
        const result = await driveRepository.abortUpload(workspaceId, id, { due: true });
        if (result.status !== 'ok') continue;
        counts.aborted++;
        if (result.alreadyAborted) continue;
        if (counts.partsLeft) counts.partsLeft++;
        else
            await within(ASKED_WITHIN_MS, undefined, (signal) =>
                primary.abortMultipart(objectKey, multipartId, signal),
            ).catch(() => {
                counts.partsLeft++;
            });
    }
    return counts;
}

/*
 * Drains the deletion outbox. With a replica configured, a published object's
 * primary copy waits until the replica holds it, then goes; the replica copy
 * follows after the undo window. Without a replica the primary goes at once.
 * An object that was never published waits for nothing. Nor does one whose primary copy was lost
 * (retired as unpublished).
 *
 * The replica is asked to delete every object that may be there, not only those it is known to hold:
 * see markPrimaryDeleted. The primary is asked once more with it, as a copy brought back from the
 * replica (auditObjects) may have arrived after its deletion.
 *
 * A row is closed only once its store has deleted the object for good (ObjectStore.delete). One that a
 * store refuses stays open, is counted for the operator (getOverview), and holds up no other. And no
 * key that an object has is deleted, whatever a row says: asked with the page, and again right before.
 */
export async function deleteObjects({ primary, replica }: Stores, limit = 200) {
    const counts = {
        primaries: 0,
        replicas: 0,
        waiting: 0,
        reopened: replica ? await driveRepository.reopenDeletions(REPLICA_UNDO_DAYS) : 0,
        failed: 0,
        gaveUp: false,
        failures: [] as Failures['failures'],
    };
    const remove = (store: ObjectStore, key: string) =>
        within(ANSWER_WITHIN_MS, undefined, (signal) => store.delete(key, signal));
    async function each<T extends { objectId: string; objectKey: string }>(
        rows: T[],
        work: (row: T) => Promise<void>,
    ) {
        const run = failing(counts);
        for (const row of rows) {
            if (await driveRepository.isKeyOfAnObject(row.objectKey)) continue;
            try {
                await work(row);
                run.went();
            } catch (error) {
                await driveRepository.noteDeletionFailed(row.objectId);
                if (run.failed(row.objectId, error)) return;
            }
        }
    }
    await each(
        await driveRepository.listPendingObjectDeletions(limit, replica !== null),
        async ({ objectId, objectKey }) => {
            await remove(primary, objectKey);
            await driveRepository.markPrimaryDeleted(
                objectId,
                replica && new Date(Date.now() + REPLICA_UNDO_DAYS * 24 * 3600 * 1000),
            );
            counts.primaries++;
        },
    );
    if (replica) {
        await each(
            await driveRepository.listReplicaDeletionsDue(limit),
            async ({ objectId, objectKey }) => {
                await remove(replica, objectKey);
                await remove(primary, objectKey);
                await driveRepository.markObjectDeletionDone(objectId);
                counts.replicas++;
            },
        );
        counts.waiting = await driveRepository.countDeletionsWaiting();
    }
    return counts;
}

/* Over this an object is copied by the job for large ones, so that no smaller one waits for it. */
export const LARGE_COPY_BYTES = 64n * 1024n * 1024n;

/* The first few of a run, for its event. */
function few(names: string[], name: string) {
    if (names.length < 5) names.push(name);
}

/*
 * Copies the objects the replica does not hold yet, the oldest first, until none is left or the
 * signal comes: the small ones or the large ones, each a job of its own beside the other, and each
 * run by one worker at a time. An object never changes while a row names it: the upload that made it
 * wrote it once. So a copy that was cut off goes on from the parts the replica has, and one that fails
 * holds up none of the others. Several in a row end the run (GIVE_UP_AFTER).
 */
export async function replicateObjects(
    { primary, replica }: Stores,
    which: 'small' | 'large',
    options: {
        signal?: AbortSignal;
        limit?: number;
        largeOver?: bigint;
        copy?: Pick<CopyOptions, 'partSize' | 'askEveryMs' | 'answerWithinMs'>;
    } = {},
) {
    const { limit = 100, largeOver = LARGE_COPY_BYTES } = options;
    const counts = {
        which,
        copied: 0,
        bytes: 0,
        takenOverBytes: 0,
        dropped: 0,
        failed: 0,
        gaveUp: false,
        stopped: false,
        failures: [] as Failures['failures'],
        // Copies begun anew though the replica had a part of them, and why.
        restarted: 0,
        restarts: [] as { object: string; why: string }[],
        // Deleted objects whose primary was cut off or replaced: nothing to keep a copy of.
        wrongSize: 0,
        wrongSizes: [] as { object: string; bytes: number; expected: number }[],
        // Not copied, as the primary's isn't what its writer signed.
        damaged: 0,
        damagedObjects: [] as string[],
        // Nor these: the list to compare them with is lost.
        listsLost: 0,
        lostLists: [] as string[],
    };
    if (!replica) return counts;
    const locked = await withReplicaLock(which, async (lost) => {
        const signal = options.signal ? AbortSignal.any([options.signal, lost]) : lost;
        // Tried again by the next run, and in nobody's way in this one.
        const passed = new Set<string>();
        const run = failing(counts);
        for (;;) {
            const rows = await driveRepository.listUnreplicatedObjects(
                limit,
                which === 'large' ? { over: largeOver } : { upTo: largeOver },
                [...passed],
            );
            if (!rows.length) return;
            for (const row of rows) {
                if (signal.aborted) {
                    counts.stopped = true;
                    return;
                }
                try {
                    let { size } = row;
                    // An outbox row from before it said the size: the other job may be the one for it.
                    if (size === null) {
                        const stored = await within(ANSWER_WITHIN_MS, signal, (abort) =>
                            primary.head(row.objectKey, abort),
                        );
                        if (stored) {
                            size = BigInt(stored.size);
                            await driveRepository.noteDeletionSize(row.objectId, size);
                            if (size > largeOver !== (which === 'large')) continue;
                        }
                    }
                    const list = await signedList(row.objectId);
                    if (list && !list.hashes) {
                        // Never copied without it. If its file was deleted, that waits for no copy.
                        passed.add(row.objectId);
                        await driveRepository.stopWaitingForCopy(row.objectId);
                        counts.listsLost++;
                        few(counts.lostLists, row.objectId);
                        continue;
                    }
                    // Listed a while ago, by now. From here on its deletion covers the replica too.
                    if (!(await driveRepository.beginCopy(row.objectId))) continue;
                    const copy = await copyObject(primary, replica, row.objectKey, {
                        ...options.copy,
                        size,
                        hashes: list?.hashes,
                        signal,
                        wanted: async () =>
                            (await driveRepository.copiesOwed([row.objectId])).has(row.objectId),
                    });
                    counts.bytes += copy.sent;
                    counts.takenOverBytes += copy.takenOver;
                    if (copy.restarted) {
                        counts.restarted++;
                        if (counts.restarts.length < 5)
                            counts.restarts.push({ object: row.objectId, why: copy.restarted });
                    }
                    if (copy.status === 'stopped') {
                        counts.stopped = true;
                        return;
                    }
                    if (
                        copy.status === 'unfit' ||
                        (copy.status === 'wrong-size' &&
                            list &&
                            isAnotherSize(await ask(primary, row.objectKey, signal), list.size))
                    ) {
                        // Not read twice in one run, whatever becomes of the mark.
                        passed.add(row.objectId);
                        await damagedObjectsRepository.markDamaged(row.objectId);
                        counts.damaged++;
                        few(counts.damagedObjects, row.objectId);
                        run.went();
                        continue;
                    }
                    if (copy.status === 'lost' || copy.status === 'wrong-size') {
                        const lost = copy.status === 'lost';
                        if (!(await driveRepository.stopWaitingForCopy(row.objectId)))
                            throw new Error(
                                lost
                                    ? 'The primary holds no such object.'
                                    : `The primary holds ${copy.size} bytes of ${size}.`,
                            );
                        if (!lost) {
                            counts.wrongSize++;
                            if (counts.wrongSizes.length < 5)
                                counts.wrongSizes.push({
                                    object: row.objectId,
                                    bytes: copy.size,
                                    expected: Number(size),
                                });
                        }
                        counts.dropped++;
                        run.went();
                        continue;
                    }
                    // Written down before anything else. One deleted for good on the way goes again
                    // with the next run of the outbox.
                    if (
                        copy.status === 'copied' &&
                        (await driveRepository.markObjectReplicated(row, {
                            compared: list !== null,
                        }))
                    )
                        counts.copied++;
                    else counts.dropped++;
                    if (copy.parts > 1) await endUploads(replica, row.objectKey, signal);
                    run.went();
                } catch (error) {
                    if (signal.aborted) {
                        counts.stopped = true;
                        return;
                    }
                    passed.add(row.objectId);
                    await driveRepository.noteCopyFailed(row.objectId);
                    if (run.failed(row.objectId, error)) return;
                }
            }
        }
    });
    return locked.held ? counts : { ...counts, skipped: 'another worker is copying' as const };
}

export const COPY_LEFT_DAYS = 1;
export const COPY_AT_MOST_DAYS = 7;

/*
 * Copies that were begun at the replica and never finished: ended a day after they began once
 * nothing owes them any more (the object was deleted, or lost at the primary, while the worker that
 * copied it was gone), and after a week whatever they are of. The store charges for their parts and
 * lists them nowhere people look, and not every store has a rule that ends them. Paused with the
 * orphan sweep: a restored database knows less than the store.
 */
export async function sweepCopies(
    { replica }: Pick<Stores, 'replica'>,
    options: { pausedUntil?: Date | null; pages?: number; now?: Date } = {},
) {
    if (!replica) return { skipped: 'no replica' as const };
    const now = (options.now ?? new Date()).getTime();
    if (options.pausedUntil && options.pausedUntil.getTime() > now)
        return { skipped: 'paused' as const };
    const day = 24 * 3600 * 1000;
    const counts = {
        listed: 0,
        ended: 0,
        failed: 0,
        gaveUp: false,
        failures: [] as Failures['failures'],
    };
    const run = failing(counts);
    let marker: Awaited<ReturnType<ObjectStore['listUploads']>>['next'];
    for (let page = 0; page < (options.pages ?? 20); page++) {
        const found = await replica.listUploads(ORPHAN_PREFIX, marker).catch((error: unknown) => {
            if (isNotAllowed(error)) return null;
            throw error;
        });
        if (!found) return { skipped: 'the store does not list uploads' as const };
        const { uploads, next } = found;
        counts.listed += uploads.length;
        // Read after the listing: a copy begins only once its object is owed one.
        const owed = await driveRepository.copiesOwedByKey(uploads.map(({ key }) => key));
        for (const { key, uploadId, begunAt } of uploads) {
            if (!begunAt) continue;
            const days = (now - begunAt.getTime()) / day;
            if (days <= (owed.has(key) ? COPY_AT_MOST_DAYS : COPY_LEFT_DAYS)) continue;
            try {
                await replica.abortMultipart(key, uploadId);
                counts.ended++;
                run.went();
            } catch (error) {
                if (run.failed(key, error)) return counts;
            }
        }
        marker = next;
        if (!marker) break;
    }
    return counts;
}

/*
 * The purge sweep: trash roots past retention, then the fan-out under every
 * purged node until it is exhausted, earlier versions past their time or over
 * their file's limit with the emptied rows of others, tombstones past their
 * window, and family folders deleted longer ago than the trash keeps things.
 * Each part is bounded per pass, the versions by time: a drive that is set to
 * keep them shorter may have a million to go.
 */
export async function purgeDue(options: { passes?: number; versionsMs?: number } = {}) {
    const passes = options.passes ?? 20;
    const versionsMs = options.versionsMs ?? 4 * 60 * 1000;
    const trash = await driveRepository.purgeExpiredTrash(TRASH_RETENTION_DAYS);
    let descendants = 0;
    for (let pass = 0; pass < passes; pass++) {
        const purged = await driveRepository.purgeDescendants(1000);
        descendants += purged;
        if (!purged) break;
    }
    const versions = await versionsRepository.clearEarlierVersions(versionsMs);
    const emptied = await versionsRepository.removeEmptied(EMPTIED_VERSION_DAYS, versionsMs / 4);
    let tombstones = 0;
    for (let pass = 0; pass < passes; pass++) {
        const deleted = await driveRepository.deleteExpiredTombstones(TOMBSTONE_DAYS);
        tombstones += deleted;
        if (!deleted) break;
    }
    // Deleted family folders go whole after the same retention as the trash (groups design 2.10).
    const areas = await groupsRepository.purgeDeletedAreas(TRASH_RETENTION_DAYS);
    return { trash, descendants, versions, emptied, tombstones, areas };
}

/*
 * Links that let people add files, past their end date: ended, and what they held cleared. Then the
 * uploads nothing will come of: of a link that ended, or past their own time. One the store has been
 * putting together for an hour was cut off there, and is finished as its request would have.
 */
export async function endAddLinks({ primary }: Pick<Stores, 'primary'>) {
    const ended = await endExpiredAddLinks();
    let received = 0;
    let released = 0;
    for (const row of await sentFilesRepository.listUnfinishedSentFiles()) {
        if (row.status === 'completing') {
            const stored = await primary.head(row.objectKey);
            const { status } = await sentFilesRepository.finishReceiving(
                row,
                stored && BigInt(stored.size),
            );
            if (status === 'received') {
                received++;
                continue;
            }
        } else if (!(await sentFilesRepository.releaseSentFile(row))) continue;
        released++;
        await primary.abortMultipart(row.objectKey, row.multipartId!).catch(() => {});
    }
    return { ended, received, released };
}

/* Earlier versions that uploads were let in beside go, wherever that is. Every minute, so it has most of one. */
export const makeRoom = (milliseconds = 45_000) => clearRoom(milliseconds);

/* Accounting drift, for the log. */
export async function auditUsage(sample = 50) {
    return driveRepository.auditUsage(sample);
}

/* ------------------------------------------------------------------------- */
/* Audit, the orphan sweep, and tiering                                       */
/* ------------------------------------------------------------------------- */

export const TIER_IDLE_DAYS = 90;
export const ORPHAN_MIN_AGE_DAYS = 7;
export const ORPHAN_PREFIX = 'ws/';

type Head = { size: number } | null;
/* A store says so twice before a file in suite 4 is marked for its size alone. */
const isAnotherSize = (head: Head, size: number) => head !== null && head.size !== size;
type AuditRow = { ciphertextSize: bigint };
/*
 * What one audited object turns out to be. The primary audit asks the primary,
 * and the replica when the primary is wrong, so a lost primary copy is
 * recovered rather than reported. The replica audit asks only the replica.
 * A copy of the wrong size counts as absent: the bytes are ciphertext framed by
 * size, and a truncated object would fail to decrypt.
 */
export function judgeObject(
    target: 'primary' | 'replica',
    row: AuditRow,
    heads: { primary: Head; replica: Head },
): 'present' | 'missing' | 'recoverable' | 'replica-missing' {
    const matches = (head: Head) => head !== null && BigInt(head.size) === row.ciphertextSize;
    if (target === 'replica') return matches(heads.replica) ? 'present' : 'replica-missing';
    if (matches(heads.primary)) return 'present';
    return matches(heads.replica) ? 'recoverable' : 'missing';
}

/*
 * Confirms a page of objects at one store. Every miss is recorded, so the UI
 * can say a file is unavailable instead of failing to decrypt. Where the primary
 * has no copy, or one of another size, and the replica has a good one, that is
 * copied back before anyone notices. Nothing is recorded where a store gave no
 * answer: the next run asks about that object first. One of another size that a
 * report holds stays as it is.
 *
 * In content suite 4 only where the primary has nothing, the list of its hashes is good, and each part that comes back
 * fits it. One of another size is marked as damaged, and none that is marked is written over here.
 */
export async function auditObjects(
    { primary, replica }: Stores,
    target: 'primary' | 'replica',
    options: { limit?: number; signal?: AbortSignal; partSize?: number } = {},
) {
    const { limit = 200, signal, partSize } = options;
    if (target === 'replica' && !replica) return { examined: 0, skipped: 'no replica' as const };
    const counts = {
        examined: 0,
        present: 0,
        missing: 0,
        recovered: 0,
        replicaMissing: 0,
        // The primary's has another size, or it is gone and the replica's isn't what its writer signed.
        damaged: 0,
        damagedObjects: [] as string[],
        // Not brought back, as the list to compare it with is lost.
        listsLost: 0,
        lostLists: [] as string[],
        failed: 0,
        gaveUp: false,
        failures: [] as Failures['failures'],
    };
    const run = failing(counts);
    // Those looked at longest ago, in any order: a few that fail every time must not stand before the others.
    const rows = inAnyOrder(await driveRepository.listObjectsForAudit(target, limit));
    for (const row of rows) {
        counts.examined++;
        try {
            const heads = {
                primary: target === 'primary' ? await ask(primary, row.objectKey, signal) : null,
                replica: null as Head,
            };
            const verdictOf = () => judgeObject(target, row, heads);
            const missing = async (copyFits?: boolean) => {
                const { objectId, known } = row;
                const about = { copyFits, known };
                if (await driveRepository.recordObjectAudit(objectId, 'missing', about))
                    counts.missing++;
            };
            const signed = row.contentSuite === SIGNED_CONTENT_SUITE;
            if (
                signed &&
                !row.damagedAt &&
                isAnotherSize(heads.primary, Number(row.ciphertextSize))
            ) {
                heads.primary = await ask(primary, row.objectKey, signal);
                if (isAnotherSize(heads.primary, Number(row.ciphertextSize))) {
                    row.known =
                        (await damagedObjectsRepository.markDamaged(row.objectId)) ?? row.known;
                    counts.damaged++;
                    few(counts.damagedObjects, row.objectId);
                }
            }
            const mayComeBack =
                verdictOf() !== 'present' &&
                (signed
                    ? !heads.primary && !row.damagedAt && row.copyFits !== false
                    : !heads.primary || !(await reportsRepository.isObjectHeld(row.objectId)));
            if (replica && (target === 'replica' || mayComeBack))
                heads.replica = await ask(replica, row.objectKey, signal);
            switch (verdictOf()) {
                case 'present':
                    counts.present++;
                    await driveRepository.recordObjectAudit(
                        row.objectId,
                        target === 'replica' ? 'replica-present' : 'present',
                    );
                    break;
                case 'missing':
                    await missing();
                    break;
                case 'recoverable': {
                    const list = signed ? await signedList(row.objectId) : null;
                    if (signed && !list?.hashes) {
                        counts.listsLost++;
                        few(counts.lostLists, row.objectId);
                        await missing();
                        break;
                    }
                    const back = {
                        signal,
                        partSize,
                        hashes: list?.hashes,
                        over: heads.primary !== null,
                    };
                    switch (await bringBack({ primary, replica: replica! }, row, back)) {
                        case 'copied':
                            counts.recovered++;
                            break;
                        case 'unfit':
                            counts.damaged++;
                            few(counts.damagedObjects, row.objectId);
                            await missing(false);
                            break;
                        // Not recorded, so it is among the first in the next run, which goes on from there.
                        case 'stopped':
                            return { ...counts, stopped: true };
                    }
                    break;
                }
                case 'replica-missing':
                    counts.replicaMissing++;
                    await driveRepository.recordObjectAudit(row.objectId, 'replica-missing');
                    break;
            }
            run.went();
        } catch (error) {
            if (signal?.aborted) return { ...counts, stopped: true };
            if (run.failed(row.objectId, error)) break;
        }
    }
    return counts;
}

function inAnyOrder<T>(rows: readonly T[]) {
    return rows
        .map((row) => ({ row, at: Math.random() }))
        .sort((a, b) => a.at - b.at)
        .map(({ row }) => row);
}

/*
 * The replica's copy put at the primary, by one worker at a time. `wanted` is asked right before it is there, and
 * `written` writes it down.
 */
async function putBack(
    { primary, replica }: { primary: ObjectStore; replica: ObjectStore },
    row: { objectId: string; objectKey: string; ciphertextSize: bigint },
    options: Pick<CopyOptions, 'signal' | 'partSize' | 'hashes' | 'wanted'>,
    written: () => Promise<unknown>,
) {
    const locked = await withReplicaLock('primary', async (lost) => {
        const signal = options.signal ? AbortSignal.any([options.signal, lost]) : lost;
        const copy = await copyObject(replica, primary, row.objectKey, {
            ...options,
            size: row.ciphertextSize,
            signal,
        });
        if (copy.status !== 'copied') return copy;
        await written();
        // Deleted meanwhile, and its deletion had been here already.
        if (!(await driveRepository.primaryIsWanted(row.objectId)))
            await primary.delete(row.objectKey);
        await endUploads(primary, row.objectKey, signal);
        return copy;
    });
    return locked.held ? locked.result : { status: 'elsewhere' as const };
}

/*
 * A primary copy that is lost, from the replica. `over` one of the wrong size: not where a report holds that, asked
 * again right before it would be replaced.
 */
async function bringBack(
    stores: { primary: ObjectStore; replica: ObjectStore },
    row: { objectId: string; objectKey: string; ciphertextSize: bigint; known: string },
    { over, ...options }: Pick<CopyOptions, 'signal' | 'partSize' | 'hashes'> & { over: boolean },
) {
    const wanted = async () =>
        (await driveRepository.primaryIsWanted(row.objectId)) &&
        !(over && (await reportsRepository.isObjectHeld(row.objectId)));
    const back = await putBack(stores, row, { ...options, wanted }, () =>
        driveRepository.recordObjectAudit(row.objectId, 'recovered', {
            copyFits: options.hashes ? true : undefined,
            known: row.known,
        }),
    );
    if (back.status === 'lost') throw new Error('The replica holds no such object.');
    if (back.status === 'wrong-size')
        throw new Error(`The replica holds ${back.size} bytes of ${row.ciphertextSize}.`);
    return back.status;
}

/*
 * Marked files (markDamaged) put right from the replica, where its copy is what their writer signed: each part is
 * compared before the primary's is replaced, at once and whole. The mark goes with that, so the event names them. A
 * replica copy that doesn't fit is never read again. One that a report holds stays as it is until the report lets go.
 */
export async function repairObjects(
    { primary, replica }: Stores,
    { limit = 200, signal }: { limit?: number; signal?: AbortSignal } = {},
) {
    if (!replica) return { skipped: 'no replica' as const };
    const counts = {
        examined: 0,
        repaired: 0,
        repairedObjects: [] as string[],
        // The replica's isn't what was signed either: these are the operator's.
        unfit: 0,
        unfitObjects: [] as string[],
        absent: 0,
        // The store won't say whether it has one, as AWS does without the right to list.
        refused: 0,
        // Reported, deleted, or changed otherwise while it was copied. Or another worker is at it.
        leftAlone: 0,
        listsLost: 0,
        lostLists: [] as string[],
        failed: 0,
        gaveUp: false,
        stopped: false,
        failures: [] as Failures['failures'],
    };
    const run = failing(counts);
    for (const row of await damagedObjectsRepository.listToRepair(limit)) {
        if (signal?.aborted) return { ...counts, stopped: true };
        counts.examined++;
        try {
            const list = await signedList(row.objectId);
            if (!list?.hashes) {
                counts.listsLost++;
                few(counts.lostLists, row.objectId);
                continue;
            }
            // Listed a while ago, by now, and the replica's is read whole.
            const wanted = () => damagedObjectsRepository.mayBeReplaced(row);
            if (!(await wanted())) {
                counts.leftAlone++;
                continue;
            }
            const found = await ask(replica, row.objectKey, signal).catch((error: unknown) => {
                if (isNotAllowed(error)) return 'refused' as const;
                throw error;
            });
            if (found === 'refused') {
                counts.refused++;
                continue;
            }
            let written = false;
            const { status } = found
                ? await putBack(
                      { primary, replica },
                      row,
                      { signal, hashes: list.hashes, wanted },
                      async () => {
                          written = await damagedObjectsRepository.markRepaired(row);
                      },
                  )
                : { status: 'lost' as const };
            if (status === 'stopped') return { ...counts, stopped: true };
            if (status === 'copied' && written) {
                counts.repaired++;
                few(counts.repairedObjects, row.objectId);
            } else if (
                status === 'unfit' ||
                (status === 'wrong-size' && isAnotherSize(found, Number(row.ciphertextSize)))
            ) {
                await damagedObjectsRepository.markNoGoodCopy(row, false);
                counts.unfit++;
                few(counts.unfitObjects, row.objectId);
            } else if (status === 'wrong-size') {
                // Of the right size a moment before.
                throw new Error('The replica gave two sizes of the object.');
            } else if (status === 'lost') {
                await damagedObjectsRepository.markNoGoodCopy(row, null);
                counts.absent++;
            } else counts.leftAlone++;
            run.went();
        } catch (error) {
            if (signal?.aborted) return { ...counts, stopped: true };
            if (run.failed(row.objectId, error)) break;
        }
    }
    return counts;
}

type Listed = { key: string; modifiedAt: Date | null };

/*
 * The keys in a listing that nothing names and that are old enough to be sure
 * of it. A key no row names may be an upload whose complete is in flight, so
 * anything younger than the age bound waits for the next pass, and a key with
 * no timestamp is never touched.
 */
export function selectOrphans<T extends Listed>(
    listed: T[],
    known: Set<string>,
    now: Date,
    minAgeDays: number,
) {
    const cutoff = now.getTime() - minAgeDays * 24 * 3600 * 1000;
    return listed.filter(
        (entry) =>
            !known.has(entry.key) &&
            entry.modifiedAt !== null &&
            entry.modifiedAt.getTime() < cutoff,
    );
}

/*
 * A rolling sweep of the primary bucket: a bounded number of pages per run,
 * continuing from where the last run stopped and starting over when the
 * listing is exhausted. Paused after a database restore until the operator says
 * the restored database is complete.
 */
export async function sweepOrphans(
    { primary }: Stores,
    options: { pausedUntil?: Date | null; pages?: number; now?: Date } = {},
) {
    const now = options.now ?? new Date();
    if (options.pausedUntil && options.pausedUntil > now)
        return { skipped: 'paused' as const, pausedUntil: options.pausedUntil.toISOString() };
    const pages = options.pages ?? 20;
    let cursor = await driveRepository.getSweepCursor('orphans');
    const counts = {
        listed: 0,
        deleted: 0,
        completed: false,
        failed: 0,
        gaveUp: false,
        failures: [] as Failures['failures'],
    };
    const run = failing(counts);
    sweep: for (let page = 0; page < pages; page++) {
        const result = await primary.list(ORPHAN_PREFIX, cursor, 1000);
        counts.listed += result.objects.length;
        const known = await driveRepository.knownObjectKeys(result.objects.map((o) => o.key));
        for (const orphan of selectOrphans(result.objects, known, now, ORPHAN_MIN_AGE_DAYS)) {
            try {
                await primary.delete(orphan.key);
                counts.deleted++;
                run.went();
            } catch (error) {
                // The next run goes on behind it, and comes around to it again.
                cursor = orphan.key;
                if (run.failed(orphan.key.split('/').at(-1)!, error)) break sweep;
            }
        }
        cursor = result.objects.at(-1)?.key ?? cursor;
        if (!result.truncated) {
            counts.completed = true;
            cursor = null;
            break;
        }
    }
    await driveRepository.setSweepCursor('orphans', cursor);
    return counts;
}

/*
 * What the replica holds that nothing names: the copies of accounts deleted before their deletion
 * covered the replica too. Only counted, never deleted: `list` is all this can do there. The orphan
 * sweep's rules and its bounded pages, from a cursor of its own; a pass that took several runs is the
 * sum of theirs, up to the one that says `completed`. What it looked at is said beside it, as none of
 * five thousand and none of an empty listing are not the same: how many the replica listed, and how
 * many of those nothing names either but that aren't a week old there.
 *
 * Numbers alone, as this goes into the log. Nor is an error passed on, as a query's message holds the
 * keys it was asked for: its kind is said, and the next run counts those pages again.
 */
export async function countLeftAtReplica(
    { replica }: { replica: Pick<ObjectStore, 'list'> | null },
    options: { pausedUntil?: Date | null; pages?: number; now?: Date } = {},
) {
    if (!replica) return { skipped: 'no replica' as const };
    const now = options.now ?? new Date();
    if (options.pausedUntil && options.pausedUntil > now) return { skipped: 'paused' as const };
    const counts = { listed: 0, tooYoung: 0, objects: 0, bytes: 0, completed: false };
    try {
        let cursor = await driveRepository.getSweepCursor('left-at-replica');
        for (let page = 0; page < (options.pages ?? 20); page++) {
            // The outbox is drained beside this: what it deletes from here on may still be listed.
            const begun = await driveRepository.databaseNow();
            const { objects, truncated } = await replica.list(ORPHAN_PREFIX, cursor, 1000);
            const known = await driveRepository.knownObjectKeys(
                objects.map(({ key }) => key),
                begun,
            );
            const unnamed = objects.filter(({ key }) => !known.has(key));
            const left = selectOrphans(objects, known, now, ORPHAN_MIN_AGE_DAYS);
            counts.listed += objects.length;
            counts.tooYoung += unnamed.length - left.length;
            counts.objects += left.length;
            for (const { size } of left) counts.bytes += size;
            cursor = truncated ? (objects.at(-1)?.key ?? cursor) : null;
            if (!truncated) {
                counts.completed = true;
                break;
            }
        }
        await driveRepository.setSweepCursor('left-at-replica', cursor);
    } catch (error) {
        return { failed: sanitizeFailure(error) };
    }
    return counts;
}

/*
 * Objects that were deleted by name in a store that keeps versions, as the worker did before it knew
 * better: hidden, and their bytes still there. A bounded number of pages per run, each store from where
 * it stopped, and with the orphan sweep's rules: nothing that a row names, nothing hidden for less than
 * a week, and paused after a restore. A store that keeps no versions has nothing to say. One that keeps
 * them from these credentials is named (`unlisted`): what is hidden there stays, and nobody else hears.
 */
export async function sweepHidden(
    { primary, replica }: Stores,
    options: { pausedUntil?: Date | null; pages?: number; now?: Date } = {},
) {
    const now = options.now ?? new Date();
    if (options.pausedUntil && options.pausedUntil > now) return { skipped: 'paused' as const };
    const counts = {
        deleted: 0,
        unlisted: [] as string[],
        failed: 0,
        gaveUp: false,
        failures: [] as Failures['failures'],
    };
    for (const [name, store] of Object.entries({ primary, replica })) {
        if (!store) continue;
        const sweep = `hidden-${name}`;
        const run = failing(counts);
        let cursor = await driveRepository.getSweepCursor(sweep);
        pages: for (let page = 0; page < (options.pages ?? 20); page++) {
            const found = await store.listHidden(ORPHAN_PREFIX, cursor);
            if (found === 'refused') counts.unlisted.push(name);
            if (typeof found === 'string') break;
            const known = await driveRepository.knownObjectKeys(found.hidden.map(({ key }) => key));
            for (const { key } of selectOrphans(found.hidden, known, now, ORPHAN_MIN_AGE_DAYS)) {
                try {
                    await store.delete(key);
                    counts.deleted++;
                    run.went();
                } catch (error) {
                    // The next run goes on behind it, and comes around to it again.
                    cursor = key;
                    if (run.failed(key.split('/').at(-1)!, error)) break pages;
                }
            }
            cursor = found.next ?? null;
            if (!cursor) break;
        }
        await driveRepository.setSweepCursor(sweep, cursor);
    }
    return counts;
}

/*
 * Moves objects nobody has read in a season to the provider's cheaper class,
 * and brings back the ones read since they went cold; both are a rewrite in
 * place at the store and a column here. Without a configured class it does
 * nothing, which is the case on Garage and B2 today.
 */
export async function tierObjects(
    { primary }: Stores,
    options: { coldClass: string | null; limit?: number },
) {
    if (!options.coldClass) return { skipped: 'no cold class' as const };
    const limit = options.limit ?? 200;
    let cooled = 0;
    let warmed = 0;
    for (const row of await driveRepository.listWarmCandidates(TIER_IDLE_DAYS, limit)) {
        await primary.setStorageClass(row.objectKey, 'STANDARD');
        await driveRepository.setObjectStorageClass(row.objectId, 'standard');
        warmed++;
    }
    for (const row of await driveRepository.listTierCandidates(TIER_IDLE_DAYS, limit)) {
        await primary.setStorageClass(row.objectKey, options.coldClass);
        await driveRepository.setObjectStorageClass(row.objectId, 'cold');
        cooled++;
    }
    return { cooled, warmed };
}

/* ------------------------------------------------------------------------- */
/* Evidence                                                                   */
/* ------------------------------------------------------------------------- */

/*
 * Copies what each new report names into the evidence store, by report, and
 * deletes the copies of released reports, however they closed; a released
 * report is never copied, and one released mid-copy is purged on the same or
 * the next run, with whatever a run that was cut off had copied and not
 * written down. Without an evidence store every new report is marked skipped
 * and the hold on the primary bucket is the only preservation. A copy that
 * fails leaves the report failed for the operator to see, with the reason in
 * the run's log; the next run tries the remaining objects again. The copy is
 * verified: the store checks the digest.
 */
export async function copyEvidence(
    { primary, evidence }: { primary: ObjectStore; evidence: ObjectStore | null },
    limit = 20,
) {
    const counts = {
        reports: 0,
        copied: 0,
        skipped: 0,
        failed: 0,
        purged: 0,
        // Copied as they are, though they aren't what their writer signed.
        damaged: 0,
        // Copied without a comparison, as the list to compare it with is lost.
        listsLost: 0,
        failures: [] as { report: string; object: string; error: string }[],
    };
    for (const report of await reportsRepository.listReportsAwaitingEvidence(limit)) {
        counts.reports++;
        if (!evidence) {
            await reportsRepository.setEvidenceStatus(report.id, 'skipped');
            counts.skipped++;
            continue;
        }
        let failed = false;
        for (const object of await reportsRepository.listReportObjectsToCopy(report.id)) {
            try {
                const list = await signedList(object.objectId!);
                const found = list?.hashes && new Uint8Array(list.hashes.length);
                const passing = found && hashing(found, list.size);
                await evidence.copyFrom(
                    primary,
                    object.objectKey!,
                    evidenceKey(report.id, object.objectId!),
                    { verified: true, each: passing?.take },
                );
                if (list && !list.hashes) counts.listsLost++;
                if (list?.hashes && found && passing) {
                    const { hashes, size } = list;
                    const whole = passing.length() === size;
                    const [part, ...others] = unfitParts(hashes, found);
                    if (
                        whole &&
                        part &&
                        !others.length &&
                        (await isAsSigned(primary, object.objectKey!, { hashes, size, part }))
                    )
                        throw new Error('A part was damaged on its way to the evidence store.');
                    // Only marked: nothing is written over while the report holds it.
                    if (part || !whole) {
                        await damagedObjectsRepository.markDamaged(object.objectId!);
                        counts.damaged++;
                    }
                }
                await reportsRepository.markReportItemCopied(report.id, object.nodeId);
                counts.copied++;
            } catch (error) {
                failed = true;
                counts.failed++;
                if (counts.failures.length < 5)
                    counts.failures.push({
                        report: report.id,
                        object: object.objectId!,
                        error: said(error),
                    });
            }
        }
        await reportsRepository.setEvidenceStatus(report.id, failed ? 'failed' : 'copied');
    }
    if (evidence)
        for (const report of await reportsRepository.listReportsForEvidencePurge(limit)) {
            for (const objectId of await reportsRepository.listReportObjects(report.id))
                await evidence.deleteLatest(evidenceKey(report.id, objectId));
            await endEvidenceUploads(evidence, report.id);
            await reportsRepository.clearReportItemCopies(report.id);
            await reportsRepository.setEvidenceStatus(report.id, 'purged');
            counts.purged++;
        }
    return counts;
}

/*
 * Copies of a report's objects that were begun and never finished: a worker that was stopped leaves its parts, which are
 * the file's bytes as well. Where the store doesn't let these credentials list them, its own rule has to end them. One
 * that is listed and can't be ended leaves the report to the next run.
 */
async function endEvidenceUploads(evidence: ObjectStore, reportId: string) {
    let marker: Awaited<ReturnType<ObjectStore['listUploads']>>['next'];
    do {
        const page = await evidence
            .listUploads(evidenceKey(reportId, ''), marker)
            .catch((error: unknown) => {
                if (isNotAllowed(error)) return null;
                throw error;
            });
        if (!page) return;
        for (const { key, uploadId } of page.uploads) await evidence.abortMultipart(key, uploadId);
        marker = page.next;
    } while (marker);
}

/*
 * Answers operators' requests for the evidence copies: a presigned GET per
 * copied object, fifteen minutes, keyed by version so the page can read them
 * where it would read the primary copy. Requests of released reports are
 * neither listed nor answered. Runs for most of a minute polling the
 * table, so the operator waits seconds, not the schedule. Without an evidence
 * store every request fails with the reason.
 */
export const EVIDENCE_URL_TTL_SECONDS = 15 * 60;
export async function answerEvidenceRequests(
    { evidence }: { evidence: ObjectStore | null },
    options: { until?: number; pollMs?: number } = {},
) {
    const until = options.until ?? Date.now() + 50_000;
    const pollMs = options.pollMs ?? 2_000;
    const counts = { answered: 0, failed: 0, expired: 0 };
    counts.expired = await reportsRepository.deleteStaleEvidenceRequests();
    for (;;) {
        const pending = await reportsRepository.listPendingEvidenceRequests();
        for (const request of pending) {
            if (!evidence) {
                await reportsRepository.answerEvidenceRequest(request.id, {
                    status: 'failed',
                    error: 'No evidence store is configured on this instance.',
                });
                counts.failed++;
                continue;
            }
            try {
                const urls: Record<string, string> = {};
                for (const object of await reportsRepository.listReportObjectsCopied(
                    request.reportId,
                ))
                    if (object.versionId)
                        urls[object.versionId] = await evidence.presignGet(
                            evidenceKey(request.reportId, object.objectId!),
                            EVIDENCE_URL_TTL_SECONDS,
                        );
                await reportsRepository.answerEvidenceRequest(request.id, {
                    status: 'ready',
                    urls,
                    urlExpiresAt: new Date(Date.now() + EVIDENCE_URL_TTL_SECONDS * 1000),
                });
                counts.answered++;
            } catch (error) {
                await reportsRepository.answerEvidenceRequest(request.id, {
                    status: 'failed',
                    error: error instanceof Error ? error.message : 'The store refused.',
                });
                counts.failed++;
            }
        }
        if (Date.now() >= until) break;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return counts;
}
