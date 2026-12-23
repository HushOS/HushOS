import {
    RotationOutdatedError,
    RotationRefusedError,
    RotationUnopenedError,
    sameAsShown,
    type DriveNode,
} from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { toast } from '@/components/ui/toast';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { driveClient, driveError, driveKeys, folderQueryOptions } from '@/lib/drive/drive';
import { folderWalkLock } from '@/lib/drive/folder-walk-lock';
import { newlyUnopened, unopenedWords } from '@/lib/drive/unopened-items';

/*
 * Revocation stops the server; rotation shuts the door. After a share or link
 * is stopped, the owner's device re-keys the node and everything beneath it,
 * re-sealing what remains shared. It runs in the background of the tab and,
 * if the tab closes first, resumes the next time this account opens Drive.
 */

let running: Promise<unknown> | null = null;
let finished = 0;

/*
 * Puts `work` behind whatever key change this tab is walking, and empties the queue when the last
 * one ends, only if nothing was queued after it: until then rotationSettled must wait for that one,
 * or a link made meanwhile is sealed under the key it replaces, and stops with it. Emptied, a later
 * opening of Drive (after a lock and an unlock, say) resumes what is pending again. One that failed
 * holds up nothing behind it.
 */
function enqueue(work: () => Promise<void>) {
    const tail: Promise<void> = (running ?? Promise.resolve()).then(work, work).finally(() => {
        if (running === tail) running = null;
    });
    running = tail;
    return tail;
}

/*
 * One item's key change behind those this tab walks already, for an item put right after someone
 * else's change (lib/drive/kept-items.ts): what waits for keys to settle (`rotationSettled`) waits
 * for it too, and nothing is said of it.
 */
export async function changeKeysInTurn<T>(work: () => Promise<T>): Promise<T> {
    let outcome!: T;
    await enqueue(async () => {
        outcome = await work();
    });
    return outcome;
}

/*
 * When a rotation stops (most often because the people this person trusts
 * could not be loaded, and nothing is ever re-signed without them), it is
 * tried again after these pauses, the last of them over and over while Drive is open in this
 * session: until it is through, someone who was stopped may still hold a key that opens something.
 */
const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000];

/* The changes waiting to be tried again. */
const waiting = new Set<KeyChange>();
/*
 * Whether `newer`, as it starts, does all that `older` would. A stop's does, of the same item: it starts
 * after both. One found running may have begun before a stop, and answers for none.
 */
const covers = (newer: KeyChange, older: KeyChange) =>
    newer === older || (newer.nodeId === older.nodeId && !!newer.stop);
/* Whether nothing was started for it yet, as far as this tab knows: it is this tab's to remember. */
const unstarted = (change: KeyChange) => change.stop?.started === false;

const shownAndOnline = () => document.visibilityState === 'visible' && navigator.onLine;
/* Settles once this tab is shown and online; at once when it is. */
function untilShownAndOnline() {
    return new Promise<void>((resolve) => {
        const look = () => {
            if (!shownAndOnline()) return;
            document.removeEventListener('visibilitychange', look);
            window.removeEventListener('online', look);
            resolve();
        };
        document.addEventListener('visibilitychange', look);
        window.addEventListener('online', look);
        look();
    });
}

/* Whether a try may go now: the first ones do by themselves, any after the last pause while the tab is shown and online. */
const mayGo = (attempt: number) => attempt <= RETRY_DELAYS_MS.length || shownAndOnline();

/*
 * One tab at a time walks this drive's keys, and the others wait: a share or a link made here meanwhile
 * goes out once this tab's own change is through, under the new key.
 */
function walk(change: KeyChange, attempt: number) {
    return folderWalkLock(change.workspaceId, async () => {
        // The wait may have been long: locked by then, nothing of it goes to the server.
        if (!change.stands()) throw new Error('Unlock your account first.');
        if (!mayGo(attempt)) return 'later' as const;
        return change.work();
    });
}

/*
 * Runs quietly: stopping a share or a link already said what happened, and the
 * re-keying behind it is not something a person acts on. Only a failure is
 * said, once, since it is tried again on its own. Each finished rotation is
 * counted on the document, so a test can wait for the door to shut.
 *
 * Once the session it was tried in is over (a lock or a sign-out) it is not tried again from here:
 * opening Drive resumes one the server holds, and both would re-key everything twice. A stop no
 * change was started for is known to nobody else: it waits (`unsent`) for this account's next
 * opening, however long it stays locked, as ids alone. A sign-out forgets it, as it does all else
 * kept of the account; so does a refusal for good, the item being gone or no longer theirs.
 */
