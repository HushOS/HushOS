import { newWait, type ActWait } from '@hushos/drive/act-wait';
import {
    copySignatureForms,
    RECORD_UNSURE,
    refusals,
    refuseUntold,
    type ResultSource,
} from '@hushos/drive/trust';
import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { clientFor } from '@/lib/drive/drive';

/*
 * What a copy, a move or a tool's result is signed by: what its sources check as now, not what
 * their rows last said (someone may have been removed, or replaced a key, since they were listed).
 * Each throws RECORD_UNSURE where the check can't run now, before anything is made: asking again is
 * cheap, and a re-sealed copy would keep the mark for good. The same goes for one of its records in
 * version 2 that can't be told (formToSignAgain). The editors' Save as a copy is the one that goes on
 * without (lib/editor/text-save.ts), since what was typed there would be lost.
 *
 * What the server brings of records in version 2 is asked for and waited for as ActWait has it, one for everything an
 * act is about, and all of it is asked for before a verdict refuses anything (`refusals`).
 */

/* How a copy of this one item is signed. */
export async function signedAs(node: DriveNode, wait?: ActWait) {
    const integrity = await clientFor(node.workspaceId).checkToSign(node, wait);
    refuseUntold(node, integrity);
    return copySignatureForms({ kind: node.kind, integrity }, 'drive');
}

/*
 * Everything in version 2 of these and of all that is in them, checked before the first of them is made again
 * (checkAhead in packages/drive), each by the drive it is in. `wait`: for what is made of them then. `wanted` throws
 * once nobody wants it any more.
 */
export async function checkedAhead(nodes: readonly DriveNode[], wanted?: () => void) {
    const wait = newWait();
    const drives = new Map<string, Awaited<ReturnType<DriveClient['checkAhead']>>>();
    const untold = refusals();
    for (const id of new Set(nodes.map((node) => node.workspaceId))) {
        const own = nodes.filter((node) => node.workspaceId === id);
        await untold.of(async () => {
            drives.set(id, await clientFor(id).checkAhead(own, wait, wanted));
        });
    }
    untold.over();
    return {
        wait,
        items: [...drives.values()].reduce((sum, { items }) => sum + items, 0),
        /* What is in a folder of theirs: as it was listed for this, or listed now. */
        children: (folder: DriveNode) => drives.get(folder.workspaceId)!.children(folder),
    };
}

const CHECKED_AT_ONCE = 500;

/* The same items, in the same order, each as it checks now. */
export async function checkedNodes(nodes: readonly DriveNode[]): Promise<DriveNode[]> {
    const wait = newWait();
    const checked = new Map<string, DriveNode['integrity']>();
    const untold = refusals();
    for (const workspaceId of new Set(nodes.map((node) => node.workspaceId))) {
        const own = nodes.filter((node) => node.workspaceId === workspaceId);
        for (let at = 0; at < own.length; at += CHECKED_AT_ONCE) {
            const some = own.slice(at, at + CHECKED_AT_ONCE);
            const now = await clientFor(workspaceId).checkNow(some, wait);
            for (const node of some) {
                const integrity = now.get(node.id);
                if (!integrity) throw new Error(RECORD_UNSURE);
                await untold.of(() => refuseUntold(node, integrity));
                checked.set(node.id, integrity);
            }
        }
    }
    untold.over();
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
