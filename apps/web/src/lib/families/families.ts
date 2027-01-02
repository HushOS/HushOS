import type { GroupRole } from '@hushos/crypto';
import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { useAuthView } from '@/lib/auth/auth-view';
import {
    acceptedSince,
    type Accepted,
    familiesStanding,
    familiesSyncAllKey,
    familyClosed,
    familySynced,
    onFamilySynced,
    sessionNow,
    standing,
    stands,
    toldSoFar,
    useWord,
} from '@/lib/families/families-keys';
import {
    canManage,
    familiesQueryOptions,
    familyKeys,
    firstName,
} from '@/lib/families/families-shell';
import { groupsApi, type GroupDetail, type GroupSummary } from '@/lib/groups/api';
import { groupContext } from '@/lib/groups/client';
import type { GroupContext, GroupNotice } from '@/lib/groups/context';
import { dropHeldBack, resumeOutbox } from '@/lib/groups/outbox';
import { useDeviceFamily } from '@/lib/families/device-family-state';
import { documentsCleared, waitsForContinue } from '@/lib/families/family-work-state';
import { takeoverEnded } from '@/lib/families/taking-over';
import { familyIndexed, familyIndexing } from '@/lib/families/family-index-state';
import { closesFamily, failedSync } from '@/lib/groups/refused';
import { keepAreas } from '@/lib/groups/kept-state';
import {
    checkDropped,
    checkGroup,
    hearOtherTabs,
    listFamilies,
    syncAll,
    type SyncResult,
} from '@/lib/groups/sync';
import { familyWalkEndings, walkPollDelay } from '@/lib/groups/walks';

/*
 * The families pages' side of the groups data layer: the queries they read
 * (route 2's list, route 3's family, invitations and who waits to join), the
 * one data-layer context per account, and the sync every family page runs.
 *
 * Sync order (the step 4 handoff): what the outbox holds is sent again first
 * (resumeOutbox), so a call that landed is known to have before acceptance
 * meets its roster; then the families are accepted against this person's
 * marks. A sync runs again when the window regains focus and whenever route
 * 2's member list version moves, since the query key carries it.
 *
 * Everything here waits for the account to be unlocked on this device: the
 * crypto worker holds every chain, seed and area key.
 */

/* The shell's part (keys, capabilities, route 2's list), here for the families pages. */
export {
    activeFamily,
    canManage,
    capabilitiesQueryOptions,
    familiesQueryOptions,
    familyKeys,
    familyQueryOptions,
    firstName,
    pendingQueryOptions,
    rolesLine,
    useGroupsEnabled,
    waitingOn,
} from '@/lib/families/families-shell';

const contexts = new Map<string, GroupContext>();
/* One data-layer context per account: its store, settings access and locks. */
const settleLinks: GroupContext['settleLinks'] = async (...chosen) =>
    (await import('@/lib/families/family-links')).settleAnswers(...chosen);
export function familyContext(userId: string) {
    let ctx = contexts.get(userId);
    if (!ctx) {
        // Onto the context itself: what gives folders new keys is loaded later and read through it.
        const heard = familySynced;
        ctx = Object.assign(groupContext(userId), {
            documentsCleared,
            heard,
            waitsForContinue,
            takeoverEnded,
            settleLinks,
        });
        contexts.set(userId, ctx);
    }
    return ctx;
}

/*
 * A check here got no answer, whoever made it: another tab may have had one since, about any family that
 * stands. Read next in line at each one's lock.
 */
onFamilySynced((_groupId, result) => {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId || result.status !== 'failed' || closesFamily(result)) return;
    for (const id of familiesStanding())
        void hearOtherTabs(familyContext(userId), id).catch(() => {});
});

/* Route 12: open invitations, for those who manage the family. */
export const invitationsQueryOptions = (userId: string, groupId: string) =>
    queryOptions({
        queryKey: familyKeys.invitations(userId, groupId),
        queryFn: async () => (await groupsApi.invitations(groupId)).invitations,
        staleTime: 10_000,
        retry: 1,
    });

export type FamilySummary = GroupSummary;
export type FamilyDetail = GroupDetail;
export type FamilyMember = GroupDetail['members'][number];
export type PendingPerson = Awaited<ReturnType<typeof groupsApi.pending>>['pending'][number];
export type Invitation = Awaited<ReturnType<typeof groupsApi.invitations>>['invitations'][number];

