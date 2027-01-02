import { backoffDelay } from './reach';

/*
 * Cancels of uploads in suite 4 whose answer isn't here yet. The server finishes such an upload by itself once it is
 * signed and whole, so one that was cancelled while nobody answered would be a file again later. What is kept is its
 * ids and nothing of the file. They are sent again until they are answered: on after each pause while the page is open,
 * and at the next start. Any answer ends it, that the upload isn't known any more as well, but not that the server is
 * just finishing it. That it had become a file by then is told, once.
 */
export type LateCancel = { workspaceId: string; uploadId: string };
/* Where they outlast the page. Any of it may throw, and then they are kept as long as the page is open. */
export type LateCancelStore = {
    list(): LateCancel[];
    add(cancel: LateCancel): void;
    drop(cancel: LateCancel): void;
};
/* What a cancel heard: that nothing comes of the upload, or not for this person to ask; that it is a file; or nothing yet. */
type Heard = 'over' | 'there' | null;
export type LateCancels = ReturnType<typeof createLateCancels>;

export function createLateCancels(
    /* Asks once. */
    send: (cancel: LateCancel) => Promise<Heard>,
    {
        store,
        tooLate,
        clear = async () => {},
        stands = () => true,
        random,
    }: {
        store?: LateCancelStore;
        /* One of them had become a file. */
        tooLate?: () => void;
        /* Lets go of what this device still has of those uploads; rejects where it can't. */
        clear?: (uploadIds: Set<string>) => Promise<void>;
        /* Whether the session they are of goes on. */
        stands?: () => boolean;
        random?: () => number;
    } = {},
) {
    const kept = new Map<string, LateCancel>();
    /* Being sent, by this or by the cancel itself. */
    const out = new Set<string>();
    /* Every one there was since this page opened: what is left of its upload here is nothing to go on with. */
    const noted = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;

    const stored = (work: (store: LateCancelStore) => void) => {
        try {
            if (store) work(store);
        } catch {
            // Locked, or storage refused.
        }
    };
    function note(cancel: LateCancel) {
        kept.set(cancel.uploadId, cancel);
        noted.add(cancel.uploadId);
    }
    /* Those of before this page, or of a tab that closed since. Whether there were any it didn't know. */
    function read() {
        const { size } = noted;
        stored((at) => {
            for (const cancel of at.list()) if (!noted.has(cancel.uploadId)) note(cancel);
        });
        return noted.size > size;
    }
    function answered(cancel: LateCancel, heard: Heard) {
        // By the tab that takes its note away: another one may have asked as well.
        let here = !store && kept.has(cancel.uploadId);
        kept.delete(cancel.uploadId);
        stored((at) => {
            here = at.list().some(({ uploadId }) => uploadId === cancel.uploadId);
            at.drop(cancel);
        });
        if (heard === 'there' && here && stands()) tooLate?.();
    }
    async function ask(cancel: LateCancel, by = send, cleared = true) {
        if (out.has(cancel.uploadId)) return;
        out.add(cancel.uploadId);
        const heard = await by(cancel).catch(() => null);
        out.delete(cancel.uploadId);
        if (heard && cleared) answered(cancel, heard);
    }
    function later() {
        clearTimeout(timer);
        if (!kept.size) {
            tries = 0;
            return;
        }
        timer = setTimeout(() => void again(), backoffDelay(++tries, random));
    }
    function stop() {
        clearTimeout(timer);
        kept.clear();
    }
    async function again() {
        clearTimeout(timer);
        if (!stands()) return stop();
        if (!kept.size) return;
        // Its note goes last: without it, what is left here would be taken up again.
        const cleared = await clear(new Set(kept.keys())).then(
            () => true,
            () => false,
        );
        if (!stands()) return stop();
        await Promise.all(Array.from(kept.values(), (cancel) => ask(cancel, send, cleared)));
        later();
    }
    const noteIt = (cancel: LateCancel) => {
        note(cancel);
        stored((at) => at.add(cancel));
    };
    return {
        /* Ahead of `cancel`, where something is waited for before it. */
        note: noteIt,
        /*
         * Cancels one by `by`, which also waits for what this device has of it to go: noted first, so that a page that
         * closes now still cancels it at the next start.
         */
        async cancel(cancel: LateCancel, by: (cancel: LateCancel) => Promise<Heard>) {
            noteIt(cancel);
            await ask(cancel, by);
            if (kept.has(cancel.uploadId)) later();
        },
        /* Whether this upload was cancelled, heard by now or not. */
        has(uploadId: string) {
            if (read()) void again();
            return noted.has(uploadId);
        },
        /* Those of before this page, at its start. */
        takeUp() {
            read();
            return again();
        },
        /* A sign-out: each goes once more, not waited for, and nothing of them stays. */
        letGo() {
            const all = Array.from(kept.values());
            stop();
            for (const cancel of all) {
                void send(cancel).catch(() => {});
                stored((at) => at.drop(cancel));
            }
        },
        /* Another tab signs out, which sends them. */
        stop,
    };
}
