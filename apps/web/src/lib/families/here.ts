import { QueryObserver, type QueryClient } from '@tanstack/react-query';
import { NOTICE_TAPPED, TAKEOVER_NEWS } from '@/lib/account/web-push';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving, unlockedNow } from '@/lib/auth/auth-view';
import { onFamilySynced, wordNow } from '@/lib/families/families-keys';
import { canManage, familiesQueryOptions, familyKeys } from '@/lib/families/families-shell';
import { groupsApi, type GroupSummary } from '@/lib/groups/api';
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
 * It asks for nothing of its own: the lists of families that the app reads anyway are looked at as they
 * arrive. Only once one of them says that a take-over runs is anything more asked or sent, so a family
 * without one costs no request. No timer starts anything here either.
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
/* A list read this shortly before an opening counts for it: it isn't read again then (familiesQueryOptions). */
const JUST_READ_MS = 15_000;

/* Families this account manages in which somebody else is taking over. A stop by the stand-in takes their own back. */
export const takenOver = (families: readonly GroupSummary[] | undefined, userId: string) =>
    (families ?? []).filter(
        ({ state, roles, takeover }) =>
            state === 'active' && canManage(roles) && takeover && takeover.userId !== userId,
    );

/* After a stop, or news of one: the list and the family are read again, and say themselves what is so. */
export const readTakeoverAgain = (queryClient: QueryClient, userId: string, groupId: string) =>
    Promise.all(
        [familyKeys.list(userId), familyKeys.family(userId, groupId)].map((queryKey) =>
            queryClient.invalidateQueries({ queryKey, exact: true }),
        ),
    );

/*
 * Whether this account can still sign for the family. `none`: it holds none of the keys its entry names (it
 * started over), so it says nothing, or the stand-in couldn't help in that very case. `unknown`: this device
 * hasn't checked the family yet, or got no answer. A family it refuses is no doubt about the keys.
 */
async function ownKeys(userId: string, groupId: string): Promise<'held' | 'none' | 'unknown'> {
    const word = wordNow(groupId);
    if (word?.status === 'failed' || word?.status === 'fork') return 'held';
    if (word?.status !== 'accepted') return 'unknown';
    const { view } = word;
    if (!view.ownEntryWrongAt.includes(view.rosterVersion)) return 'held';
    const entry = view.members.find((member) => member.userId === userId);
    if (!entry) return 'unknown';
    try {
        const { holdsEntry } = await import('@/lib/families/own-entry');
        return (await holdsEntry(entry)) ? 'held' : 'none';
    } catch {
        return 'unknown';
    }
}

type Opening = {
    at: number;
    /* Lists that arrived before this say nothing for it. */
    from: number;
    /* The families it still has to say it in, by the first list it met. */
    about: Set<string> | null;
};

/* Runs while the app is on screen (drive-shell.tsx); the returned function ends it. */
export function watchHere(queryClient: QueryClient, userId: string) {
    const options = familiesQueryOptions(userId);
    let opening: Opening | null = null;
    let looking = false;
    let again = false;

    const visible = () => document.visibilityState === 'visible';
    const present = () => visible() && unlockedNow() === userId && !isLeaving();
    const holds = (at: Opening | null): at is Opening => {
        const age = at ? Date.now() - at.at : -1;
        return at !== null && at === opening && age >= 0 && age <= OPENING_HOLDS_MS;
    };
    const list = () => {
        const state = queryClient.getQueryState<GroupSummary[]>(options.queryKey);
        return state?.data
            ? { running: takenOver(state.data, userId), at: state.dataUpdatedAt }
            : null;
    };

    async function once() {
        const mine = opening;
        const read = list();
        if (!holds(mine) || !present() || !read || read.at < mine.from) return;
        const running = new Set(read.running.map((family) => family.id));
        mine.about ??= running;
        for (const groupId of mine.about) {
            if (running.has(groupId)) {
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
                    void readTakeoverAgain(queryClient, userId, groupId);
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

    function opened() {
        if (!visible()) return;
        const now = Date.now();
        // One is said to run already: read anew first, which is on its way where the tab came back.
        const known = (list()?.running.length ?? 0) > 0;
        opening = { at: now, from: known ? now : now - JUST_READ_MS, about: null };
        if (known && present())
            void queryClient.fetchQuery({ ...options, staleTime: 0 }).catch(() => {});
        void look();
    }
    // Every click back into the window: by the list held here alone, unless that says one runs.
    const focused = () => {
        if (present() && (list()?.running.length ?? 0) > 0) opened();
    };

    // A notice reached this tab: what it shows, and what the next click into it goes by, is read again.
    // That is no opening, so nothing is said for it.
    const told = (event: Event) =>
        void readTakeoverAgain(queryClient, userId, (event as CustomEvent<string>).detail);

    document.addEventListener('visibilitychange', opened);
    window.addEventListener('focus', focused);
    window.addEventListener(NOTICE_TAPPED, opened);
    window.addEventListener(TAKEOVER_NEWS, told);
    // Each new list, once: not the start of a read, or a stop that failed would go again by the old one.
    let listAt = queryClient.getQueryState(options.queryKey)?.dataUpdatedAt ?? 0;
    const listed = ({ dataUpdatedAt }: { dataUpdatedAt: number }) => {
        if (dataUpdatedAt === listAt) return;
        listAt = dataUpdatedAt;
        void look();
    };

    const stops = [
        authClient.store.subscribe((state, before) => {
            if (state.unlockedUserId === before.unlockedUserId) return;
            if (state.unlockedUserId !== userId) opening = null;
            else if (!state.restoring) opened();
            else void look();
        }),
        new QueryObserver(queryClient, { ...options, enabled: false }).subscribe(listed),
        onFamilySynced(() => void look()),
    ];
    if (!openedByItself()) opened();
    return () => {
        opening = null;
        document.removeEventListener('visibilitychange', opened);
        window.removeEventListener('focus', focused);
        window.removeEventListener(NOTICE_TAPPED, opened);
        window.removeEventListener(TAKEOVER_NEWS, told);
        for (const stop of stops) stop();
    };
}