function useUnlocked(userId: string) {
    return useAuthView((state) => state.unlockedUserId === userId);
}

/*
 * What each family came to is its word (families-keys.ts), never kept here. `toldBefore`: how many
 * words were told as the pass began.
 */
export type FamiliesSync = { notices: GroupNotice[]; toldBefore: number };

/*
 * An accepted family's folders opened for search and Recent (spaces.ts openForSearch, which asks for
 * each whether it still stands).
 */
function indexFolders(
    userId: string,
    groupId: string,
    family: string,
    areas: Extract<SyncResult, { status: 'accepted' }>['areas'],
) {
    const turn = familyIndexing(groupId);
    void import('@/lib/families/spaces').then(
        ({ openForSearch }) => openForSearch(userId, groupId, family, areas, turn),
        () => familyIndexed(groupId, turn, false),
    );
}

/* The folders' keys kept for drawing them at the next launch before it asks; without them it waits, as before. */
const keepForLaunch = (...kept: Parameters<typeof keepAreas>) =>
    void keepAreas(...kept).catch(() => {});

/*
 * The app-wide pass: what the outbox holds is sent again, then every family is
 * synced. The Drive runtime runs it once the account is unlocked and Drive is
 * open, on servers that serve families, loading this module only then
 * (components/drive/drive-shell.tsx, under the same query key). It empties the
 * outbox before any family page syncs, so Account → Family (/app/family)
 * reads the same query, never starting it, and shows its notices.
 */
export async function syncFamilies(
    userId: string,
    options: {
        onChanged?: () => void;
        /* A family the server's list leaves out was held here, and is wiped: this account is no longer in it. */
        onGone?: () => void;
    } = {},
): Promise<FamiliesSync> {
    const ctx = familyContext(userId);
    const toldBefore = toldSoFar();
    const pass = async () => {
        const { notices } = await resumeOutbox(ctx);
        const groups = await listFamilies(ctx);
        // Told as each is judged (lib/groups/sync.ts); this is once its lock is let go of, so what is
        // begun here first asks whether the answer still stands.
        const results = await syncAll(ctx, groups, (groupId, result) => {
            const summary = groups.find((group) => group.id === groupId);
            if (summary?.state !== 'active') return;
            if (result.status !== 'accepted' || !stands(groupId, result)) return;
            // Its folders in search and Home's Recent, opened in the background once one's own
            // files are in (lib/families/spaces.ts openForSearch).
            indexFolders(userId, groupId, summary.name, result.areas);
            keepForLaunch(ctx, groupId, summary.name, result.areas);
        });
        return { notices, groups, results };
    };
    const { notices, groups, results } = await pass().catch((error: unknown) => {
        familySynced(null, failedSync(error));
        throw error;
    });
    // What is due, and the walks, in the background, wherever Drive is open: a departure is
    // marked left and a walk finished without anyone opening the family's pages, and members
    // walk too, so a waiting upload does not hang on a manager's device.
    for (const { id, name, roles, state } of groups)
        if (state === 'active' && standing(id))
            void import('@/lib/families/family-work').then(({ startFamilyWork }) =>
                startFamilyWork(userId, id, {
                    manager: canManage(roles),
                    family: name,
                    onChanged: options.onChanged ?? (() => {}),
                }),
            );
    // Never for one still listed: reading the list again would change nothing, and start this over.
    if (
        [...results].some(
            ([id, { status }]) => status === 'wiped' && !groups.some((at) => at.id === id),
        )
    )
        options.onGone?.();
    const said = [...results.values()].flatMap((result) =>
        'notices' in result ? result.notices : [],
    );
    return { notices: [...notices, ...said], toldBefore };
}
/*
 * A family that dropped off the list while this tab was open (families-dropped.ts): whether it is
 * over is asked at once, by the check a page load makes of it (sync.ts askUnlisted). Only the
 * server's not-member ends it; no answer, or one that still serves it, takes nothing.
 */
export async function familyDropped(userId: string, groupId: string, onGone: () => void) {
    if (await checkDropped(familyContext(userId), groupId)) onGone();
}
/*
 * Folders this family's member list names that aren't its own (the worker's area ledger,
 * `foreignListings`), as one notice per owner: another family, or this account's own files.
 * Asked once the app-wide pass has run (`passedAt`, its time), so every family it accepted has
 * opened its folders in the worker and the owner is known whatever order the families were
 * synced in. The worker ignored the listings; this only says so.
 */
