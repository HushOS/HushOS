import {
    DriveApiError,
    type MadeNode,
    type PurgeBatchItem,
    type TrashBatchItem,
} from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { MAX_TRASH_BATCH } from '@hushos/drive/protocol';
import {
    askAbort,
    deniedWhole,
    heldNow,
    trashFatesOf,
    trashInBatches,
    whileSignedIn,
    type ItemFate,
    type SaveRunDeps,
} from '@hushos/drive/save-runs';
import {
    purgeBatch,
    RefusedAtSend,
    refusing,
    SESSION_OVER,
    type TrashParts,
} from '@/lib/drive/trash-batch';

/* The batch routes a clean-up sends, from the workspace's own client (lib/drive/drive.ts clientFor). */
export type CleanUpClient = {
    /* Waits a few seconds for the feed where it is behind (DriveClient.awaitFeed); behind still, it throws. */
    awaitFeed: (workspaceId: string, naming: { items: string[] }) => Promise<unknown>;
    /* `check`: asked again right where the request leaves, synchronously; it throws to send nothing. */
    trashMany: (
        workspaceId: string,
        nodeIds: string[],
        check?: () => void,
    ) => Promise<{ results: TrashBatchItem[] }>;
    purgeMade: (
        workspaceId: string,
        made: MadeNode[],
        check?: () => void,
    ) => Promise<{ results: PurgeBatchItem[] }>;
};

/*
 * A save run's clean-up requests (SaveRunDeps abortUpload, trash, purge), each sent only while
 * `stillOn` (the session the run's deps were made in): checked before every batch, every delete
 * forever, every try of an abort and every resend of a busy delete, so a sign-out between two
 * sends nothing more, under no other account. `refuseChange` is asked at the same points before
 * a trash or a delete forever: a family folder that may not be changed now (read-only here, its
 * keys changed, not known) has nothing removed, and the items stay `refused` (the row kept). The
 * session and `refuseNow`, what is known of that without asking, are checked once more where each
 * request leaves, since the drive is confirmed in between. As a press of Move to Trash does, each
 * waits a few seconds for a feed that is behind: a file that landed as its run was cancelled is
 * heard of from the feed before its own answer, and then counts as someone else's change. What the
 * wait brings in can't go with it: the server deletes only what is still as the run made it.
 */
export function cleanUpSends(
    stillOn: () => boolean,
    clientFor: (workspaceId: string) => CleanUpClient,
    abort: (workspaceId: string, uploadId: string) => Promise<unknown>,
    refuseChange: (workspaceId: string) => Promise<string | null>,
    options: {
        pause?: (ms: number) => Promise<void>;
        refuseNow?: (workspaceId: string) => string | null;
    } = {},
): Pick<SaveRunDeps, 'abortUpload' | 'trash' | 'purge'> {
    const check = (workspaceId: string) =>
        refusing(
            (ws) => (stillOn() ? (options.refuseNow?.(ws) ?? null) : SESSION_OVER),
            workspaceId,
        );
    return {
        // An upload still finishing is asked about again for about ten seconds (askAbort).
        abortUpload: (workspaceId, uploadId) =>
            askAbort(() => abort(workspaceId, uploadId), { stillOn, pause: options.pause }),
        trash: (workspaceId, ids, onTrashed) =>
            trashInBatches(ids, MAX_TRASH_BATCH, stillOn, async (batch) => {
                const fates = new Map<string, ItemFate>();
                if (await refuseChange(workspaceId)) {
                    for (const id of batch) fates.set(id, 'refused');
                    return fates;
                }
                try {
                    const client = clientFor(workspaceId);
                    await client.awaitFeed(workspaceId, { items: batch });
                    const answer = await client.trashMany(workspaceId, batch, check(workspaceId));
                    for (const [id, fate] of trashFatesOf(answer.results)) fates.set(id, fate);
                    for (const item of answer.results)
                        if (item.status === 'trashed') onTrashed(item.id, item.trashedAt);
                } catch (error) {
                    if (error instanceof RefusedAtSend)
                        for (const id of batch) fates.set(id, 'refused');
                    // A family manager's pause is not lost access: kept for after the hold.
                    else if (heldNow(error)) for (const id of batch) fates.set(id, 'held');
                    else if (deniedWhole(error)) for (const id of batch) fates.set(id, 'denied');
                    else throw error;
                }
                return fates;
            }),
        // Delete forever as the Trash page does it (lib/drive/trash-batch.ts purgeBatch): a request the
        // workspace was too busy for is sent again, and items left `busy` too, while that helps.
        // One no longer what the run made is `changed`, and stays in the Trash; so does one that isn't
        // only theirs to delete (`forbidden`), which asking again wouldn't change. One no longer in it
        // is `put-back`, and stays where it is.
        purge: async (workspaceId, ids, made) => {
            await clientFor(workspaceId).awaitFeed(workspaceId, { items: ids });
            const told = new Map<string, ItemFate>();
            const refusedWhole = new Set<string>();
            const heldWhole = new Set<string>();
            const send = whileSignedIn(stillOn, (w: string, n: string[]) =>
                clientFor(w).purgeMade(
                    w,
                    n.map((id) => ({ id, ...made[id]! })),
                    check(w),
                ),
            );
            const parts: TrashParts = {
                trash: () => Promise.reject(new Error('not used')),
                restore: () => Promise.reject(new Error('not used')),
                purge: async (ws, nodeIds) => {
                    // Before every send, its resends too: refused, nothing goes (the items stay refused).
                    const refused = await refuseChange(ws);
                    if (refused) throw new Error(refused);
                    try {
                        const answer = await send(ws, nodeIds);
                        for (const item of answer.results)
                            if (
                                item.status === 'refused' &&
                                (item.reason === 'changed' || item.reason === 'forbidden')
                            )
                                told.set(item.id, 'changed');
                            else if (item.status === 'refused' && item.reason === 'not-trashed')
                                told.set(item.id, 'put-back');
                        return answer;
                    } catch (error) {
                        // Files sent through a link wait in it, more than this run made: in the
                        // Trash for good too.
                        if (error instanceof DriveApiError && error.code === 'files-waiting')
                            for (const id of nodeIds) told.set(id, 'changed');
                        else if (heldNow(error)) for (const id of nodeIds) heldWhole.add(id);
                        else if (deniedWhole(error)) for (const id of nodeIds) refusedWhole.add(id);
                        throw error;
                    }
                },
                ancestorsOf: () => [],
                pause: options.pause,
            };
            const { gone } = await purgeBatch(
                ids.map((id) => ({ id, workspaceId }) as DriveNode),
                parts,
            );
            const out = new Set(gone);
            return new Map(
                ids.map((id): [string, ItemFate] => [
                    id,
                    out.has(id)
                        ? 'done'
                        : (told.get(id) ??
                          (heldWhole.has(id)
                              ? 'held'
                              : refusedWhole.has(id)
                                ? 'denied'
                                : 'refused')),
                ]),
            );
        },
    };
}