type KeyChange = {
    /* The item whose keys change. */
    nodeId: string;
    workspaceId: string;
    /* Whose it is, and the sign-in it belongs to (deviceSession). */
    account: string | null;
    generation: number;
    /* Null: over, another tab or device finished it. */
    work: () => Promise<{ rotated: number } | null>;
    /*
     * Someone was stopped here, and whether the server has the change of its keys that this owes. None
     * for one found running, which may be for another reason (kept-items.ts).
     */
    stop: { started: boolean } | null;
    /* Whether the session of its last try is still the one here. */
    stands: () => boolean;
};
const unsent = new Set<KeyChange>();
/*
 * The running change this page found that only an update finishes, and which holds up every other.
 * While Drive opens with it, neither it nor a stop left waiting for it is tried again from this page.
 */
let forUpdate: RotationOutdatedError | null = null;
deviceSession.onSignedOut(() => {
    forUpdate = null;
    unsent.clear();
    waiting.clear();
});
const here = () => authClient.store.getState().unlockedUserId;
async function quietly(queryClient: QueryClient, change: KeyChange, attempt = 0): Promise<void> {
    const signedOut = () => deviceSession.generation() !== change.generation;
    if (signedOut()) return;
    const stands = (change.stands = sessionNow());
    for (const left of [unsent, waiting])
        for (const older of left) if (covers(change, older)) left.delete(older);
    // Nor is one of a session that is over tried again: a stop that is still owed is among `unsent`.
    for (const older of waiting) if (!older.stands()) waiting.delete(older);
    let putOff = false;
    try {
        const result = await walk(change, attempt);
        putOff = result === 'later';
        if (result === 'later') {
            // The same try, once the tab is shown and online again.
            if (unstarted(change)) unsent.add(change);
            queueTry(queryClient, change, attempt);
        } else if (result) countFinishedRotation();
    } catch (error) {
        if (signedOut()) return;
        if (unstarted(change)) {
            // In the session that asked alone: in another, it says nothing of this account.
            if (stands() && error instanceof RotationRefusedError) return;
            unsent.add(change);
        }
        if (!stands()) {
            // Drive may have opened again while this held the queue, and resumed nothing then.
            resumePendingRotation(queryClient);
            return;
        }
        // What doesn't open won't by itself: it is said once, with the way out, and nothing is tried
        // again from here until Drive next opens.
        if (error instanceof RotationUnopenedError) {
            // It may have been another item's, finished first.
            const within = { within: error.nodeId, family: false };
            const words = await unopenedWords(driveClient, error.items, within);
            // Noted as said only as it is. It asks for something to be done, so it stays until it
            // is closed (or a lock).
            if (await newlyUnopened(change.account!, error.items, stands))
                toast.add({ type: 'error', ...words, timeout: 0 });
            return;
        }
        const item = driveClient.catalogued(change.nodeId);
        const name = item && !item.openError ? item.name : null;
        // Only a newer version of the page can finish what runs, this one's or another's before it.
        const outdated = error instanceof RotationOutdatedError;
        if (outdated) forUpdate = error;
        // Said as it first stops, and once more when the pauses grow no longer.
        if (outdated || attempt === 0 || attempt === RETRY_DELAYS_MS.length) {
            toast.add({
                type: 'error',
                title: change.stop
                    ? `Stopping access${name ? ` to “${name}”` : ''} didn’t finish`
                    : `Securing ${name ? `“${name}”` : 'a folder'} didn’t finish`,
                description: `${driveError(error)}${outdated ? '' : ' HushOS tries again shortly.'}`,
            });
        }
        const pause = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
        if (!outdated) queueTry(queryClient, change, attempt + 1, pause);
    } finally {
        // Every envelope under the root changed: listings and shares are stale.
        if (!putOff) await queryClient.invalidateQueries({ queryKey: driveKeys.all });
    }
}

/*
 * Queues the change's next try, after `pause`. Whether it is still wanted, and may go now, is asked as
 * its turn comes: another walk may have been ahead of it for minutes.
 */
function queueTry(queryClient: QueryClient, change: KeyChange, attempt: number, pause = 0) {
    const { stands } = change;
    waiting.add(change);
    const queue = () =>
        void enqueue(async () => {
            if (!stands() || !waiting.has(change)) return;
            if (mayGo(attempt)) await quietly(queryClient, change, attempt);
            else void untilShownAndOnline().then(queue);
        });
    setTimeout(() => (mayGo(attempt) ? queue() : void untilShownAndOnline().then(queue)), pause);
}