export const foreignListingsQueryOptions = (userId: string, groupId: string, passedAt: number) =>
    queryOptions({
        queryKey: [...familyKeys.family(userId, groupId), 'foreign', passedAt] as const,
        queryFn: async (): Promise<GroupNotice[]> => {
            const { listings } = await familyContext(userId).rpc('groupForeignListings', {
                groupId,
            });
            const byOwner = new Map<string | null, number>();
            for (const { openedBy } of listings)
                byOwner.set(openedBy, (byOwner.get(openedBy) ?? 0) + 1);
            return [...byOwner].map(([owner, count]) => ({
                kind: 'foreign-listing',
                groupId,
                owner,
                count,
            }));
        },
        staleTime: Infinity,
        retry: false,
    });

/* The pass's query key: the drive shell takes it from lib/families/families-keys, never from here. */
export const familiesSyncKey = familiesSyncAllKey;
export const familiesSyncQueryOptions = (userId: string) =>
    queryOptions({
        queryKey: familiesSyncKey(userId),
        queryFn: () => syncFamilies(userId),
        staleTime: 60_000,
        refetchOnWindowFocus: true,
        retry: false,
    });

/*
 * The app-wide pass's answer for a family, for a page opened while that pass is still running (a
 * reload, a link): both ask the server the same questions, the page's own only once the pass lets
 * go of the family's lock, so a folder waited for two whole checks. Only the page's first answer:
 * what is asked again later is asked because something changed, and a pass under way may have
 * looked before it did. And only while the family stands as accepted since that pass began, at the
 * member list the page knows of or a later one; anything else, and the page checks for itself. The
 * pass has started what is due and holds its own notices, so none of it is done twice.
 */
async function fromPass(queryClient: QueryClient, userId: string, summary: GroupSummary) {
    const synced = queryClient.getQueriesData({
        queryKey: familyKeys.familySyncs(userId, summary.id),
    });
    if (synced.some(([, data]) => data !== undefined)) return null;
    const pass = queryClient.getQueryCache().find<FamiliesSync>({
        queryKey: familiesSyncKey(userId),
    });
    if (pass?.state.fetchStatus !== 'fetching') return null;
    const passed = await pass.promise?.catch(() => null);
    const result = passed ? acceptedSince(summary.id, passed.toldBefore) : null;
    return result && covers(result, summary) ? result : null;
}
const covers = (result: Accepted, summary: GroupSummary) =>
    summary.state === 'active' && result.view.rosterVersion >= summary.rosterVersion;

/*
 * A family as it stands, for its page. `fromPass`: the page's own check hasn't answered yet, and this is
 * what another check here found before. To draw from alone: until the page's own check lands nothing is
 * offered on it, neither managing, sharing nor writing.
 */
type FamilyChecked = { result: SyncResult; notices: GroupNotice[]; fromPass?: true };
/* How soon a check that got no answer is made again while its page is in front, as often as the list is read. */
const AGAIN_MS = 30_000;

/*
 * One family synced (after the outbox), keyed by its state and member list
 * version. `pollWhileWalking` syncs again that often while a key change walks
 * one of its folders (a family space does, so its pages see the walk end;
 * nothing refused meanwhile is retried on its own). `index: false` leaves opening its
 * folders for search to the app-wide pass (a page of one folder alone, a tag's).
 *
 * The family itself is the word on it (families-keys.ts), whichever check here told it: the query holds
 * only what this page's own check has to say beside it, and that it has answered. A check without an
 * answer is the query's error and changes no word, so the page goes on as it was. Once one closes the
 * family, `data` is that (not a member, a fork), or it is gone and `error` says why.
 */
