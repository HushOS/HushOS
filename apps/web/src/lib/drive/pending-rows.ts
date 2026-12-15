import type { DriveNode } from '@hushos/drive/client';
import type { UploadItem } from '@hushos/drive/transfers';
import { PENDING } from '@hushos/drive/trust';
import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';

/*
 * Rows this session is adding that the server has not confirmed yet: a folder being made (from
 * the moment Create is pressed) and a file queued to upload. They are drawn at once, in the look
 * of rows drawn from the device before they are settled (inert, aria-busy), and nothing acts on
 * them: no selection, menu, key, drag, drop or opening. Their names are the ones typed or picked
 * here and never leave this tab. Each is replaced by the server's own row, put into the folder's
 * listing from the answer (lib/drive/drive.ts, `putListed`), or taken away when the write fails.
 */

export const PENDING_ROW = 'pending:';
export const isPendingRow = (id: string) => id.startsWith(PENDING_ROW);

type Entry = {
    id: string;
    parentId: string;
    workspaceId: string;
    kind: 'folder' | 'file';
    name: string;
    size: number | null;
    at: string;
};

let entries: readonly Entry[] = [];
const listeners = new Set<() => void>();
function publish(next: readonly Entry[]) {
    entries = next;
    for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/* A chain of new folders, each inside the one before it, as pending rows; their ids, in order. */
export function addPendingFolders(parent: Pick<DriveNode, 'id' | 'workspaceId'>, names: string[]) {
    const at = new Date().toISOString();
    const made: Entry[] = [];
    let parentId = parent.id;
    for (const name of names) {
        const id = `${PENDING_ROW}${crypto.randomUUID()}`;
        made.push({
            id,
            parentId,
            workspaceId: parent.workspaceId,
            kind: 'folder',
            name,
            size: null,
            at,
        });
        parentId = id;
    }
    publish([...entries, ...made]);
    return made.map((entry) => entry.id);
}

export function dropPendingRows(ids: readonly string[]) {
    const gone = new Set(ids);
    if (entries.some((entry) => gone.has(entry.id)))
        publish(entries.filter((entry) => !gone.has(entry.id)));
}

/* What a pending row draws as: a node with a name and nothing the server gave, its check pending. */
function nodeOf(entry: Entry): DriveNode {
    return {
        id: entry.id,
        workspaceId: entry.workspaceId,
        parentId: entry.parentId,
        kind: entry.kind,
        keyEpoch: 0,
        parentKeyEpoch: 0,
        keyEnvelope: '',
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: 0,
        metadataEnvelope: '',
        currentVersion: null,
        trashedAt: null,
        changeSeq: null,
        createdAt: entry.at,
        updatedAt: entry.at,
        envelopeSuite: 1,
        metadata: { name: entry.name, mime: null, size: entry.size, modified: null },
        name: entry.name,
        content: null,
        openError: null,
        integrity: PENDING,
    };
}

/* An upload that has a row of its own to come: not ended, and not a new version of a file listed. */
const UNDERWAY = new Set<UploadItem['status']>([
    'queued',
    'preparing',
    'uploading',
    'paused',
    'completing',
]);
/* A finished upload's row is put into the listing a moment after it is done; until then it stays drawn. */
const LANDING_MS = 5_000;

/*
 * The pending rows of `folder`: folders being made in it, and files on their way into it. An
 * upload whose name a listed file already has is a new version of it (or asks first), so it has a
 * row already. One just finished stays until its own row is listed, so the row never blinks out.
 */
export function pendingRowsIn(
    folder: Pick<DriveNode, 'id' | 'workspaceId'>,
    listed: readonly DriveNode[],
    uploads: readonly UploadItem[],
    held: readonly Entry[] = entries,
    now = Date.now(),
): DriveNode[] {
    const ids = new Set(listed.map((node) => node.id));
    const files = new Set(
        listed.filter((node) => node.kind === 'file').map((node) => node.name.toLowerCase()),
    );
    const rows = held.filter((entry) => entry.parentId === folder.id).map(nodeOf);
    for (const upload of uploads) {
        if (upload.parentId !== folder.id || upload.move) continue;
        const landing =
            upload.status === 'done' &&
            upload.nodeId &&
            !ids.has(upload.nodeId) &&
            upload.finishedAt !== null &&
            now - upload.finishedAt < LANDING_MS;
        if (!UNDERWAY.has(upload.status) && !landing) continue;
        if (files.has(upload.name.toLowerCase())) continue;
        rows.push(
            nodeOf({
                id: `${PENDING_ROW}upload:${upload.id}`,
                parentId: folder.id,
                workspaceId: folder.workspaceId,
                kind: 'file',
                name: upload.name,
                size: upload.size,
                at: new Date(upload.startedAt ?? now).toISOString(),
            }),
        );
    }
    return rows;
}

const NONE: DriveNode[] = [];
/* Pending rows already marked as drawn. */
const marked = new Set<string>();
export function usePendingRows(
    folder: Pick<DriveNode, 'id' | 'workspaceId'> | null | undefined,
    listed: readonly DriveNode[] | undefined,
    uploads: readonly UploadItem[],
) {
    const held = useSyncExternalStore(
        subscribe,
        () => entries,
        () => entries,
    );
    const rows = useMemo(
        () => (folder && listed ? pendingRowsIn(folder, listed, uploads, held) : NONE),
        [folder, listed, uploads, held],
    );
    // Once each is drawn, as a mark: how long after Create (or the pick) a row was on screen.
    useLayoutEffect(() => {
        for (const row of rows) {
            if (marked.has(row.id) || typeof performance === 'undefined' || !performance.mark)
                continue;
            marked.add(row.id);
            performance.mark(
                row.id.startsWith(`${PENDING_ROW}upload:`)
                    ? 'upload:pending-shown'
                    : 'create:row-shown',
            );
        }
    }, [rows]);
    return rows;
}
