/*
 * Whether HushOS answers this device. A browser says it is online with a Wi-Fi that has no internet
 * behind it, so nothing here goes by that: after a request nobody answered, HushOS itself is asked,
 * once for all that failed together. While it doesn't answer either, whatever waits here waits on, and
 * it is asked again, later each time (and at once when the browser has a network back). Once it does,
 * everything goes on. One that answers while the store doesn't has the try counted as any other: a
 * fault, not an outage.
 *
 * It asks only while something waits: `live` says so of each, looked at before every question.
 */

/* `answered`: it is there, so the try counts. `back`: it is there again. `over`: nothing waits any more. */
export type Waited = 'answered' | 'back' | 'over';
type Waiter = { live: () => boolean; resolve: (how: Waited) => void };

/* 511: a network that wants signing in to, by its own admission. It stands in for whoever was asked. */
const NETWORK_SIGN_IN = 511;
/* Whether a status is no answer of the one that was asked: none came (0), or the network's own. */
export const nobodyAnswered = (status: number) => status === 0 || status === NETWORK_SIGN_IN;

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
export function backoffDelay(attempt: number, random = Math.random) {
    // Exponential with full jitter, capped: every client that lost the store at the
    // same moment must not retry in the same instant.
    const ceiling = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
    return Math.floor(random() * ceiling);
}

export type Reach = ReturnType<typeof createReach>;
export function createReach({
    ask,
    random = Math.random,
}: {
    /* Whether HushOS answers now. It gives up by itself; one that throws had no answer. */
    ask: () => Promise<boolean>;
    random?: () => number;
}) {
    const waiters = new Set<Waiter>();
    const listeners = new Set<() => void>();
    let lost = false;
    let asking = false;
    /* A network came back while the question from before it was still out. */
    let again = false;
    let unanswered = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function become(next: boolean) {
        if (lost === next) return;
        lost = next;
        if (typeof window !== 'undefined')
            if (lost) window.addEventListener('online', online);
            else window.removeEventListener('online', online);
        for (const listener of listeners) listener();
    }
    function online() {
        unanswered = 0;
        if (asking) again = true;
        else void question();
    }
    function settle(how: Waited, which: Waiter[]) {
        for (const waiter of which) {
            waiters.delete(waiter);
            waiter.resolve(how);
        }
    }
    /* Lets go of what no longer waits; with nothing left there is nothing to ask for. */
    function prune() {
        settle(
            'over',
            [...waiters].filter((waiter) => !waiter.live()),
        );
        if (waiters.size) return;
        clearTimeout(timer);
        unanswered = 0;
        become(false);
    }
    async function question() {
        clearTimeout(timer);
        prune();
        if (asking || !waiters.size) return;
        asking = true;
        again = false;
        const there = await ask().catch(() => false);
        asking = false;
        if (there) {
            const how = lost ? 'back' : 'answered';
            unanswered = 0;
            // What waits hears first: whoever listens then finds nothing waiting on a line that is back.
            settle(how, [...waiters]);
            become(false);
            return;
        }
        prune();
        if (!waiters.size) return;
        become(true);
        if (again) return void question();
        timer = setTimeout(() => void question(), backoffDelay(++unanswered, random));
    }
    return {
        /*
         * After a try nobody answered: how it stands with HushOS, asked now unless that is known to be out
         * of reach. Resolves once it answers, or once `live` no longer says that anything waits.
         */
        wait(live: () => boolean) {
            return new Promise<Waited>((resolve) => {
                waiters.add({ live, resolve });
                if (!lost) void question();
            });
        },
        /* Something may have stopped waiting (cancelled, paused): nothing is asked for it any more. */
        prune,
        /* Something waits to hear how it stands, or for it to be back. */
        waited: () => waiters.size > 0,
        /* HushOS is out of reach, and something waits for it. */
        lost: () => lost,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
    };
}
