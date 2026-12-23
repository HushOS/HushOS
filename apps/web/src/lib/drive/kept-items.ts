import type { NodeView } from '@hushos/drive/api';
import type { DriveClient, DriveNode, KeptPass, ReplacedPass } from '@hushos/drive/client';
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
 * owner's in their own drive, a manager's in a family folder, as the feed says something waits. In a
 * family folder, then at what key changes there replaced (`settleReplaced`), for a manager too. In the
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
    /* Something of it was replaced by a key change in a family folder. */
    replaced: boolean;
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
            (drive = {
                waiting: false,
                replaced: false,
                head: 0,
                running: null,
                restUntil: 0,
                idle: 0,
            }),
        );
    return drive;
};

/*
 * `hushos.kept-checked:<userId>:<workspaceId>`: what looks could do nothing about (an item in the
 * Trash, one that can't be opened), each with the newest change number among it and the folders above
 * it, and the drive's own at the last look that only found those. None is looked at again until it
 * changes, nor the drive until anything in it does. `v` goes up when a look learns to do more. `compared`:
 * the same of what key changes replaced, and what this browser could open then (ReplacedPass `reach`):
 * with more keys here, or another member list, each is looked at once more.
 */
const CHECKED = 'hushos.kept-checked:';
const LOOK_VERSION = 2;
const MOST_LEFT = 2_000;
type Compared = { reach: string; left: Record<string, number> };
type Checked = { v: number; head: number; left: Record<string, number>; compared?: Compared };
const NOTHING: Checked = { v: LOOK_VERSION, head: 0, left: {} };
type Left = ReadonlyMap<string, number>;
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
const written = (left: Left) => Object.fromEntries([...left].slice(-MOST_LEFT));
function remember(
    workspaceId: string,
    head: number,
    left: Left,
    compared: { reach: string; left: Left } | null = null,
) {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId || !deviceSession.open()) return;
    try {
        const at = `${CHECKED}${userId}:${workspaceId}`;
        const checked: Checked = {
            v: LOOK_VERSION,
            head,
            left: written(left),
            ...(compared ? { compared: { ...compared, left: written(compared.left) } } : {}),
        };
        if (head || left.size || compared?.left.size)
            localStorage.setItem(at, JSON.stringify(checked));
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
    const { head, replaced } = drive;
    const checked = checkedOf(workspaceId);
    let [moved, shown, retry, waits] = [false, false, false, false];
    /*
     * One of the two looks, pass after pass, and what it left. Through to the end, only what was found on
     * the way is still there to remember.
     */
    async function through(
        known: Map<string, number>,
        next: (from: string | undefined) => Promise<KeptPass | ReplacedPass>,
    ) {
        const found = new Map<string, number>();
        let pass: KeptPass | ReplacedPass | null = null;
        do {
            pass = await next(pass?.next);
            for (const [id, stamp] of pass.leftAt) {
                known.set(id, stamp);
                found.set(id, stamp);
            }
            retry ||= pass.retry;
            shown ||= pass.restored + ('rekeyed' in pass ? pass.rekeyed : 0) > 0;
            moved ||= shown || pass.confirmed > 0;
        } while (pass.more && (await settledPage(client, stands)));
        waits ||= pass.left > 0;
        return pass.more ? known : found;
    }
    const options = {
        stands,
        onRestored: noteRestored,
    };
    const keysBy = (kept: boolean) => (node: NodeView) => changeKeys(client, node, stands, kept);
    try {
        const known = new Map(Object.entries(checked.left));
        const left = await through(known, (from) =>
            client.settleKept(workspaceId, {
                ...options,
                changeKeys: keysBy(true),
                known,
                ...(from ? { from } : {}),
            }),
        );
        // After what moves left, which gives an item its own key back first.
        let compared = checked.compared && {
            reach: checked.compared.reach,
            left: new Map(Object.entries(checked.compared.left)) as Left,
        };
        if (stands() && replaced && groupOfSpace(workspaceId) !== null) {
            const before = new Map(compared?.left);
            let reach = compared?.reach ?? '';
            const items = await through(before, async (from) => {
                const pass = await client.settleReplaced(workspaceId, {
                    ...options,
                    // What a key change replaced is no kept item: that none is kept says nothing of it.
                    changeKeys: keysBy(false),
                    known: { items: before, reach },
                    rest: () => settledPage(client, stands),
                    ...(from ? { from } : {}),
                });
                // Remembered of what could be opened before: nothing by now.
                if (pass.reach !== reach) before.clear();
                reach = pass.reach;
                return pass;
            });
            compared = { reach, left: items };
        } else if (!replaced) compared = undefined;
        if (!stands()) return;
        // Nothing moved and something is left: the same until the drive changes, unless it failed for
        // a reason that passes.
        remember(workspaceId, waits && !moved && !retry ? head : 0, left, compared ?? null);
        drive.idle = moved ? 0 : drive.idle + 1;
        drive.restUntil = Date.now() + Math.min(REST_MS * 2 ** drive.idle, LONGEST_REST_MS);
    } catch {
        // Out of reach, locked, or held up by another change: the next word of the feed tries again.
        drive.restUntil = Date.now() + FAILED_MS;
    } finally {
        if (shown) void queries?.invalidateQueries({ queryKey: driveKeys.all });
    }
}
/*
 * New keys for one item, behind whatever this browser is walking in that drive already. One `kept` may
 * have been given them by that walk: it is asked for again first.
 */
async function changeKeys(
    client: DriveClient,
    node: NodeView,
    stands: () => boolean,
    kept: boolean,
) {
    const outcome = await inTurn(node.workspaceId, stands, () => client.changeKeptKeys(node, kept));
    if (outcome === 'rekeyed') countFinishedRotation();
    return outcome;
}
function inTurn<T>(workspaceId: string, stands: () => boolean, work: () => Promise<T>) {
    const walk = () =>
        folderWalkLock(workspaceId, async () => {
            // The wait may have been long: locked by then, nothing of it goes to the server.
            if (!stands()) throw new Error('Unlock your account first.');
            return work();
        });
    return groupOfSpace(workspaceId) === null ? changeKeysInTurn(walk) : walk();
}
/* Try again, by hand, on an item no key change could open: a look, and new keys if it opens now. */
export function tryAgain(node: DriveNode) {
    const { workspaceId } = node;
    return inTurn(workspaceId, sessionNow(), () => clientFor(workspaceId).tryAgain(node));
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
    const stopHearing = onKeptSaid((workspaceId, { waiting, replaced, head }) => {
        const drive = driveOf(workspaceId);
        Object.assign(drive, { waiting, replaced, head });
        if (!waiting || drive.running || Date.now() < drive.restUntil || isLeaving()) return;
        const { head: seen, compared } = checkedOf(workspaceId);
        // Nothing changed there since; what this browser can open may have.
        if (seen === head && !(replaced && compared)) return;
        const session = sessionNow();
        const client = clientFor(workspaceId);
        const waits = settledPage(client, session)
            .then(async (settled) => {
                const same =
                    settled &&
                    seen === head &&
                    (await client.replacedReach(workspaceId)) === compared!.reach;
                if (drive.running !== waits) return;
                if (settled && !same && drive.waiting) return start(workspaceId, drive);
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