/* One more key change walked to its end on this page (a family folder's too), for tests to wait on. */
export function countFinishedRotation() {
    finished++;
    document.documentElement.dataset.keyRotations = String(finished);
}

const keyChange = (
    { id: nodeId, workspaceId }: Pick<DriveNode, 'id' | 'workspaceId'>,
    work: KeyChange['work'],
    stop: KeyChange['stop'],
): KeyChange => ({
    nodeId,
    workspaceId,
    account: here(),
    generation: deviceSession.generation(),
    work,
    stop,
    stands: sessionNow(),
});

/* Rotate after a revocation; a rotation already running in this tab finishes first. */
export function rotateAfterRevoke(queryClient: QueryClient, node: DriveNode) {
    const { id, workspaceId, kind, parentId } = node;
    const stop = { started: false };
    const work = () => driveClient.rotateSince({ id, workspaceId, kind, parentId }, stop);
    const change = keyChange(node, work, stop);
    return enqueue(() => quietly(queryClient, change));
}

export const CHANGED_SINCE_SHOWN = 'This item changed. Look at it again, then share it.';

/* Settles when any rotation this tab started has ended, however it did; at once when none runs. */
export async function rotationSettled(): Promise<void> {
    await running?.catch(() => {});
}

/*
 * The node as it is now, for anything sealed under its key. A dialog keeps the
 * node it was opened with, and stopping a share or link from that same dialog
 * rotates the key beneath it; a seal under the epoch it remembers would be
 * refused by the worker and the server alike. So: let the rotation finish, then
 * read the node back from the listing the rotation refreshed. One renamed, or
 * given new contents, since the dialog showed it is refused: what a person
 * shares is what they saw.
 */
export async function currentNode(queryClient: QueryClient, node: DriveNode): Promise<DriveNode> {
    await rotationSettled();
    if (!node.parentId) return node;
    // From the folder's own client: a family folder's item is listed by its family's, never by My files'.
    const listing = await queryClient.fetchQuery(
        folderQueryOptions(node.parentId, node.workspaceId),
    );
    const now = listing.children.find((child) => child.id === node.id) ?? node;
    if (!sameAsShown(node, now)) throw new Error(CHANGED_SINCE_SHOWN);
    return now;
}

/*
 * The change that runs in this drive, to take up; null when there is none, or when it isn't this
 * page's to try now: only an update finishes it, or a change that waits for its next try in this
 * session takes it up then, being of the same item, or a stop that first finishes whatever runs.
 */
function found(): KeyChange | null {
    const pending = driveClient.pendingRotation();
    if (!here() || !driveClient.workspace || !pending || leftForUpdate(pending)) return null;
    for (const change of waiting)
        if (change.stands() && (unstarted(change) || change.nodeId === pending.nodeId)) return null;
    const { workspaceId } = driveClient.workspace;
    const work = () => driveClient.resumeRotationOf(workspaceId, pending.nodeId);
    return keyChange({ id: pending.nodeId, workspaceId }, work, null);
}
const leftForUpdate = (pending: { nodeId: string; targetEpoch: number }) =>
    pending.nodeId === forUpdate?.nodeId && pending.targetEpoch === forUpdate.targetEpoch;

/*
 * On opening Drive: a rotation left unfinished, by this tab or another device, or else the stops of
 * this account's that this tab knows no change was started for. Each of those finishes whatever runs
 * itself, before its own.
 *
 * What runs here by then may end without taking it up, being of a session that is over. So whether
 * it is still to be done is asked in its turn (`found`), which a share made meanwhile waits for too.
 */
let looking = false;
export function resumePendingRotation(queryClient: QueryClient) {
    const account = here();
    if (!account || !driveClient.workspace) return;
    const pending = driveClient.pendingRotation();
    if (pending && leftForUpdate(pending)) return;
    // Not those that wait for their next try in this session: they go by themselves.
    const left = [...unsent].filter(
        (change) => change.account === account && !(change.stands() && waiting.has(change)),
    );
    for (const change of left) unsent.delete(change);
    if (pending && !left.length && !looking) {
        looking = true;
        void enqueue(async () => {
            looking = false;
            const change = found();
            if (change) await quietly(queryClient, change);
        });
    }
    for (const change of left) void enqueue(() => quietly(queryClient, change));
}