export function useFamilySync(
    userId: string,
    groupId: string,
    summary: GroupSummary | undefined,
    options: { pollWhileWalking?: number; index?: boolean } = {},
) {
    const unlocked = useUnlocked(userId);
    const queryClient = useQueryClient();
    // When this page first found a key change running in the family, as its sync saw it, and how
    // long to wait before checking again, worked out once where each sync lands (walkPollDelay).
    // Never where TanStack asks for the interval: it asks on every render and restarts its timer
    // whenever the answer changes, so an answer that moved with the clock let a render just past
    // a doubling point push the next check out by a whole period.
    const walkingSince = useRef<number | null>(null);
    const nextCheck = useRef<number | false>(false);
    // A walk of one of the family's folders ended (whoever started it): the page syncs again, so
    // it stops showing the key change.
    useEffect(
        () =>
            familyWalkEndings.subscribe(groupId, () => void afterFamilyChange(queryClient, userId)),
        [groupId, queryClient, userId],
    );
    const signature = summary ? `${sessionNow()}:${summary.state}:${summary.rosterVersion}` : null;
    const query = useQuery({
        queryKey: familyKeys.familySync(userId, groupId, signature ?? ''),
        queryFn: async (): Promise<GroupNotice[]> => {
            const ctx = familyContext(userId);
            const passed = summary ? await fromPass(queryClient, userId, summary) : null;
            const [dropped, resumed] = await beforeCheck(ctx, groupId, passed !== null);
            // One that closes the family is an answer, which the word holds; the rest is thrown on.
            const result =
                passed ??
                (await checkGroup(ctx, groupId, { state: summary?.state }).catch(
                    (error: unknown) => {
                        if (!closesFamily(failedSync(error))) throw error;
                        return null;
                    },
                ));
            const accepted = result?.status === 'accepted' ? result : null;
            const walking = accepted?.areas.some((area) => area.view.rotation !== null);
            const now = Date.now();
            walkingSince.current = walking ? (walkingSince.current ?? now) : null;
            nextCheck.current =
                walkingSince.current !== null && options.pollWhileWalking
                    ? walkPollDelay(walkingSince.current, now, options.pollWhileWalking)
                    : false;
            // The family's lock is let go of by now: what is begun here first asks whether the answer
            // still stands, and asks again as it goes. What is due, and the walks, in the background
            // (lib/families/family-work.ts, family pages only).
            if (!passed && accepted && summary?.state === 'active' && stands(groupId, accepted)) {
                void import('@/lib/families/family-work').then(({ startFamilyWork }) =>
                    startFamilyWork(userId, groupId, {
                        manager: canManage(summary.roles),
                        family: summary.name,
                        onChanged: () => void afterFamilyChange(queryClient, userId),
                    }),
                );
                // A folder made or let go of since the app-wide pass reaches search and Recent now.
                if (options.index !== false)
                    indexFolders(userId, groupId, summary.name, accepted.areas);
                keepForLaunch(ctx, groupId, summary.name, accepted.areas);
            }
            return [
                ...dropped,
                ...resumed.filter((notice) => !('groupId' in notice) || notice.groupId === groupId),
                ...(!passed && result && 'notices' in result ? result.notices : []),
            ];
        },
        enabled: unlocked && signature !== null,
        staleTime: 0,
        refetchOnWindowFocus: true,
        // From `pollWhileWalking`, twice as long for each doubling of the time the walk has run,
        // up to 10 min, as the last sync worked it out: the same answer at every render.
        // One without an answer is made again, until any check here has closed the family.
        refetchInterval: ({ state }) => {
            if (state.status !== 'error') return nextCheck.current;
            return familyClosed(groupId) ? false : AGAIN_MS;
        },
        retry: false,
    });

    // What this page's own check said last, why the latest had no answer, and whether the family is drawn
    // here: a member list that moved on is another query, which knows none of it until it is through.
    // Never another family's or account's.
    const of = unlocked ? `${userId}:${groupId}` : null;
    const [last, setLast] = useState<{
        of: string | null;
        notices?: GroupNotice[];
        error: Error | null;
        drawn: boolean;
    }>({ of, error: null, drawn: false });
    const held: typeof last = last.of === of ? last : { of, error: null, drawn: false };
    const notices = query.data ?? held.notices;
    const missed = query.error ?? (query.isPending ? held.error : null);
    const word = useWord(groupId);
    const answer = unlocked && summary ? word?.result : undefined;
    let data: FamilyChecked | undefined;
    if (answer && answer.status !== 'failed') {
        if (notices) data = { result: answer, notices };
        else if (answer.status === 'accepted' && (held.drawn || covers(answer, summary!)))
            data = { result: answer, notices: [], fromPass: true };
    }
    const accepted = data?.result.status === 'accepted';
    if (
        last.of !== of ||
        last.notices !== notices ||
        last.error !== missed ||
        last.drawn !== accepted
    )
        setLast({ of, notices, error: missed, drawn: accepted });
    // A page opened since the family was closed waits for its own first answer.
    const closing = notices && answer?.status === 'failed' ? answer : null;
    const error = closing ? asError(closing.cause, closing.error) : missed;

    // No network to ask over, or no list of families: no check tells of either, so what another tab
    // heard is read from here, as it is for a copy this device drew before any check.
    const list = useQuery({ ...familiesQueryOptions(userId), enabled: false });
    const waits = query.isPaused || list.isPaused;
    const failures = `${query.errorUpdatedAt}:${list.errorUpdatedAt}`;
    const drawn = useDeviceFamily(userId)?.groupId === groupId;
    const unheard = waits || list.isError || (drawn && query.isError);
    const open = drawn || answer?.status === 'accepted';
    useEffect(() => {
        if (!unlocked || !open || !unheard) return;
        hearOtherTabs(familyContext(userId), groupId).catch(() => {});
    }, [unlocked, open, unheard, waits, failures, userId, groupId]);

    return {
        data,
        error,
        isError: error !== null,
        isPending: data === undefined && error === null,
        isPaused: query.isPaused,
        fetchStatus: query.fetchStatus,
        // Not this page's own check at this member list: the pages say the family is being checked, and
        // nothing built from the last one (a role change) is offered.
        isPlaceholderData: data !== undefined && query.data === undefined,
        refetch: query.refetch,
    };
}
const asError = (cause: unknown, words: string) =>
    cause instanceof Error ? cause : new Error(words);
