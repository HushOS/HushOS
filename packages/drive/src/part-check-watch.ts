import { appEnv } from '@hushos/env/app';
import { storageEnv } from '@hushos/env/storage';
import { log, sanitizeFailure } from '@hushos/logging';
import type { PartCheck } from '@hushos/db/schema';
import { browsersMaySend, tryForms, Unanswered, type StoreForm } from './part-check';
import { primaryStore } from './storage';

/*
 * What this process knows of how its store checks the parts of signed uploads (part-check.ts). Tried when the server
 * starts, which waits for nothing, and once a day after that, as a store may change.
 */
const AGAIN_SECONDS = 24 * 3600;
/* After a try the store gave no answer to, and from the last on each time. What was known until then stands. */
const RETRY_SECONDS = [5, 15, 60, 300];
/* How long one try may take in all, and how long a request waits for the first. */
const TRY_MS = 60_000;
const WAIT_MS = 5_000;

type Found = Awaited<ReturnType<typeof tryForms>>;
export type Asks = {
    set: PartCheck | 'auto';
    tryForms: (set: StoreForm | 'auto', stop: AbortSignal) => Promise<Found>;
    browsersMaySend: (form: StoreForm, stop: AbortSignal) => Promise<boolean | null>;
};

const UNCHECKED =
    'an upload whose bytes were damaged on the way is found only when somebody opens the file, which their app then refuses to do.';
export function watchPartCheck({ set, ...ask }: Asks) {
    if (set === 'off') {
        const start = () =>
            log.warn({
                message: `STORAGE_PART_CHECK is off: the store isn’t asked to check uploads, so ${UNCHECKED}`,
            });
        return { start, now: async () => set, known: () => set, stop: () => {} };
    }
    let known: PartCheck | null = null;
    let trying: Promise<void> | null = null;
    let unanswered = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = new AbortController();

    function say(found: StoreForm | 'none') {
        if (found !== 'none') {
            log.info({ message: 'The store checks every part of a signed upload.', form: found });
        } else if (set === 'auto') {
            log.warn({
                message: `The store takes parts of an upload whose bytes aren’t the ones announced, whichever way it is told. Uploads go on, but ${UNCHECKED} See “Checking uploads at the store” in docs/self-hosting.md.`,
            });
        } else {
            log.error({
                message: `STORAGE_PART_CHECK is ${set}, but the store takes wrong bytes that way, or doesn’t know it. It isn’t used: ${UNCHECKED} Set it to auto to have every way tried.`,
            });
        }
    }
    async function lookAt(form: StoreForm, stop: AbortSignal) {
        if ((await ask.browsersMaySend(form, stop)) === false)
            log.warn({
                message:
                    'The store’s CORS rule doesn’t let browsers send the header that parts are checked by, so uploads from the web will fail. See “Checking uploads at the store” in docs/self-hosting.md.',
                form,
            });
    }

    async function run() {
        clearTimeout(timer);
        const stop = AbortSignal.any([stopped.signal, AbortSignal.timeout(TRY_MS)]);
        let after = AGAIN_SECONDS;
        const found = await ask
            .tryForms(set as Exclude<typeof set, 'off'>, stop)
            .catch((error: unknown) => new Unanswered('failed', 'off', { cause: error }));
        if (stopped.signal.aborted) return;
        if (found instanceof Unanswered) {
            after = RETRY_SECONDS[Math.min(unanswered++, RETRY_SECONDS.length - 1)]!;
            log.warn({
                message: 'The store couldn’t be asked how it checks the parts of an upload.',
                againInSeconds: after,
                form: found.form,
                failure: sanitizeFailure(found),
            });
        } else {
            unanswered = 0;
            const now = found === 'none' ? 'off' : found;
            if (now !== known) say(found);
            known = now;
            if (found !== 'none') void lookAt(found, stop);
        }
        timer = setTimeout(() => void tryNow(), after * 1000);
        timer.unref();
    }
    /* One at a time, however many ask. */
    const tryNow = () =>
        (trying ??= run().finally(() => {
            trying = null;
        }));

    return {
        start: () => void tryNow(),
        /* How an upload that begins now has its parts checked; null while the store hasn't answered yet. */
        async now(): Promise<PartCheck | null> {
            if (known) return known;
            let late: ReturnType<typeof setTimeout> | undefined;
            const waited = new Promise<void>((done) => {
                late = setTimeout(done, WAIT_MS);
            });
            await Promise.race([tryNow(), waited]).finally(() => clearTimeout(late));
            return known;
        },
        /* The same without asking, for what a client is told before it begins anything. */
        known: () => known,
        stop() {
            clearTimeout(timer);
            stopped.abort();
        },
    };
}

/* One for the process, though a bundler may give the server more than one copy of this module. */
const registry: unique symbol = Symbol.for('hushos.drive.part-check');
const shared = globalThis as typeof globalThis & {
    [registry]?: ReturnType<typeof watchPartCheck>;
};
export const partCheck = () =>
    (shared[registry] ??= watchPartCheck({
        set: storageEnv.STORAGE_PART_CHECK,
        tryForms: (set, stop) => tryForms(primaryStore(), set, stop),
        browsersMaySend: (form, stop) =>
            browsersMaySend(primaryStore(), form, new URL(appEnv.APP_ORIGIN).origin, stop),
    }));
