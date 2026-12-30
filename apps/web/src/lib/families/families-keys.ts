import { useSyncExternalStore } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { familyChecked } from '@/lib/families/family-index-state';
import { forgetList } from '@/lib/groups/families-list';
import { closesFamily, type FailedSync } from '@/lib/groups/refused';
import type { SyncResult } from '@/lib/groups/sync';

/*
 * What the always-on Drive shell needs of families beyond lib/families/families-shell
 * without loading the families layer: the key of the app-wide families pass
 * it shares with the families pages (familiesSyncKey in lib/families/families.ts, a
 * test holds them equal), and what stands for each family.
 */

export const familiesSyncAllKey = (userId: string) =>
    ['families', userId, 'sync-all', session] as const;
/*
 * How many times this tab was locked or unlocked. Part of every check's query key: one asked before
 * tells nothing after (`forgetWords`), so what its query holds or still waits for is no answer now.
 */
let session = 0;
export const sessionNow = () => session;

/*
 * One word per family: the latest answer to a check of it, kept here and nowhere else. A page, the
 * search, the folders' clients and the work in the background each ask it at the moment they need it; an
 * answer somebody carries is only good while `stands` says so.
 *
 * The check itself is the only writer, through `familySynced`, before it lets go of the family's lock
 * (lib/groups/sync.ts `tell`): answers come in the order they were asked for, and the last is the word. A
 * check without an answer writes none (`unanswered`), so what was accepted last stands through any number
 * of them, and what closed the family since is never brought back by one. From a family's first word on
 * the check speaks for it, never this device's copy (device-family.ts).
 */
export type Accepted = Extract<SyncResult, { status: 'accepted' }>;
type Word = { result: SyncResult | FailedSync; told: number };
const words = new Map<string, Word>();
/* A count of every word told, so one can say whether a family was accepted since a moment. */
let told = 0;
export const toldSoFar = () => told;

/* The family's latest word, whatever it was. */
export const wordNow = (groupId: string) => words.get(groupId)?.result;
/* What stands for the family: its latest word, if that accepted it. */
export const standing = (groupId: string): Accepted | null => {
    const result = words.get(groupId)?.result;
    return result?.status === 'accepted' ? result : null;
};
/* A folder of it, as it was accepted: none once the family is closed, or no longer lists it. */
export const standingFolder = (groupId: string, workspaceId: string) =>
    standing(groupId)?.areas.find((area) => area.workspaceId === workspaceId);
/* Whether `result` is still the word: asked by whoever goes on with one after waiting for anything. */
export const stands = (groupId: string, result: SyncResult) =>
    words.get(groupId)?.result === result;
/* An answer closed it. One not checked yet isn't closed, and nothing stands for it either. */
export const familyClosed = (groupId: string) => words.has(groupId) && !standing(groupId);
export const familyJudged = (groupId: string) => words.has(groupId);
/* Accepted since `told` had counted this far (`toldSoFar`). */
export const acceptedSince = (groupId: string, before: number) =>
    (words.get(groupId)?.told ?? 0) > before ? standing(groupId) : null;

export const familiesStanding = () => [...words.keys()].filter((groupId) => standing(groupId));
/* Whether a key change walks a folder of any family that stands. */
export const keyChangeRunning = () =>
    familiesStanding().some((id) =>
        standing(id)!.areas.some((area) => area.view.rotation !== null),
    );

const watchers = new Set<() => void>();
const watch = (watcher: () => void) => {
    watchers.add(watcher);
    return () => void watchers.delete(watcher);
};
export const useWord = (groupId: string) =>
    useSyncExternalStore(
        watch,
        () => words.get(groupId),
        () => undefined,
    );

/* `groupId` is null for a pass that failed before it asked about any family: no family was checked. */
type Listener = (
    ...checked:
        | [groupId: string, result: SyncResult | FailedSync]
        | [groupId: null, result: FailedSync]
) => void;
const listeners = new Set<Listener>();
export function onFamilySynced(listener: Listener) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
/*
 * Writes the word, then tells everyone here, in one step. The check it came from still holds the family's
 * lock: a listener may start another check, which waits its turn behind this one, and nothing here waits
 * for a listener, so the two can't hold each other up. One that throws takes nothing from the others, nor
 * from the check.
 */
export function familySynced(...checked: Parameters<Listener>) {
    const [groupId, result] = checked;
    const answered = result.status !== 'failed' || closesFamily(result);
    if (groupId !== null && answered) words.set(groupId, { result, told: ++told });
    familyChecked(groupId, answered && result.status === 'failed' ? 'refused' : result.status);
    const hear = (heard: () => void) => {
        try {
            heard();
        } catch (error) {
            console.error('Not everything here heard of a family’s check.', error);
        }
    };
    for (const listener of listeners) hear(() => listener(...checked));
    for (const watcher of watchers) hear(watcher);
}
/* A lock, an unlock or a sign-out: what stood for that session says nothing in the next. */
export function forgetWords() {
    words.clear();
    for (const watcher of watchers) watcher();
}
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId === previous.unlockedUserId) return;
    session++;
    forgetWords();
    // An unlock ends nothing: a list read while it was locked is this account's too.
    if (previous.unlockedUserId) forgetList();
});
