import type { QueryClient } from '@tanstack/react-query';
import { NOTICE_TAPPED, TAKEOVER_NEWS } from '@/lib/account/web-push';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving, unlockedNow } from '@/lib/auth/auth-view';
import { onFamilySynced } from '@/lib/families/families-keys';
import { canManage, familiesQueryOptions, familyKeys } from '@/lib/families/families-shell';
import { ownKeys } from '@/lib/families/own-keys';
import { groupsApi, type GroupSummary } from '@/lib/groups/api';
import {
    lastList,
    listComing,
    listSession,
    newestList,
    onListed,
    outdateLists,
} from '@/lib/groups/families-list';
import { openedByItself } from '@/lib/platform/own-reload';

/*
 * "I'm here" (docs/groups-design.md 3.7): somebody who manages a family opened HushOS or came back to it
 * while the family's stand-in is taking over, and that ends it. The server can't tell a person from a tab
 * left open, so this must: only what a person does is an opening, and without one nothing is said.
 *
 * An opening is, with HushOS unlocked and the tab in front:
 * - the app came on screen, but not through a reload it made itself (own-reload.ts);
 * - the tab was brought back to the front, or its window got the focus again;
 * - the password was typed here (the saved unlock opens by itself, at any time);
 * - a notice was tapped.
 *
 * It goes by the newest list of families, whoever read it (lib/groups/families-list.ts). The app reads one
 * anyway as it opens, unlocks or comes back. A focus alone does none of that, so then this asks: once in five
 * minutes, and only for whoever managed a family by the last list. For everybody else, and on every other
 * click into the window, it costs no request. No timer starts anything here either.
 *
 * Nothing says a stop is done before the server did, and one that failed is tried again when the next list
 * or check arrives, then at the next opening. Two tabs may each say it: the server ends it once.
 */

/*
 * How long an opening holds while the tab stays in front: somebody who opened HushOS on a train and got a
 * connection minutes later was here. An opening from before the stand-in asked says nothing about that, and
 * a list doesn't say when they asked. The first list after the opening settles it: a take-over it doesn't
 * name isn't stopped by this opening. If that list was late, one asked for in between is stopped by somebody
 * who was here at most ten minutes before, out of thirty days.
 */
export const OPENING_HOLDS_MS = 10 * 60_000;
/* A list asked for this shortly before an opening settles it: it isn't read again then (familiesQueryOptions). */
const JUST_READ_MS = 15_000;
/*
 * One up to this old is acted on if it names a take-over: the server knows whether that still runs, and ending
 * one that doesn't is nothing. One that names none says nothing of what began since, and settles nothing.
 */
const FRESH_MS = 5 * 60_000;
/* The focus that comes with a tab brought back is the same opening, and the app reads the list for that. */
const SAME_RETURN_MS = 1_000;

/* Families this account manages in which somebody else is taking over. A stop by the stand-in takes their own back. */
export const takenOver = (families: readonly GroupSummary[] | undefined, userId: string) =>
    (families ?? []).filter(
        ({ state, roles, takeover }) =>
            state === 'active' && canManage(roles) && takeover && takeover.userId !== userId,
    );

const readList = (queryClient: QueryClient, userId: string) =>
    queryClient
        .fetchQuery({ ...familiesQueryOptions(userId), staleTime: 0 })
        .catch(() => undefined);
const listOf = (userId: string) => ({ queryKey: familyKeys.list(userId), exact: true });
/*
 * After a stop, whoever sent it, or news of a take-over: no list asked for before says anything any more
 * (families-list.ts), and the list and the family are read again and say themselves what is so.
 */
export function readTakeoverAgain(queryClient: QueryClient, userId: string, groupId: string) {
    // The stop was sent for an account that is no longer the one here.
    if (unlockedNow() !== userId) return;
    outdateLists();
    // On screen or not: the next opening goes by it. Somebody may wait for a read already on its way (moving a
    // file, say): that ends first, whatever it brings, and then the list is asked anew, unless HushOS was locked
    // or changed accounts meanwhile. Whoever unlocks reads it anyway, and the session it would use is another's.
    const session = listSession();
    const before =
        queryClient.isFetching(listOf(userId)) > 0 ? readList(queryClient, userId) : undefined;
    void Promise.resolve(before).then(() =>
        session === listSession() ? readList(queryClient, userId) : undefined,
    );
    const queryKey = familyKeys.family(userId, groupId);
    void queryClient.invalidateQueries({ queryKey, exact: true });
}

