import type { DriveClient, KeptPass } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving } from '@/lib/auth/auth-view';
import { clientFor, driveKeys, onKeptSaid } from '@/lib/drive/drive';
import { noteRestored } from '@/lib/drive/restored';
import { changeKeysInTurn } from '@/lib/drive/rotation';

/*
 * When this browser looks at what others' moves and renames replaced (DriveClient `settleKept`): the
 * owner's in their own drive, a manager's in a family folder, as the feed says something waits. In the
 * background once the drive is up, one tab at a time, and a bounded pass at a time. Nobody is told of
 * a look that finds nothing wrong.
 *
 * The server keeps everything until it is settled, so a pass that is cut short is simply taken up later,
 * here or on another device.
 */

/* Between two looks at one drive: an editor at work moves things all the time, and each look is a request or two. */
const REST_MS = 30_000;
/* After one that failed. */
const FAILED_MS = 2 * 60_000;
/* How long Replace keys waits for a look that is due, before it goes on without. */
const BEFORE_REPLACE_MS = 15_000;

type Drive = {
    waiting: boolean;
    head: number;
    running: Promise<void> | null;
    restUntil: number;
};
const drives = new Map<string, Drive>();
deviceSession.onSignedOut(() => drives.clear());
const driveOf = (workspaceId: string) => {
    let drive = drives.get(workspaceId);
    if (!drive)
        drives.set(workspaceId, (drive = { waiting: false, head: 0, running: null, restUntil: 0 }));
    return drive;
};

/*
 * `hushos.kept-checked:<userId>:<workspaceId>`: the drive's change number at the last look that could
 * do nothing about what was left (an item in the Trash, one that can't be opened). Not looked at again
 * until something in the drive changes.
 */
const CHECKED = 'hushos.kept-checked:';
function nothingToDoAt(workspaceId: string, head: number) {
    const userId = authClient.store.getState().unlockedUserId;
    try {
        return (
            !!userId && localStorage.getItem(`${CHECKED}${userId}:${workspaceId}`) === String(head)
        );
    } catch {
        return false;
    }
}
function rememberNothingToDo(workspaceId: string, head: number) {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId || !deviceSession.open()) return;
    try {
        localStorage.setItem(`${CHECKED}${userId}:${workspaceId}`, String(head));
    } catch {
        // Storage refused: looked at once more after the next reload.
    }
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
    let changed = false;
    let pass: KeptPass | null = null;
    try {
        do {
            pass = await client.settleKept(workspaceId, {
                ...(pass?.next ? { from: pass.next } : {}),
                stands,
                onRestored: noteRestored,
                changeKeys: (node) => changeKeysInTurn(() => client.changeKeptKeys(node)),
            });
            changed ||= pass.restored + pass.rekeyed > 0;
        } while (pass.more && (await settledPage(client, stands)));
        drive.restUntil = Date.now() + REST_MS;
        // Nothing moved and something is left: the same until the drive changes.
        if (pass.left && !pass.confirmed && !changed && stands())
            rememberNothingToDo(workspaceId, head);
    } catch {
        // Out of reach, locked, or held up by another change: the next word of the feed tries again.
        drive.restUntil = Date.now() + FAILED_MS;
    } finally {
        if (changed) void queries?.invalidateQueries({ queryKey: driveKeys.all });
    }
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
    return onKeptSaid((workspaceId, { waiting, head }) => {
        const drive = driveOf(workspaceId);
        Object.assign(drive, { waiting, head });
        if (!waiting || drive.running || Date.now() < drive.restUntil || isLeaving()) return;
        if (nothingToDoAt(workspaceId, head)) return;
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
}

/*
 * Before a family folder's keys are replaced: what its feed last said waits is looked at first, so the
 * new keys go to items whose own are right. Not for long: the key change opens with kept keys too.
 */
export async function keptFirst(workspaceId: string) {
    const drive = drives.get(workspaceId);
    if (!drive?.waiting || nothingToDoAt(workspaceId, drive.head)) return;
    const looked = drive.running ?? start(workspaceId, drive);
    await Promise.race([looked.catch(() => {}), pause(BEFORE_REPLACE_MS)]);
}
