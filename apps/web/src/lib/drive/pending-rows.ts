import type { DriveNode } from '@hushos/drive/client';
import type { UploadItem } from '@hushos/drive/transfers';
import { PENDING } from '@hushos/drive/trust';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

/*
 * Rows this session is adding that the server has not confirmed yet: a folder being made (from
 * the moment Create is pressed) and a file queued to upload. They are drawn at once, in the look
 * of rows drawn from the device before they are settled (inert, aria-busy), and nothing acts on
 * them: no selection, menu, key, drag, drop or opening. Their names are the ones typed or picked
 * here and never leave this tab. Each is replaced by the server's own row, put into the folder's
 * listing from the answer (lib/drive/drive.ts, `putListed`), or taken away when the write fails.
 * A pending row goes in the same render as its folder's listing first has the server's row, never
 * before (`landPendingRow`), and that row takes its place without entering again (`handedOver`):
 * the item never blinks out between the two.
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
    /* The server's own row for it, once the write was answered: drawn until it is listed. */
    nodeId?: string;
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

/*
 * A finished write's row reaches the listing a page draws at its answer, or later: as the read on
 * its way lands (lib/drive/listing-cache.ts), or as the folder is listed again. Until then the
 * pending row stays drawn, for this long at most.
 */
const LANDING_MS = 5_000;

/*
 * Pending folders answered by the server: the first (`ids[0]`, the one drawn in the folder Create
 * was pressed in) stays drawn until its folder's listing has `nodeId`, and goes as that does; the
 * rest of a chain, drawn nowhere (their parent is pending), go now.
 */
export function landPendingRow(ids: readonly string[], nodeId: string) {
    const [first, ...rest] = ids;
    publish(
        entries
            .filter((entry) => !rest.includes(entry.id))
            .map((entry) => (entry.id === first ? { ...entry, nodeId } : entry)),
    );
    // A row the listing never gets (a read that failed, a listing asked for again) stops being drawn.
    if (first) setTimeout(() => dropPendingRows([first]), LANDING_MS);
}

/* The server's node a pending row is for, where it is known: a folder answered, an upload done. */
const targets = new WeakMap<DriveNode, string>();
export const pendingTarget = (row: DriveNode) => targets.get(row);

/*
 * Of the rows new in a listing (`fresh`), those that take the place of a pending row that stopped
 * being drawn in the same change (`gone`): the server's row for a folder made or a file uploaded
 * here, which takes that row's place as it is rather than entering (styles.css [data-reveal]),
 * since entering starts it transparent and would blank the item out. A pending row is matched by
 * the node it is for when that is known, and never then by name; otherwise (a listing that shows
 * an upload's file before its completion is answered) by kind and name, as it was hidden by them.
 * Each pending row stands for one row at most.
 */
export function handedOver(gone: readonly DriveNode[], fresh: readonly DriveNode[]) {
    const took = new Set<string>();
    for (const row of gone) {
        if (!isPendingRow(row.id)) continue;
        const target = targets.get(row);
        const name = row.name.toLowerCase();
        const next = fresh.find((node) =>
            target !== undefined
                ? node.id === target
                : !took.has(node.id) && node.kind === row.kind && node.name.toLowerCase() === name,
        );
        if (next) took.add(next.id);
    }
    return took;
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
/*
 * A finished upload's row likewise, for LANDING_MS at most. Once its own row has been listed, or
 * the time is up, it is retired for good: a listing that later lacks the file (moved, trashed)
 * brings no placeholder back.
 */
const landed = new Set<string>();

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
    retired: Set<string> = landed,
): DriveNode[] {
    const ids = new Set(listed.map((node) => node.id));
    const files = new Set(
        listed.filter((node) => node.kind === 'file').map((node) => node.name.toLowerCase()),
    );
    // A folder answered stays until the listing has the server's row, which is drawn instead.
    const rows = held
        .filter((entry) => entry.parentId === folder.id && !(entry.nodeId && ids.has(entry.nodeId)))
        .map((entry) => {
            const row = nodeOf(entry);
            if (entry.nodeId) targets.set(row, entry.nodeId);
            return row;
        });
    for (const upload of uploads) {
        if (upload.parentId !== folder.id || upload.move) continue;
        let landing = false;
        if (upload.status === 'done' && !retired.has(upload.id)) {
            if (
                !upload.nodeId ||
                ids.has(upload.nodeId) ||
                upload.finishedAt === null ||
                now - upload.finishedAt >= LANDING_MS
            )
                retired.add(upload.id);
            else landing = true;
        }
        if (!UNDERWAY.has(upload.status) && !landing) continue;
        if (files.has(upload.name.toLowerCase())) continue;
        const row = nodeOf({
            id: `${PENDING_ROW}upload:${upload.id}`,
            parentId: folder.id,
            workspaceId: folder.workspaceId,
            kind: 'file',
            name: upload.name,
            size: upload.size,
            at: new Date(upload.startedAt ?? now).toISOString(),
        });
        if (upload.status === 'done' && upload.nodeId) targets.set(row, upload.nodeId);
        rows.push(row);
    }
    return rows;
}

/*
 * When the first finished upload still drawn in `folder` stops being drawn by itself, if any: only
 * those `pendingRowsIn` draws (never a move's copy), and only a time still to come, so a timer
 * that fires always has something to take away and never sets another for the same moment.
 */
function nextExpiry(folderId: string, uploads: readonly UploadItem[], now = Date.now()) {
    let next = Infinity;
    for (const upload of uploads) {
        if (
            upload.parentId !== folderId ||
            upload.move ||
            upload.status !== 'done' ||
            upload.finishedAt === null ||
            landed.has(upload.id)
        )
            continue;
        const at = upload.finishedAt + LANDING_MS;
        if (at > now) next = Math.min(next, at);
    }
    return next;
}

const NONE: DriveNode[] = [];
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
    // Moved on when a finished upload's time to land is up, so its row goes without waiting for news.
    const [tick, setTick] = useState(0);
    const rows = useMemo(
        () => (folder && listed ? pendingRowsIn(folder, listed, uploads, held) : NONE),
        // oxlint-disable-next-line react-hooks/exhaustive-deps -- `tick` asks for the rows again at an expiry
        [folder, listed, uploads, held, tick],
    );
    // Answered folders the listing now has are drawn by it: their pending entries go.
    useEffect(() => {
        if (!listed) return;
        const ids = new Set(listed.map((node) => node.id));
        const drawn = held.filter((entry) => entry.nodeId && ids.has(entry.nodeId));
        if (drawn.length) dropPendingRows(drawn.map((entry) => entry.id));
    }, [held, listed]);
    const expiry = folder ? nextExpiry(folder.id, uploads) : Infinity;
    useEffect(() => {
        if (expiry === Infinity) return;
        const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, expiry - Date.now()));
        return () => clearTimeout(timer);
    }, [expiry, tick]);
    return rows;
}

/* Pending rows already marked as drawn. */
const marked = new Set<string>();
/*
 * On the element a pending row is drawn as (a row's or a tile's ref): the first time each is on
 * screen, a mark of how long after Create (or the pick) that was. Not for rows filtered out or
 * not drawn for scrolling, which never call it.
 */
export function markPendingShown(element: HTMLElement | null) {
    const id = element?.dataset.pendingRow;
    if (!id || marked.has(id) || typeof performance === 'undefined' || !performance.mark) return;
    marked.add(id);
    performance.mark(
        id.startsWith(`${PENDING_ROW}upload:`) ? 'upload:pending-shown' : 'create:row-shown',
    );
}
