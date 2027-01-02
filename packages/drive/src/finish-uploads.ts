import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import { driveRepository, unfinishedUploadsRepository } from '@hushos/db';
import { within } from './copy-object';
import { failing, type Failures } from './failures';
import type { ObjectStore } from './storage';
import { lacksPart, missingParts } from './stored-parts';

/*
 * Finishes the uploads nobody else will: whose device was gone before it heard that its file is there, or, signed over
 * all of its bytes, before it could ask (listUnfinished says which). The store is asked what it has, and by that the
 * file is published as its device would have had it, kept for its writer where it conflicts, or let go of; one of a
 * phone's backup that isn't whole waits, as its phone asks again. Only the store's own words count: no answer changes
 * nothing, and the upload is asked about again in an hour.
 *
 * Any number of workers may run this beside each other and beside the devices: each upload is taken first
 * (takeUnfinished), and what was found out counts only while it is still that taking.
 */

const AT_ONCE = 4;
const PAGE = 100;
/* The job has half an hour: none is begun after half of it, and the store has ten minutes to put one together. */
const BEGIN_FOR_MS = 15 * 60_000;
const PUT_TOGETHER_MS = 10 * 60_000;
const ASKED_MS = 30_000;

type Upload = unfinishedUploadsRepository.UnfinishedUpload;

export async function finishUploads(
    { primary }: { primary: ObjectStore },
    {
        signal,
        beginForMs = BEGIN_FOR_MS,
        askedMs = ASKED_MS,
    }: { signal?: AbortSignal; beginForMs?: number; askedMs?: number } = {},
) {
    const counts = {
        examined: 0,
        finished: 0,
        // Something changed while it was sent: its writer's app is told, and finishes it with new keys or lets go of it.
        kept: 0,
        letGo: 0,
        // Not whole, and its phone will ask for the end again.
        waiting: 0,
        // Of those, let go of because the store had it in parts only (in suite 4: not all of them, or a move's that were
        // never compared), or nothing any more.
        incomplete: 0,
        lostAtStore: 0,
        // Somebody else went on with it meanwhile.
        overtaken: 0,
        failed: 0,
        gaveUp: false,
        stopped: false,
        timeUp: false,
        failures: [] as Failures['failures'],
        // How long the one that waited longest had been due: hours, once this job is behind.
        oldestWaitMs: 0,
    };
    const run = failing(counts);
    const until = Date.now() + beginForMs;
    const ask = <T>(request: (signal: AbortSignal) => Promise<T>, ms = askedMs) =>
        within(ms, signal, request);

    /*
     * The whole object at the store as it is, or put together now; else why there is none.
     *
     * Put together only in suite 4, where the signature is over each part. In the others only the device knew which parts
     * were its own, and the store may have refused them. Nor a move whose parts nobody compared: its original stays.
     *
     * A part is missing once the store said so twice, since one may have come after the first list: it doesn't list it, or
     * says it doesn't have it after all, as Garage does of one whose repeat broke off.
     */
    async function atStore({ objectKey, multipartId, ...upload }: Upload) {
        if (upload.uncheckedMove) return 'incomplete';
        const made = () => ask((abort) => primary.head(objectKey, abort));
        if (upload.contentSuite !== SIGNED_CONTENT_SUITE) return (await made()) ?? 'incomplete';
        const { chunkCount, ciphertextSize } = upload;
        const whole = { chunkCount: chunkCount!, ciphertextSize: ciphertextSize! };
        for (let asked = 0; asked < 2; asked++) {
            const parts = await ask((abort) => primary.listParts(objectKey, multipartId, abort));
            // Put together before, its answer lost, or gone: the store ends what is never finished.
            if (!parts) return (await made()) ?? 'lost';
            if (missingParts(whole, parts).length) continue;
            const inOrder = [...parts].sort((a, b) => a.partNumber - b.partNumber);
            try {
                const stored = await ask(
                    (abort) => primary.completeMultipart(objectKey, multipartId, inOrder, abort),
                    PUT_TOGETHER_MS,
                );
                return stored ?? 'lost';
            } catch (error) {
                if (!lacksPart(error)) throw error;
            }
        }
        return 'incomplete';
    }

    async function finish(upload: Upload) {
        const attempt = await unfinishedUploadsRepository.takeUnfinished(upload.id);
        if (!attempt) {
            counts.overtaken++;
            return;
        }
        const stored = await atStore(upload);
        const result = await driveRepository.finishCompleting(
            upload.workspaceId,
            upload.id,
            // Lost, it has no parts to go on with: as good as an object of another size.
            stored === 'incomplete' ? null : stored === 'lost' ? 0n : BigInt(stored.size),
            undefined,
            attempt,
        );
        if (result.status === 'published') counts.finished++;
        else if (result.status === 'conflicted' || 'keptUntil' in result) counts.kept++;
        else if ('released' in result) {
            counts.letGo++;
            if (stored === 'lost') counts.lostAtStore++;
            if (stored !== 'incomplete') return;
            counts.incomplete++;
            // The store ends it by itself in time.
            await ask((abort) =>
                primary.abortMultipart(upload.objectKey, upload.multipartId, abort),
            ).catch(() => {});
        } else if ('waits' in result) counts.waiting++;
        else counts.overtaken++;
    }

    const over = () => {
        if (signal?.aborted) counts.stopped = true;
        else if (Date.now() >= until) counts.timeUp = true;
        return counts.stopped || counts.timeUp || counts.gaveUp;
    };
    while (!over()) {
        // Each that was looked at is out of the next page: taken for an hour, or no longer the worker's.
        const page = await unfinishedUploadsRepository.listUnfinished(PAGE);
        if (!page.length) break;
        for (const { waitedMs } of page)
            counts.oldestWaitMs = Math.max(counts.oldestWaitMs, Math.round(waitedMs));
        const waiting = page.values();
        const next = async () => {
            for (const upload of waiting) {
                if (over()) return;
                counts.examined++;
                try {
                    await finish(upload);
                    run.went();
                } catch (error) {
                    // Told to stop: as good as never looked at.
                    if (!signal?.aborted) run.failed(upload.objectId ?? upload.id, error);
                }
            }
        };
        await Promise.all(Array.from({ length: AT_ONCE }, next));
    }
    return counts;
}
