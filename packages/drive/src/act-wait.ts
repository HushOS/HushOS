import type { WriterKeys } from './record-writers';

/*
 * What one thing a person asked for goes by while it waits for what the server may still bring of who signed its
 * records. `at`: when it was asked for. What went without an answer before then is asked about again
 * (record-writers.ts).
 *
 * `left`: ten seconds, for each batch it asks about (`moreWait`), however many records are in it, and only the time
 * really waited counts. They are for a server that doesn't answer: once one batch had none in time, nothing more is
 * asked or waited for. A request for halves that fails twice counts as that (evidence.ts).
 *
 * The lattice halves are its own (evidence.ts), and gone with it. An act that checks everything before it begins needs
 * most of them twice, the check and the making, and they are too large to hold for thousands of files. So it notes
 * which it asked for together (`batches`, by the id of each), holds the last few of those (`inHand`), and asks for the
 * others once more, all of a batch again: what it asks the second time is what it asked the first.
 *
 * It belongs to the session it began in, and may take longer than that lasts. `begunIn`: whose session it was, by the
 * drive it is about, since a family's folder may be let go of alone (`stillIn`).
 *
 * `look`: for one item somebody looks at, what came for it. It outlives the wait. `check`: how the one check this is for
 * went, whatever came for the item since. `signal`: nobody waits any more, and what was asked for this alone is called off.
 */
export const LONGEST_WAIT_MS = 10_000;
/* For what is only looked at: whoever shows it goes on after ten seconds, and an answer after them still counts. */
export const LOOKED_FOR_MS = 60_000;
export type Half = { count: number; signature: string; index: number; path: string };
/* `halves` null: not in hand. */
export type HalfBatch = { ids: readonly string[]; halves: ReadonlyMap<string, Half> | null };
/*
 * What came for one item somebody looks at, by the ids of its halves and of the people it names: all that it is checked
 * with, for as long as this page keeps it, and nothing of whom this person trusts, nor of how a check went. `leftOut`: an
 * answer came without that half.
 */
export type LookEvidence = {
    readonly halves: Map<string, Half>;
    readonly leftOut: Set<string>;
    readonly people: Map<string, WriterKeys | 'nothing' | 'no answer'>;
};
/* `made`: it could be. `without`: the halves, by their ids, and the people it asked for and had no answer about. */
export type LookCheck = { made: boolean; readonly without: Set<string> };
export type ActWait = {
    left: number;
    /* What each batch has. */
    readonly longest: number;
    readonly at: number;
    readonly batches: Map<string, HalfBatch>;
    readonly inHand: HalfBatch[];
    readonly begunIn: Map<string, object>;
    readonly look?: LookEvidence;
    readonly check?: LookCheck;
    readonly signal?: AbortSignal;
};
export const newWait = (longest = LONGEST_WAIT_MS): ActWait => ({
    left: longest,
    longest,
    at: Date.now(),
    batches: new Map(),
    inHand: [],
    begunIn: new Map(),
});
export function moreWait(wait: ActWait) {
    if (wait.left > 0) wait.left = wait.longest;
}

/* Throws once the session it began in with this drive is over. Asked before anything else is done by it. */
export function stillIn(wait: ActWait, workspaceId: string, session: object) {
    const begun = wait.begunIn.get(workspaceId);
    if (!begun) wait.begunIn.set(workspaceId, session);
    else if (begun !== session) throw new Error('Your account was locked.');
}

/* 128 items each, by a name and a version: some 12 MB at most, as nearly every one has one of its own. */
const IN_HAND = 8;
/* The last used stay. */
export function holdBatch(wait: ActWait, batch: HalfBatch, halves = batch.halves) {
    const at = wait.inHand.indexOf(batch);
    if (at >= 0) wait.inHand.splice(at, 1);
    batch.halves = halves;
    wait.inHand.push(batch);
    while (wait.inHand.length > IN_HAND) wait.inHand.shift()!.halves = null;
}

/* Whether `work` was over before the wait was, or was called off. It goes on by itself after it, and never throws here. */
export async function overWithin(work: Promise<unknown>, wait: ActWait): Promise<boolean> {
    const from = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let end = () => {};
    const late = new Promise<false>((resolve) => {
        end = () => resolve(false);
        timer = setTimeout(end, Math.max(0, wait.left));
    });
    if (wait.signal?.aborted) end();
    wait.signal?.addEventListener('abort', end);
    const over = work.then(
        () => true,
        () => true,
    );
    try {
        const inTime = await Promise.race([over, late]);
        // Over is over, whatever the clock says: somebody may have set it, or the computer slept meanwhile. Only an
        // answer that didn't come ends the wait for good.
        wait.left = inTime ? Math.max(1, wait.left - Math.max(0, Date.now() - from)) : 0;
        return inTime;
    } finally {
        clearTimeout(timer);
        wait.signal?.removeEventListener('abort', end);
    }
}
