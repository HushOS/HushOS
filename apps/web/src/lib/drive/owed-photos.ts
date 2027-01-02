import { DriveApiError, heldCode } from '@hushos/drive/api';
import type { OwedPhoto, OwedPhotos } from '@hushos/drive/transfers';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving } from '@/lib/auth/auth-view';
import { clientFor, refuseChange } from '@/lib/drive/drive';

/*
 * The `photo` values new versions are owed (OwedPhoto): one that went up while it couldn't be told whose
 * signatures count, or whose record the server left as it was. Sealed into the file's record after a
 * later look at the feed, by one tab.
 *
 * `hushos.photo-owed:<userId>`: random ids, a time, and each value, sealed under its version's key. In
 * the clear while locked, as the tree mirror holds the same ids, and deleted at sign-out
 * (lib/account/device-data.ts).
 */
const KEY = 'hushos.photo-owed:';
const MOST = 100;
const REST_MS = 60_000;
/* A note is made before its version lands: another version found this soon may only be the one before. */
const LANDS_WITHIN_MS = 10 * 60_000;
/* What can't be paid for this long, whatever the reason, isn't looked up any more. */
const GIVEN_UP_MS = 30 * 24 * 60 * 60_000;

/* `family`: of a family folder, which this account's own drive answers for until the family is open here. */
type Note = OwedPhoto & { at: number; family: boolean };
function account() {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId || !deviceSession.open()) throw new Error('Unlock your account first.');
    return userId;
}
/* Read afresh each time: another tab writes here too. Oldest first. */
function notes(): Note[] {
    const stored = localStorage.getItem(KEY + account());
    try {
        return JSON.parse(stored ?? '[]') as Note[];
    } catch {
        return [];
    }
}
function write(next: Note[]) {
    if (next.length) localStorage.setItem(KEY + account(), JSON.stringify(next));
    else localStorage.removeItem(KEY + account());
}

/* Whether there may be any here: asked of the storage once a page, then after each new one. */
let some = true;
let restUntil = 0;
deviceSession.onSignedOut(() => {
    some = true;
    restUntil = 0;
});

export const owedPhotos: OwedPhotos = {
    add(owed) {
        const others = notes().filter(({ nodeId }) => nodeId !== owed.nodeId);
        const family = refuseChange(owed.workspaceId) !== undefined;
        write([...others.slice(1 - MOST), { ...owed, at: Date.now(), family }]);
        some = true;
    },
    drop(owed) {
        try {
            // Only this version's: another save's may stand there by now.
            const left = notes().filter(({ versionId }) => versionId !== owed.versionId);
            if (left.length < notes().length) write(left);
        } catch {
            // Locked or refused: found settled by a later look.
        }
    },
    has(nodeId) {
        try {
            return notes().some((note) => note.nodeId === nodeId);
        } catch {
            return false;
        }
    },
};

/* Seals what is owed, where it can be by now. Called after each look at the feed; nearly always for nothing. */
export async function payOwedPhotos() {
    if (!some || Date.now() < restUntil) return;
    restUntil = Date.now() + REST_MS;
    const session = sessionNow();
    const stands = () => session() && !isLeaving();
    const pay = async () => {
        const owed = notes();
        some = owed.length > 0;
        for (const note of owed) {
            if (!stands()) return;
            // Asked of its own client only: this account's drive would say that the file is gone.
            if (note.family && refuseChange(note.workspaceId) !== null) continue;
            const became = await Promise.resolve()
                .then(() => clientFor(note.workspaceId).payPhoto(note))
                .catch((error: unknown) => (refused(error) ? ('refused' as const) : 'waits'));
            if (!stands()) return;
            // The server may still publish it, with nobody here.
            const mayLand = note.landsBy ? Math.max(0, Date.parse(note.landsBy) - note.at) : 0;
            const other = mayLand + LANDS_WITHIN_MS;
            const limit = { paid: 0, refused: 0, other, waits: GIVEN_UP_MS }[became];
            if (Date.now() - note.at >= limit) owedPhotos.drop(note);
        }
    };
    try {
        if (!navigator.locks) await pay();
        else
            await navigator.locks.request('photo-owed', { ifAvailable: true }, async (lock) => {
                if (lock) await pay();
            });
    } catch {
        // Locked, or storage refused: at a later look.
    }
}

/* May no longer write there: given up. A manager's pause is not that. */
const refused = (error: unknown) =>
    error instanceof DriveApiError && error.status === 403 && !heldCode(error.code, error.message);
