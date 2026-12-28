import type { GroupRole } from '@hushos/crypto';
import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useAuthView } from '@/lib/auth/auth-view';
import {
    checkingFamily,
    familiesSyncAllKey,
    checksAnnounced,
    familySynced,
} from '@/lib/families/families-keys';
import { canManage, familyKeys } from '@/lib/families/families-shell';
import { groupsApi, type GroupDetail, type GroupSummary } from '@/lib/groups/api';
import { groupContext } from '@/lib/groups/client';
import type { GroupContext, GroupNotice } from '@/lib/groups/context';
import { dropHeldBack, resumeOutbox } from '@/lib/groups/outbox';
import { documentsCleared, waitsForContinue } from '@/lib/families/family-work-state';
import { familyIndexed, familyIndexing } from '@/lib/families/family-index-state';
import type { FailedSync } from '@/lib/groups/refused';
import { keepAreas } from '@/lib/groups/kept-state';
import { listFamilies, syncAll, syncGroup, type SyncResult } from '@/lib/groups/sync';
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
    pendingQueryOptions,
    rolesLine,
    useGroupsEnabled,
    waitingOn,
} from '@/lib/families/families-shell';

const contexts = new Map<string, GroupContext>();
/* One data-layer context per account: its store, settings access and locks. */
export function familyContext(userId: string) {
    let ctx = contexts.get(userId);
    if (!ctx) {
        // Onto the context itself: what gives folders new keys is loaded later and read through it.
        ctx = Object.assign(groupContext(userId), { documentsCleared, waitsForContinue });
        contexts.set(userId, ctx);
    }
    return ctx;
}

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

export const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

export function useUnlocked(userId: string) {
    return useAuthView((state) => state.unlockedUserId === userId);
}

export type FamiliesSync = {
    results: Map<string, SyncResult | FailedSync>;
    notices: GroupNotice[];
    /* The checks of each family announced before this pass asked anything (`checksAnnounced`). */
    checksBefore: ReadonlyMap<string, number>;
};

/*
 * An accepted family's folders opened for search and Recent (spaces.ts openForSearch). Its turn is
 * taken with the check itself, so a later check that refuses the family is never undone by it.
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
    const checksBefore = checksAnnounced();
    const { resumed, groups, results } = await checkingFamily(null, async () => {
        const resumed = await resumeOutbox(ctx);
        const groups = await listFamilies(ctx);
        return { resumed, groups, results: await syncAll(ctx, groups) };
    });
    const notices = [...resumed.notices];
    for (const [groupId, result] of results) {
        if ('notices' in result) notices.push(...result.notices);
        // Family folders' clients follow it, and a family gone from this device takes them along.
        familySynced(groupId, result);
        // What is due, and the walks, in the background, wherever Drive is open: a departure is
        // marked left and a walk finished without anyone opening the family's pages, and members
        // walk too, so a waiting upload does not hang on a manager's device.
        const summary = groups.find((group) => group.id === groupId);
        if (result.status === 'accepted' && summary?.state === 'active') {
            void import('@/lib/families/family-work').then(({ startFamilyWork }) =>
                startFamilyWork(userId, groupId, result, {
                    manager: canManage(summary.roles),
                    family: summary.name,
                    onChanged: options.onChanged ?? (() => {}),
                }),
            );
            // Its folders in search and Home's Recent, opened in the background once one's own
            // files are in (lib/families/spaces.ts openForSearch).
            indexFolders(userId, groupId, summary.name, result.areas);
            keepForLaunch(ctx, groupId, summary.name, result.areas);
        }
    }
    // Never for one still listed: reading the list again would change nothing, and start this over.
    if (
        [...results].some(
            ([id, { status }]) => status === 'wiped' && !groups.some((at) => at.id === id),
        )
    )
        options.onGone?.();
    return { results, notices, checksBefore };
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
 * looked before it did. And only a pass that accepted the family, at the member list the page
 * knows of or a later one, with no other check of it announced here since the pass began (an
 * upload's, a walk's: it may have found this person removed after the pass had asked); anything else, and the page checks for
 * itself. The pass has told the folders' clients, started what is due and holds its own notices,
 * so none of it is done twice.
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
    return answerFor((await pass.promise?.catch(() => null)) ?? undefined, summary);
}
/* What a pass found of the family, if it stands: accepted at that member list, and no check of it since. */
function answerFor(pass: FamiliesSync | undefined, summary: GroupSummary) {
    const result = pass?.results.get(summary.id);
    const since =
        (checksAnnounced().get(summary.id) ?? 0) - (pass?.checksBefore.get(summary.id) ?? 0);
    return result?.status === 'accepted' &&
        since === 1 &&
        summary.state === 'active' &&
        result.view.rosterVersion >= summary.rosterVersion
        ? result
        : null;
}
/*
 * A family as a page's check found it. `fromPass`: the page's own hasn't answered yet, and this is
 * what the app-wide pass found before the page was opened. To draw from alone: until the page's own
 * check lands nothing is offered on it, neither managing, sharing nor writing.
 */