type Opening = {
    at: number;
    /* The families it still has to say it in, by the first list it met. */
    about: Set<string> | null;
};

/* Runs while the app is on screen (drive-shell.tsx); the returned function ends it. */
export function watchHere(queryClient: QueryClient, userId: string) {
    let opening: Opening | null = null;
    let looking = false;
    let again = false;
    /* When this last asked for the list by itself, with an answer or without. */
    let askedAt = 0;
    let shownAt = 0;

    const visible = () => document.visibilityState === 'visible';
    const present = () => visible() && unlockedNow() === userId && !isLeaving();
    const holds = (at: Opening | null): at is Opening => {
        const age = at ? Date.now() - at.at : -1;
        return at !== null && at === opening && age >= 0 && age <= OPENING_HOLDS_MS;
    };
    /* What the newest list says for an opening at `at`: the families with a take-over running, or nothing yet. */
    const running = (at: number) => {
        const list = newestList(userId);
        if (!list) return null;
        const families = takenOver(list.groups, userId).map((family) => family.id);
        const age = at - list.askedAt;
        return age <= (families.length > 0 ? FRESH_MS : JUST_READ_MS) ? new Set(families) : null;
    };

    async function once() {
        const mine = opening;
        const named = holds(mine) && present() ? running(mine.at) : null;
        if (!mine || !named) return;
        mine.about ??= named;
        for (const groupId of mine.about) {
            if (named.has(groupId)) {
                const keys = await ownKeys(userId, groupId);
                // Gone from the front, locked or opened anew while that was looked at.
                if (!holds(mine) || !present()) return;
                if (keys === 'unknown') continue;
                if (keys === 'held') {
                    try {
                        await groupsApi.stopTakeover(groupId);
                    } catch {
                        continue;
                    }
                    readTakeoverAgain(queryClient, userId, groupId);
                }
            }
            mine.about.delete(groupId);
        }
        if (mine.about.size === 0 && opening === mine) opening = null;
    }
    async function look() {
        again = true;
        if (looking) return;
        looking = true;
        while (again) {
            again = false;
            await once();
        }
        looking = false;
    }

    /* Asked for by this alone, once in five minutes at most, and only for whoever managed a family by the last list. */
    function ask() {
        const manages = lastList(userId)?.groups.some(
            ({ state, roles }) => state === 'active' && canManage(roles),
        );
        const now = Date.now();
        if (!present() || !manages || now - askedAt <= FRESH_MS) return;
        askedAt = now;
        void readList(queryClient, userId);
    }
    function opened() {
        if (!visible()) return;
        opening = { at: Date.now(), about: null };
        void look();
        // The last list is outdated, and what was to follow it never came: nobody else may ask for it soon.
        const coming = listComing() || queryClient.isFetching(listOf(userId)) > 0;
        if (!newestList(userId) && !coming) ask();
    }
    function shown() {
        shownAt = Date.now();
        opened();
    }
    function focused() {
        const now = Date.now();
        if (now - shownAt < SAME_RETURN_MS) return;
        opened();
        const list = newestList(userId);
        if (list && now - list.askedAt > FRESH_MS) ask();
    }

    // A notice reached this tab: what it shows, and what the next click into it goes by, is read again.
    // That is no opening, so nothing is said for it.
    const told = (event: Event) =>
        readTakeoverAgain(queryClient, userId, (event as CustomEvent<string>).detail);

    document.addEventListener('visibilitychange', shown);
    window.addEventListener('focus', focused);
    window.addEventListener(NOTICE_TAPPED, focused);
    window.addEventListener(TAKEOVER_NEWS, told);
    const stops = [
        authClient.store.subscribe((state, before) => {
            if (state.unlockedUserId === before.unlockedUserId) return;
            if (state.unlockedUserId !== userId) opening = null;
            else if (!state.restoring) opened();
            else void look();
        }),
        onListed(() => void look()),
        onFamilySynced(() => void look()),
    ];
    if (!openedByItself()) opened();
    return () => {
        opening = null;
        document.removeEventListener('visibilitychange', shown);
        window.removeEventListener('focus', focused);
        window.removeEventListener(NOTICE_TAPPED, focused);
        window.removeEventListener(TAKEOVER_NEWS, told);
        for (const stop of stops) stop();
    };
}
