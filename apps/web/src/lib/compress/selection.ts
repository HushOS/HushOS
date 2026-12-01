import type { DriveNode } from '@hushos/drive/client';
import { contentSize } from '@hushos/drive/client';
import type { ResultSource } from '@hushos/drive/trust';
import type { QueryClient } from '@tanstack/react-query';
import { folderQueryOptions } from '@/lib/drive/drive';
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
 * (a level at a time, eight at once), each item after its folder, as the plan takes them; each file's
 * node (the version read is the one listed here), and what the zip is made from for its signature,
 * a folder with everything read inside it (`within`), so a zip holding one Unverified file is
 * Unverified. The caps are counted as the walk goes, so a selection past them stops early.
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

/*
 * Each folder as the server lists it now, never a cached listing that may be behind it (another
 * device's new file would be quietly left out, a removed one kept): the walk asks with no staleness.
 */
export function freshListing(queryClient: QueryClient) {
    return async (folder: DriveNode) =>
        (
            await queryClient.fetchQuery({
                ...folderQueryOptions(folder.id, folder.workspaceId),
                staleTime: 0,
            })
        ).children;
}

/* `signal`: the dialog closed; no listing is asked for after it, and the walk rejects. */
export async function walkSelection(
    selected: readonly DriveNode[],
    list: (folder: DriveNode) => Promise<readonly DriveNode[]>,
    signal?: AbortSignal,
): Promise<Walked> {
    const items: CompressItem[] = [];
    const nodes: DriveNode[] = [];
    let files = 0;
    let folders = 0;
    let total = 0;
    const add = (node: DriveNode, parent: number | null, into: ResultSource[]) => {
        if (!readable(node)) throw new Unreadable(node.name);
        const folder = node.kind === 'folder';
        const size = folder ? 0 : contentSize(node)!;
        if (folder && ++folders > COMPRESS_LIMITS.folders)
            throw new CompressRefused('too-many-folders');
        if (!folder) {
            if (++files > COMPRESS_LIMITS.files) throw new CompressRefused('too-many-files');
            total += size;
            if (total > COMPRESS_LIMITS.inputBytes) throw new CompressRefused('too-large');
        }
        const modifiedMillis = modifiedOf(node);
        items.push({
            parent,
            name: node.name,
            folder,
            size,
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
    const sources: ResultSource[] = [];
    let level: { index: number; node: DriveNode; within: ResultSource[] }[] = [];
    for (const node of selected) {
        const { index, source } = add(node, null, sources);
        if (node.kind === 'folder')
            level.push({ index, node, within: source.within as ResultSource[] });
    }
    while (level.length) {
        const next: typeof level = [];
        for (let at = 0; at < level.length; at += LISTINGS_AT_ONCE) {
            signal?.throwIfAborted();
            const batch = level.slice(at, at + LISTINGS_AT_ONCE);
            const listings = await Promise.all(batch.map((folder) => list(folder.node)));
            signal?.throwIfAborted();
            batch.forEach((folder, i) => {
                for (const child of listings[i]!) {
                    if (child.trashedAt) continue;
                    const { index, source } = add(child, folder.index, folder.within);
                    if (child.kind === 'folder')
                        next.push({ index, node: child, within: source.within as ResultSource[] });
                }
            });
        }
        level = next;
    }
    return { items, nodes, sources, plan: compressPlan(items) };
}
