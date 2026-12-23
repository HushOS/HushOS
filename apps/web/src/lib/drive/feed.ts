import type { NodeChange, ShareChange } from '@hushos/drive/api';
import { DriveApiError } from '@hushos/drive/api';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { isLeaving } from '@/lib/auth/auth-view';
import { driveClient, driveKeys, sharedQueryOptions } from '@/lib/drive/drive';
import { forgetUnshared } from '@/lib/drive/share-ended';
import { payOwedPhotos } from '@/lib/drive/owed-photos';
import { restoredSeen } from '@/lib/drive/restored';

/*
 * Listings stay fresh without a reload: the tab polls the workspace's change
 * feed and the feed of every share it holds, and marks the folders a change
 * touches as stale so the query layer refetches what is on screen. Every listing
 * was read, or drawn and then read, after the drive was opened, so the poll begins
 * at the change the drive was opened at, never at the first one there ever was: the
 * catalogue brings in by itself what this device's copy is behind. Polling
 * pauses while the tab is hidden, backs off on failure, and a share that
 * answers 410 unmounts by refreshing the Shared list.
 */

export const FEED_INTERVAL_MS = 8_000;

/* What a page of changes makes stale: the parents of changed nodes, the folders themselves, the trash. */
function apply(queryClient: QueryClient, changes: (NodeChange | ShareChange)[]) {
    const folders = new Set<string>();
    let trash = false;
    for (const change of changes) {
        switch (change.kind) {
            case 'node':
                if (change.node.parentId) folders.add(change.node.parentId);
                if (change.node.kind === 'folder') folders.add(change.node.id);
                if (change.node.trashedAt) trash = true;
                break;
            case 'tombstone':
                if (change.parentId) folders.add(change.parentId);
                folders.add(change.nodeId);
                restoredSeen(change.nodeId);
                trash = true;
                break;
            case 'entered':
            case 'left':
                folders.add(change.nodeId);
                break;
        }
    }
    for (const id of folders)
        void queryClient.invalidateQueries({ queryKey: driveKeys.folder(id) });
    if (trash) void queryClient.invalidateQueries({ queryKey: driveKeys.trash });
    return folders.size > 0 || trash;
}

type Cursor = { workspaceId: string; since: number; failures: number };
/* A share's feed position: opaque, sealed by the server. */
type ShareCursor = { cursor: string; failures: number };

/*
 * Mounted once inside the Drive shell. `workspaceId`: null until the drive is open; `openedAt`: the last
 * change the server had made then.
 */
export function useChangeFeed(workspaceId: string | null, openedAt: number) {
    const queryClient = useQueryClient();
    // Only once Drive is open: mounting shares needs the account's identity in the worker.
    const shares = useQuery({ ...sharedQueryOptions, enabled: workspaceId !== null });
    // As each list of shares arrives, whichever page is open: what none of them covers any more goes.
    useEffect(() => {
        if (workspaceId && shares.data) forgetUnshared(queryClient, workspaceId, shares.data);
    }, [workspaceId, shares.data, queryClient]);
    const own = useRef<Cursor | null>(null);
    const perShare = useRef(new Map<string, ShareCursor>());
    const mounted = shares.data;

    useEffect(() => {
        if (!workspaceId) return;
        // The same drive opened again (refused meanwhile, say) goes on from where its feed was read to:
        // what was listed before may still be on screen. Another one's feed is its own.
        if (own.current?.workspaceId !== workspaceId)
            own.current = { workspaceId, since: openedAt, failures: 0 };
        const cursor = own.current;
        let stopped = false;
        let timer: number | undefined;
        async function tick() {
            if (stopped) return;
            // Signing out: the mirror is being cleared, and a page of changes would write the
            // tree back and redraw the page being left.
            if (document.visibilityState === 'visible' && !isLeaving()) {
                await pollOwn();
                await pollShares();
                void payOwedPhotos();
            }
            if (!stopped) timer = window.setTimeout(() => void tick(), FEED_INTERVAL_MS);
        }
        async function pollOwn() {
            let changed = false;
            try {
                let page = await driveClient.changesSince(cursor.workspaceId, cursor.since);
                // A sign-out began while it was on its way: the page being left stays as drawn.
                if (isLeaving()) return;
                // The server's history was put back from a backup, to before what was read here: on from
                // where it stands now, or nothing would be heard until it had passed that number again. No
                // listing stands.
                const putBack = page.head < cursor.since;
                if (putBack)
                    for (const queryKey of [[...driveKeys.all, 'folder'], driveKeys.trash])
                        void queryClient.invalidateQueries({ queryKey });
                apply(queryClient, page.changes);
                cursor.since = putBack ? page.head : page.nextCursor;
                changed = putBack || page.changes.length > 0;
                // A backlog after a long sleep: drain it in a few more pages, then rest.
                for (let more = 0; page.hasMore && more < 5; more++) {
                    page = await driveClient.changesSince(cursor.workspaceId, cursor.since);
                    if (isLeaving()) return;
                    apply(queryClient, page.changes);
                    cursor.since = page.nextCursor;
                    changed ||= page.changes.length > 0;
                }
                // The server is back: no share waits out what it backed off to while nothing answered,
                // which left the names of one that ended meanwhile on screen for minutes.
                if (cursor.failures)
                    for (const share of perShare.current.values()) share.failures = 0;
                cursor.failures = 0;
            } catch {
                cursor.failures++;
            } finally {
                // What this person shares: the server leaves out what is in the trash, and a
                // change can't say it put an item back, so any of one's own changes refreshes
                // By me and the rows' who-can-open marks, once per tick, even when a later page
                // of the tick failed after earlier ones moved the cursor past their changes.
                if (changed && !isLeaving())
                    void queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            }
        }
        async function pollShares() {
            for (const mount of mounted ?? []) {
                if (mount.error) continue;
                const cursor =
                    perShare.current.get(mount.id) ??
                    perShare.current
                        .set(mount.id, { cursor: mount.cursor, failures: 0 })
                        .get(mount.id)!;
                // Back off a failing share feed: one try per 2^failures ticks, capped.
                if (cursor.failures && Math.random() > 1 / Math.min(2 ** cursor.failures, 16))
                    continue;
                try {
                    const page = await driveClient.shareChangesSince(mount.id, cursor.cursor);
                    if (isLeaving()) return;
                    apply(queryClient, page.changes);
                    cursor.cursor = page.cursor;
                    cursor.failures = 0;
                } catch (error) {
                    if (
                        error instanceof DriveApiError &&
                        (error.status === 410 || error.status === 404)
                    ) {
                        // The share ended: the Shared list and every folder it showed are stale.
                        perShare.current.delete(mount.id);
                        void queryClient.invalidateQueries({ queryKey: driveKeys.shared });
                        void queryClient.invalidateQueries({
                            queryKey: driveKeys.folder(mount.node.id),
                        });
                    } else cursor.failures++;
                }
            }
        }
        const onVisible = () => {
            if (document.visibilityState === 'visible') {
                window.clearTimeout(timer);
                void tick();
            }
        };
        document.addEventListener('visibilitychange', onVisible);
        timer = window.setTimeout(() => void tick(), FEED_INTERVAL_MS);
        return () => {
            stopped = true;
            window.clearTimeout(timer);
            document.removeEventListener('visibilitychange', onVisible);
        };
    }, [workspaceId, openedAt, queryClient, mounted]);
}
