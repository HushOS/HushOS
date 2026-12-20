import type { NodeView } from '@hushos/drive/api';
import type { DriveClient, KeptPass } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving } from '@/lib/auth/auth-view';
import {
    clientFor,
    driveKeys,
    groupOfSpace,
    onKeptSaid,
    onSpaceForgotten,
} from '@/lib/drive/drive';
import { folderWalkLock } from '@/lib/drive/folder-walk-lock';
import { forgetRestoredIn, noteRestored } from '@/lib/drive/restored';
import { changeKeysInTurn, countFinishedRotation } from '@/lib/drive/rotation';

/*
 * When this browser looks at what others' moves and renames replaced (DriveClient `settleKept`): the
 * owner's in their own drive, a manager's in a family folder, as the feed says something waits. In the
 * background once the drive is up, one tab at a time, and a bounded pass at a time. Nobody is told of
 * a look that finds nothing wrong.
 *
 * The server keeps everything until it is settled, so a pass that is cut short is simply taken up later,
 * here or on another device.
 */

/*
 * Between two looks at one drive: an editor at work moves things all the time, and each look is a
 * request or two. Twice as long after each in a row that came to nothing, up to the longest.
 */
const REST_MS = 30_000;
const LONGEST_REST_MS = 10 * 60_000;
/* After one that failed. */
const FAILED_MS = 2 * 60_000;
/* How long Replace keys waits for a look that is due, before it goes on without. */
const BEFORE_REPLACE_MS = 15_000;

type Drive = {
    waiting: boolean;
    head: number;
    running: Promise<void> | null;
    restUntil: number;
    /* Looks in a row that came to nothing. */
    idle: number;
};
const drives = new Map<string, Drive>();
deviceSession.onSignedOut(() => drives.clear());
const driveOf = (workspaceId: string) => {
    let drive = drives.get(workspaceId);
    if (!drive)
        drives.set(
            workspaceId,
            (drive = { waiting: false, head: 0, running: null, restUntil: 0, idle: 0 }),
        );
    return drive;
};

/*
 * `hushos.kept-checked:<userId>:<workspaceId>`: what looks could do nothing about (an item in the
 * Trash, one that can't be opened), each with the newest change number among it and the folders above
 * it, and the drive's own at the last look that only found those. None is looked at again until it
 * changes, nor the drive until anything in it does. `v` goes up when a look learns to do more.
 */
