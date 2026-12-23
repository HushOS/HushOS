import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import type { Dispatch, SetStateAction } from 'react';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import {
    driveError,
    refreshFolders,
    refreshSharing,
    restoreNodes,
    trashNodes,
} from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';

/*
 * Move to Trash from a list, and the toast that says how it went and offers Undo: a folder's page
 * and the other lists' (components/drive/folder-view.tsx, list-actions.tsx). All of it, Undo
 * included, belongs to the session it began in: once that is over (a lock, a sign-out) nothing
 * more is sent, said or refreshed, so the next account never reads these names, and an Undo
 * pressed then changes nothing. The toast itself goes with the session (lib/account/session-notices.ts).
 */
export type TrashingView = {
    /* The listings to read again once it is done. */
    folders: (string | null)[];
    /* Rows gone from, or back in, what is drawn, ahead of the listing that will say so itself. */
    setGone?: Dispatch<SetStateAction<ReadonlySet<string>>>;
    setBack?: Dispatch<SetStateAction<ReadonlyMap<string, DriveNode>>>;
    /* These, and what goes with them (a Live Photo's video): it isn't counted beside what was picked. */
    along?: (nodes: DriveNode[]) => DriveNode[];
};

/* An item picked and the ids that go with it, its own among them. It has gone once all of them have. */
type Picked = { name: string; ids: string[] };
const doneOf = (picked: Picked[], ids: ReadonlySet<string>) =>
    picked.filter((item) => item.ids.every((id) => ids.has(id))).length;

export async function trashSelection(
    queryClient: QueryClient,
    chosen: DriveNode[],
    view: TrashingView,
) {
    const nodes = view.along?.(chosen) ?? chosen;
    const picked = chosen.map((node) => ({
        name: node.name,
        ids: view.along ? view.along([node]).map(({ id }) => id) : [node.id],
    }));
    const stands = sessionNow();
    const account = authClient.store.getState().unlockedUserId;
    const { moved, gone, error } = await trashNodes(nodes, stands, (ids) => {
        view.setGone?.((current) => new Set([...current, ...ids]));
        view.setBack?.((current) => new Map([...current].filter(([id]) => !ids.includes(id))));
    });
    if (!stands()) return;
    const undo = {
        timeout: 8_000,
        actionProps: {
            children: 'Undo',
            onClick: () => void undoTrash(queryClient, moved, picked, view, id, stands, account),
        },
    };
    // Everything picked is in the trash, itself or inside a folder that went.
    const whole = gone.length === nodes.length;
    cue(whole ? 'close' : 'error');
    const id: string = toast.add(
        whole
            ? {
                  type: 'success',
                  title:
                      picked.length === 1
                          ? `“${picked[0]!.name}” moved to Trash`
                          : `${picked.length} items moved to Trash`,
                  ...undo,
              }
            : {
                  type: 'error',
                  title:
                      moved.length === 0
                          ? 'Couldn’t move to Trash'
                          : `${doneOf(picked, new Set(gone))} of ${picked.length} moved to Trash`,
                  description: driveError(error),
                  ...(moved.length > 0 && undo),
              },
    );
    // One refresh for the whole batch, in the background: the rows have already gone, and once it
    // lands the listing (or the catalogue, caught up) leaves them out itself.
    const ids = new Set(gone);
    void refreshFolders(queryClient, ...view.folders).then(() =>
        view.setGone?.((current) => new Set([...current].filter((at) => !ids.has(at)))),
    );
}

/*
 * The toast's Undo: puts back what moved, a few at a time, each row returning as it lands, through
 * each item's own client. The toast itself says it is working, and then how it went.
 */
async function undoTrash(
    queryClient: QueryClient,
    nodes: DriveNode[],
    chosen: Picked[],
    view: TrashingView,
    toastId: string,
    stands: () => boolean,
    account: string | null,
) {
    // What of each moved is what comes back.
    const moved = new Set(nodes.map((node) => node.id));
    const picked = chosen
        .map((item) => ({ ...item, ids: item.ids.filter((id) => moved.has(id)) }))
        .filter((item) => item.ids.length > 0);
    const one = picked.length === 1;
    if (!stands()) {
        // Whoever moved them is here again: told where they are, never left with a press that did nothing.
        if (!account || authClient.store.getState().unlockedUserId !== account)
            return toast.close(toastId);
        return toast.update(toastId, {
            type: 'error',
            title: 'Still in Trash',
            description: undefined,
            actionProps: undefined,
            timeout: 8_000,
        });
    }
    toast.update(toastId, {
        type: 'loading',
        title: one ? `Putting “${picked[0]!.name}” back` : `Putting ${picked.length} items back`,
        description: undefined,
        actionProps: undefined,
        timeout: 0,
    });
    const { back: returned, error } = await restoreNodes(nodes, stands, (landed) => {
        const ids = new Set(landed.map((node) => node.id));
        view.setGone?.((current) => new Set([...current].filter((id) => !ids.has(id))));
        view.setBack?.(
            (current) => new Map([...current, ...landed.map((node) => [node.id, node] as const)]),
        );
    });
    if (!stands()) return toast.close(toastId);
    if (returned.length > 0) void refreshSharing(queryClient);
    if (returned.length === nodes.length) {
        cue('success');
        toast.update(toastId, {
            type: 'success',
            title: one ? `“${picked[0]!.name}” is back` : `${picked.length} items are back`,
            timeout: 3_500,
        });
    } else {
        cue('error');
        toast.update(toastId, {
            type: 'error',
            title:
                returned.length === 0
                    ? 'Couldn’t bring it back'
                    : `${doneOf(picked, new Set(returned.map((node) => node.id)))} of ${picked.length} are back`,
            description: `${driveError(error)} The rest are still in Trash.`,
            timeout: 8_000,
        });
    }
    // One refresh for the whole batch, in the background; then the listing (or the catalogue) holds
    // them, and whatever came back inside them, itself.
    const ids = new Set(returned.map((node) => node.id));
    void refreshFolders(queryClient, ...view.folders).then(() =>
        view.setBack?.((current) => new Map([...current].filter(([id]) => !ids.has(id)))),
    );
}
