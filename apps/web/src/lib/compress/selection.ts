import type { NodeView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { contentSize } from '@hushos/drive/client';
import type { ResultSource } from '@hushos/drive/trust';
import { clientFor } from '@/lib/drive/drive';
import {
    COMPRESS_LIMITS,
    compressPlan,
    CompressRefused,
    localOffset,
    type CompressItem,
    type CompressPlan,
} from './format';

/*
 * The selection walked for Compress (docs/file-tools-design.md, feature (f)): every folder listed
 * (a level at a time, eight at once, a page at a time), each item after its folder, as the plan
 * takes them; each file's node (the version read is the one listed here), and what the zip is made
 * from for its signature, a folder with everything read inside it (`within`), so a zip holding one
 * Unverified file is Unverified. The caps are counted page by page, so a selection past them stops
 * at the page that passes them, and a closed dialog stops it between pages.
 *
 * Every row a listing returns must be the folder's own: the folder the server says it listed is
 * the one asked for, and each child is in that folder and its workspace. A listing that says
 * otherwise refuses the run (`listing-mismatch`): a row from anywhere else would put bytes the
 * person never chose into the zip.
 *
 * A file that can't be read here (it didn't open on this device, has no content yet, or its bytes
 * are missing from the store) refuses the run by its name: a zip quietly missing a file is worse
 * than no zip.
 */

export class Unreadable extends Error {
    constructor(readonly itemName: string) {
        super(itemName);
    }
}

export type Walked = {
    items: CompressItem[];
    /* Each item's node, by item. */
    nodes: DriveNode[];
    sources: ResultSource[];
    plan: CompressPlan;
};

const LISTINGS_AT_ONCE = 8;

function readable(node: DriveNode) {
    if (node.openError) return false;
    if (node.kind === 'folder') return true;
    if (!node.currentVersion || node.currentVersion.objectStatus === 'missing') return false;
    return contentSize(node) !== null;
}

function modifiedOf(node: DriveNode) {
    const millis = Date.parse(node.metadata?.modified ?? node.updatedAt);
    return Number.isFinite(millis) ? millis : null;
}

/* A page of a folder's listing: the folder the server says it listed, and its children opened. */
export type ListedPage = {
    folder: Pick<NodeView, 'id' | 'workspaceId'>;
    children: readonly DriveNode[];
};

/*
 * Each folder as the server lists it now, a page at a time, never a cached listing that may be
 * behind it (another device's new file would be quietly left out, a removed one kept).
 */
export function freshPages(folder: DriveNode, signal: AbortSignal): AsyncIterable<ListedPage> {
    return clientFor(folder.workspaceId).folderPages(folder, signal);
}

/* `signal`: the dialog closed; no page is asked for after it, and the walk rejects. */
export async function walkSelection(
    selected: readonly DriveNode[],
    pages: (folder: DriveNode, signal: AbortSignal) => AsyncIterable<ListedPage>,
    signal?: AbortSignal,
): Promise<Walked> {
    const items: CompressItem[] = [];
    const nodes: DriveNode[] = [];
    let files = 0;
    let folders = 0;
    let total = 0;
    // Counted as each page arrives, before anything is added: the caps stop the walk mid-listing.
    const count = (node: DriveNode) => {
        if (!readable(node)) throw new Unreadable(node.name);
        if (node.kind === 'folder') {
            if (++folders > COMPRESS_LIMITS.folders) throw new CompressRefused('too-many-folders');
        } else {
            if (++files > COMPRESS_LIMITS.files) throw new CompressRefused('too-many-files');
            total += contentSize(node)!;
            if (total > COMPRESS_LIMITS.inputBytes) throw new CompressRefused('too-large');
        }
        if (files + folders > COMPRESS_LIMITS.items) throw new CompressRefused('too-many-items');
    };
    const add = (node: DriveNode, parent: number | null, into: ResultSource[]) => {
        const folder = node.kind === 'folder';
        const modifiedMillis = modifiedOf(node);
        items.push({
            parent,
            name: node.name,
            folder,
            size: folder ? 0 : contentSize(node)!,
            modifiedMillis,
            offsetSeconds: modifiedMillis === null ? 0 : localOffset(modifiedMillis),
        });
        nodes.push(node);
        const source: ResultSource = folder
            ? { node, source: 'drive', within: [] }
            : { node, source: 'drive' };
        into.push(source);
        return { index: items.length - 1, source };
    };
    // Stops every listing of a batch when one of them refuses, as when the dialog closes.
    const stop = new AbortController();
    const closed = () => stop.abort(signal?.reason);
    signal?.addEventListener('abort', closed, { once: true });
    // A folder's children, every page checked against the folder asked for before any is counted.
    const listed = async (folder: DriveNode) => {
        const kept: DriveNode[] = [];
        for await (const page of pages(folder, stop.signal)) {
            stop.signal.throwIfAborted();
            if (page.folder.id !== folder.id || page.folder.workspaceId !== folder.workspaceId)
                throw new CompressRefused('listing-mismatch');
            for (const child of page.children) {
                if (child.parentId !== folder.id || child.workspaceId !== folder.workspaceId)
                    throw new CompressRefused('listing-mismatch');
            }
            for (const child of page.children) {
                if (child.trashedAt) continue;
                count(child);
                kept.push(child);
            }
        }
        return kept;
    };
    try {
        const sources: ResultSource[] = [];
        let level: { index: number; node: DriveNode; within: ResultSource[] }[] = [];
        for (const node of selected) count(node);
        for (const node of selected) {
            const { index, source } = add(node, null, sources);
            if (node.kind === 'folder')
                level.push({ index, node, within: source.within as ResultSource[] });
        }
        while (level.length) {
            const next: typeof level = [];
            for (let at = 0; at < level.length; at += LISTINGS_AT_ONCE) {
                stop.signal.throwIfAborted();
                const batch = level.slice(at, at + LISTINGS_AT_ONCE);
                const listings = await Promise.all(
                    batch.map((folder) =>
                        listed(folder.node).catch((error: unknown) => {
                            stop.abort(error);
                            throw error;
                        }),
                    ),
                );
                stop.signal.throwIfAborted();
                batch.forEach((folder, i) => {
                    for (const child of listings[i]!) {
                        const { index, source } = add(child, folder.index, folder.within);
                        if (child.kind === 'folder')
                            next.push({
                                index,
                                node: child,
                                within: source.within as ResultSource[],
                            });
                    }
                });
            }
            level = next;
        }
        return { items, nodes, sources, plan: compressPlan(items) };
    } finally {
        signal?.removeEventListener('abort', closed);
    }
}
