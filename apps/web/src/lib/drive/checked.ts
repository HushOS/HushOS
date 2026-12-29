import {
    copySignatureForms,
    formToSignAgain,
    nameRow,
    RECORD_UNSURE,
    type ResultSource,
} from '@hushos/drive/trust';
import type { DriveNode } from '@hushos/drive/client';
import { clientFor } from '@/lib/drive/drive';

/*
 * What a copy, a move or a tool's result is signed by: what its sources check as now, not what
 * their rows last said (someone may have been removed, or replaced a key, since they were listed).
 * Each throws RECORD_UNSURE where the check can't run now, before anything is made: asking again is
 * cheap, and a re-sealed copy would keep the mark for good. The editors' Save as a copy is the one
 * that goes on without (lib/editor/text-save.ts), since what was typed there would be lost.
 */

/* How a copy of this one item is signed: not at all where one of its records can't be checked (formToSignAgain). */
export async function signedAs(node: DriveNode) {
    const integrity = await clientFor(node.workspaceId).checkToSign(node);
    formToSignAgain(integrity?.metadata, nameRow(node));
    if (node.currentVersion) formToSignAgain(integrity?.version, node.currentVersion);
    return copySignatureForms({ kind: node.kind, integrity }, 'drive');
}

const CHECKED_AT_ONCE = 500;

/* The same items, in the same order, each as it checks now. */
export async function checkedNodes(nodes: readonly DriveNode[]): Promise<DriveNode[]> {
    const checked = new Map<string, DriveNode['integrity']>();
    for (const workspaceId of new Set(nodes.map((node) => node.workspaceId))) {
        const own = nodes.filter((node) => node.workspaceId === workspaceId);
        for (let at = 0; at < own.length; at += CHECKED_AT_ONCE) {
            const some = own.slice(at, at + CHECKED_AT_ONCE);
            const now = await clientFor(workspaceId).checkNow(some);
            for (const { id } of some) {
                const integrity = now.get(id);
                if (!integrity) throw new Error(RECORD_UNSURE);
                checked.set(id, integrity);
            }
        }
    }
    return nodes.map((node) => ({ ...node, integrity: checked.get(node.id)! }));
}

/* The sources of a result made from folders and what is in them (`nodes`: every one of them, flat). */
export async function checkedSources(
    sources: readonly ResultSource[],
    nodes: readonly DriveNode[],
): Promise<ResultSource[]> {
    const now = await checkedNodes(nodes);
    const of = new Map<ResultSource['node'], DriveNode>(nodes.map((node, i) => [node, now[i]!]));
    const again = (each: readonly ResultSource[]): ResultSource[] =>
        each.map(({ node, source, within }) => {
            const checked = of.get(node);
            if (!checked) throw new Error('A result’s source is missing from what was checked.');
            return { node: checked, source, ...(within && { within: again(within) }) };
        });
    return again(sources);
}
