import type { RestoredItem } from '@hushos/drive/client';
import { useSyncExternalStore } from 'react';
import { deviceSession } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';

/*
 * Items this browser gave a lost key or name back (kept-items.ts), which say so until someone has
 * seen it: by opening the item from a row that says it, or its Info. `hushos.restored:<userId>` holds
 * each one's id and drive, whose change it was and when; in the clear while locked, as the tree mirror holds the same ids, and deleted
 * at sign-out (lib/account/device-data.ts). It stays on the device that did it.
 */
export type Restored = { by: string | null; at: number; in: string };
type Marks = Readonly<Record<string, Restored>>;

const KEY = 'hushos.restored:';
const MOST = 2_000;
const UNSEEN_MS = 30 * 24 * 60 * 60_000;
const NONE: Marks = {};

let marks: { userId: string; marks: Marks } | null = null;
/* The folders each item restored in this tab was in, so what is inside a restored folder says nothing. */
const insideOf = new Map<string, string[]>();
const listeners = new Set<() => void>();
const here = () => authClient.store.getState().unlockedUserId;

function read(userId: string): Marks {
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(KEY + userId) ?? '{}');
        const since = Date.now() - UNSEEN_MS;
        return Object.fromEntries(
            Object.entries(stored as Record<string, Restored>).filter(
                ([, mark]) => mark.at > since,
            ),
        );
    } catch {
        return NONE;
    }
}
function current(): Marks {
    const userId = here();
    if (!userId) return NONE;
    if (marks?.userId !== userId) marks = { userId, marks: read(userId) };
    return marks.marks;
}
function write(next: Marks) {
    const userId = here();
    if (!userId || !deviceSession.open()) return;
    marks = { userId, marks: next };
    try {
        if (Object.keys(next).length) localStorage.setItem(KEY + userId, JSON.stringify(next));
        else localStorage.removeItem(KEY + userId);
    } catch {
        // Storage refused or full: the marks last for this page.
    }
    for (const listener of listeners) listener();
}
function without(ids: readonly string[]) {
    const now = current();
    if (!ids.some((id) => now[id])) return;
    write(Object.fromEntries(Object.entries(now).filter(([id]) => !ids.includes(id))));
}

/* An item has its key or name back. Only the outermost one says so. */
export function noteRestored(item: RestoredItem) {
    insideOf.set(item.id, item.inside);
    const now = current();
    if (item.inside.some((id) => now[id])) return;
    const kept = Object.entries(now)
        .filter(([id]) => !insideOf.get(id)?.includes(item.id))
        .sort(([, a], [, b]) => b.at - a.at)
        .slice(0, MOST - 1);
    write({
        ...Object.fromEntries(kept),
        [item.id]: { by: item.by, at: Date.now(), in: item.workspaceId },
    });
}
/*
 * Seen: the row that says so was opened, or its Info closed. Or the item was deleted forever. A folder
 * reached some other way (a search, its address) showed nothing, and still says so on its row.
 */
export const restoredSeen = (id: string) => without([id]);
/* A family folder this device no longer has. */
export function forgetRestoredIn(workspaceId: string) {
    const now = current();
    without(Object.keys(now).filter((id) => now[id]!.in === workspaceId));
}

deviceSession.onSignedOut(() => {
    marks = null;
    insideOf.clear();
});
function subscribe(listener: () => void) {
    listeners.add(listener);
    const stop = authClient.store.subscribe(listener);
    // Seen, or restored, in another tab.
    const elsewhere = (event: StorageEvent) => {
        if (!event.key?.startsWith(KEY)) return;
        marks = null;
        listener();
    };
    window.addEventListener('storage', elsewhere);
    return () => {
        listeners.delete(listener);
        stop();
        window.removeEventListener('storage', elsewhere);
    };
}
/* Whether an item was restored here and nobody has seen it yet, and whose change that was. */
export function useRestored(nodeId: string): Restored | null {
    return useSyncExternalStore(
        subscribe,
        () => current()[nodeId] ?? null,
        () => null,
    );
}