const CHECKED = 'hushos.kept-checked:';
const LOOK_VERSION = 1;
const MOST_LEFT = 2_000;
type Checked = { v: number; head: number; left: Record<string, number> };
const NOTHING: Checked = { v: LOOK_VERSION, head: 0, left: {} };
function checkedOf(workspaceId: string): Checked {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId) return NOTHING;
    try {
        const stored = localStorage.getItem(`${CHECKED}${userId}:${workspaceId}`);
        const checked = JSON.parse(stored ?? 'null') as Checked | null;
        return checked?.v === LOOK_VERSION ? checked : NOTHING;
    } catch {
        return NOTHING;
    }
}
function remember(workspaceId: string, head: number, left: ReadonlyMap<string, number>) {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId || !deviceSession.open()) return;
    try {
        const at = `${CHECKED}${userId}:${workspaceId}`;
        const checked: Checked = {
            v: LOOK_VERSION,
            head,
            left: Object.fromEntries([...left].slice(-MOST_LEFT)),
        };
        if (head || left.size) localStorage.setItem(at, JSON.stringify(checked));
        else localStorage.removeItem(at);
    } catch {
        // Storage refused: looked at once more after the next reload.
    }
}
/* A family folder this device no longer has: nothing of what was looked at there stays. */
function forget(workspaceId: string) {
    drives.delete(workspaceId);
    remember(workspaceId, 0, new Map());
    forgetRestoredIn(workspaceId);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/* A moment the page has nothing better to do, and its own rows are drawn. False once `stands` is. */
async function settledPage(client: DriveClient, stands: () => boolean) {
    while (!['ready', 'failed'].includes(client.catalogueState.phase)) {
        if (!stands()) return false;
        await pause(500);
    }
    await new Promise<void>((resolve) => {
        if ('requestIdleCallback' in window)
            window.requestIdleCallback(() => resolve(), { timeout: 10_000 });
        else setTimeout(resolve, 500);
    });
    return stands();
}
/* One tab for each drive; another tab's look is as good as this one's. */
async function inOneTab(workspaceId: string, work: () => Promise<void>) {
    if (!navigator.locks) return work();
    await navigator.locks.request(
        `kept-items:${workspaceId}`,
        { ifAvailable: true },
        async (lock) => {
            if (lock) await work();
        },
    );
}

let queries: QueryClient | null = null;
async function look(workspaceId: string, drive: Drive) {
    const session = sessionNow();
    const stands = () => session() && !isLeaving();
    const client = clientFor(workspaceId);
    const { head } = drive;
    const known = new Map(Object.entries(checkedOf(workspaceId).left));
    const found = new Map<string, number>();
    let [moved, shown, retry] = [false, false, false];
    let pass: KeptPass | null = null;
    try {
        do {
            pass = await client.settleKept(workspaceId, {
                ...(pass?.next ? { from: pass.next } : {}),
                known,
                stands,
                onRestored: noteRestored,
                changeKeys: (node) => changeKeys(client, node),
            });
            for (const [id, stamp] of pass.leftAt) {
                known.set(id, stamp);
                found.set(id, stamp);
            }
            retry ||= pass.retry;
            shown ||= pass.restored + pass.rekeyed > 0;
            moved ||= shown || pass.confirmed > 0;
        } while (pass.more && (await settledPage(client, stands)));
        if (!stands()) return;
        // Nothing moved and something is left: the same until the drive changes, unless it failed for
        // a reason that passes. Through to the end, only what was found on the way is still there to
        // remember.
        remember(workspaceId, pass.left && !moved && !retry ? head : 0, pass.more ? known : found);
        drive.idle = moved ? 0 : drive.idle + 1;
        drive.restUntil = Date.now() + Math.min(REST_MS * 2 ** drive.idle, LONGEST_REST_MS);
    } catch {
        // Out of reach, locked, or held up by another change: the next word of the feed tries again.
        drive.restUntil = Date.now() + FAILED_MS;
    } finally {
        if (shown) void queries?.invalidateQueries({ queryKey: driveKeys.all });
    }
}
/* New keys for one item, behind whatever this browser is walking in that drive already. */
async function changeKeys(client: DriveClient, node: NodeView) {
    const work = () => client.changeKeptKeys(node);
    if (groupOfSpace(node.workspaceId) === null) return changeKeysInTurn(work);
    const outcome = await folderWalkLock(node.workspaceId, work);
    if (outcome === 'rekeyed') countFinishedRotation();
    return outcome;
}
function start(workspaceId: string, drive: Drive) {
    const running = inOneTab(workspaceId, () => look(workspaceId, drive)).finally(() => {
        if (drive.running === running) drive.running = null;
    });
    drive.running = running;
    return running;
}

/* Looks whenever a feed says something waits, until the returned function is called. Mounted once (DriveShell). */
export function watchKept(queryClient: QueryClient) {
    queries = queryClient;
    const stopForgetting = onSpaceForgotten(forget);
    const stopHearing = onKeptSaid((workspaceId, { waiting, head }) => {
        const drive = driveOf(workspaceId);
        Object.assign(drive, { waiting, head });
        if (!waiting || drive.running || Date.now() < drive.restUntil || isLeaving()) return;
        if (checkedOf(workspaceId).head === head) return;
        const session = sessionNow();
        const waits = settledPage(clientFor(workspaceId), session)
            .then((settled) => {
                if (drive.running !== waits) return;
                if (settled && drive.waiting) return start(workspaceId, drive);
                drive.running = null;
            })
            .catch(() => {});
        drive.running = waits;
    });
    return () => {
        stopForgetting();
        stopHearing();
    };
}

/*
 * Before a family folder's keys are replaced: what its feed last said waits is looked at first, so the
 * new keys go to items whose own are right. Not for long: the key change opens with kept keys too.
 */
export async function keptFirst(workspaceId: string) {
    const drive = drives.get(workspaceId);
    if (!drive?.waiting || checkedOf(workspaceId).head === drive.head) return;
    const looked = drive.running ?? start(workspaceId, drive);
    await Promise.race([looked.catch(() => {}), pause(BEFORE_REPLACE_MS)]);
}