/*
 * What goes before a page's check, not yet under its lock. A failure here is of a change waiting to be
 * sent, of this family or another: it says nothing of the family, which goes on as it was.
 */
async function beforeCheck(ctx: GroupContext, groupId: string, passed: boolean) {
    try {
        const dropped = await dropHeldBack(ctx, groupId);
        // The pass has sent the rest again.
        return [dropped, passed ? [] : (await resumeOutbox(ctx)).notices] as const;
    } catch (error) {
        familySynced(groupId, { ...failedSync(error), unanswered: true });
        throw error;
    }
}

/* After any change: route 2, the family and its sync read again. */
export function afterFamilyChange(queryClient: QueryClient, userId: string) {
    return queryClient.invalidateQueries({ queryKey: familyKeys.user(userId) });
}

/*
 * After someone joins, leaves or is removed: as afterFamilyChange, and, since that moves a
 * person's own files into or out of the family's pool, the account's storage figures and the
 * plan Plans shows too. Not on every family change: a key change's walk reports progress often.
 */
export function afterMembershipChange(
    queryClient: QueryClient,
    userId: string,
    /* Only the list of families read again, for the pass that found the change: all of it would start the pass over. */
    { listOnly = false }: { listOnly?: boolean } = {},
) {
    // What was read of the family folders' Trash goes now, not when the cache next tidies up
    // (familyTrashKey in lib/families/trash-place, by key for the reason below).
    queryClient.removeQueries({ queryKey: ['drive', 'trash', 'family'] });
    return Promise.all([
        listOnly
            ? queryClient.invalidateQueries({ queryKey: familyKeys.list(userId) })
            : afterFamilyChange(queryClient, userId),
        // storageQueryOptions and billingQueryOptions (lib/billing/queries), by key: importing them here
        // would pull the billing server functions into this module's tests.
        queryClient.invalidateQueries({ queryKey: ['auth', 'storage'] }),
        queryClient.invalidateQueries({ queryKey: ['billing', 'summary'] }),
    ]);
}

/* Roles with one added or taken away, in the order a roster lists them. */
export function withRole(roles: readonly GroupRole[], role: GroupRole, on: boolean): GroupRole[] {
    const set = new Set(roles);
    if (on) set.add(role);
    else set.delete(role);
    return (['billing', 'guardian', 'members'] as GroupRole[]).filter((at) => set.has(at));
}

/* The member names route 3 gives, by user id: first names for sentences. */
export function firstNames(detail: FamilyDetail | undefined) {
    const out: Record<string, string> = {};
    for (const member of detail?.members ?? []) out[member.userId] = firstName(member.name);
    return out;
}