type FamilyChecked = { result: SyncResult; notices: GroupNotice[]; fromPass?: true };
/* How long a finished pass's answer is drawn from: as long as a page's own is kept. */
const PASS_KEPT_MS = 5 * 60_000;

/*
 * One family synced (after the outbox), keyed by its state and member list
 * version. `pollWhileWalking` syncs again that often while a key change walks
 * one of its folders (a family space does, so its pages see the walk end;
 * nothing refused meanwhile is retried on its own). `index: false` leaves opening its
 * folders for search to the app-wide pass (a page of one folder alone, a tag's).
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
    const signature = summary ? `${summary.state}:${summary.rosterVersion}` : null;
    return useQuery({
        queryKey: familyKeys.familySync(userId, groupId, signature ?? ''),
        queryFn: async (): Promise<FamilyChecked> => {
            const ctx = familyContext(userId);
            const passed = summary ? await fromPass(queryClient, userId, summary) : null;
            const { dropped, resumed, result } = await checkingFamily(groupId, async () => ({
                dropped: await dropHeldBack(ctx, groupId),
                resumed: passed ? { notices: [] } : await resumeOutbox(ctx),
                result: passed ?? (await syncGroup(ctx, groupId, { state: summary?.state })),
            }));
            if (!passed) familySynced(groupId, result);
            const walking =
                result.status === 'accepted' &&
                result.areas.some((area) => area.view.rotation !== null);
            const now = Date.now();
            walkingSince.current = walking ? (walkingSince.current ?? now) : null;
            nextCheck.current =
                walkingSince.current !== null && options.pollWhileWalking
                    ? walkPollDelay(walkingSince.current, now, options.pollWhileWalking)
                    : false;
            // What is due, and the walks, in the background (lib/families/family-work.ts, family pages only).
            if (!passed && result.status === 'accepted' && summary?.state === 'active') {
                void import('@/lib/families/family-work').then(({ startFamilyWork }) =>
                    startFamilyWork(userId, groupId, result, {
                        manager: canManage(summary.roles),
                        family: summary.name,
                        onChanged: () => void afterFamilyChange(queryClient, userId),
                    }),
                );
                // A folder made or let go of since the app-wide pass reaches search and Recent now.
                if (options.index !== false)
                    indexFolders(userId, groupId, summary.name, result.areas);
                keepForLaunch(ctx, groupId, summary.name, result.areas);
            }
            const notices = [
                ...dropped,
                ...resumed.notices.filter(
                    (notice) => !('groupId' in notice) || notice.groupId === groupId,
                ),
                ...(!passed && 'notices' in result ? result.notices : []),
            ];
            return { result, notices };
        },
        enabled: unlocked && signature !== null,
        // A new member list version is a new key: until its sync answers, the page goes on
        // showing the family as last synced, never a blank one that drops the folder open in
        // it (a removal's sync can wait on a key change). Never another family's or account's.
        // `isPlaceholderData` says so meanwhile: the pages say the family is being checked, and
        // nothing built from the last member list (a role change) is offered.
        // A page opened after the app-wide pass has answered draws from that meanwhile, so a folder
        // opened from Home is there at once; `fromPass` says it is only drawn.
        placeholderData: (previous, previousQuery): FamilyChecked | undefined => {
            const same = familyKeys
                .family(userId, groupId)
                .every((part, index) => previousQuery?.queryKey[index] === part);
            if (same && previous) return previous;
            const pass = queryClient.getQueryState<FamiliesSync>(familiesSyncKey(userId));
            if (!unlocked || !summary || !pass || Date.now() - pass.dataUpdatedAt > PASS_KEPT_MS)
                return undefined;
            const result = answerFor(pass.data, summary);
            // The pass shows its own notices.
            return result ? { result, notices: [], fromPass: true } : undefined;
        },
        staleTime: 0,
        refetchOnWindowFocus: true,
        // From `pollWhileWalking`, twice as long for each doubling of the time the walk has run,
        // up to 10 min, as the last sync worked it out: the same answer at every render.
        refetchInterval: () => nextCheck.current,
        retry: false,
    });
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
