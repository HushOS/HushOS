import type { TrashItem } from '@hushos/drive/client';
import { beginTrash, driveKeys } from '@/lib/drive/drive';
import { folderCapabilities } from '@/lib/drive/folder-capabilities';
import { FOLDER_GONE } from '@/lib/drive/space-registry';
import { FAMILY_TRASH_WORDS, type TrashListing, type TrashPlace } from '@/lib/drive/trash-place';
import { standingFolder } from '@/lib/families/families-keys';
import { openArea, useFamilySpace, type FamilySpace } from '@/lib/families/spaces';

/* Every family folders' Trash kept in the query cache: dropped once this person is in no family. */
export const familyTrashKey = [...driveKeys.trash, 'family'] as const;

/*
 * The family folders' Trash, every folder's together, newest first, and whether a folder this
 * device couldn't open was left out. Every folder and whether it opened here are part of the key,
 * so the list is read again when one opens, or when a folder this device can't open is added (else
 * a stale "nothing left out" would call the Trash empty).
 */
function familyTrashQuery(space: FamilySpace): TrashPlace['query'] {
    const areas = space.areas
        .map((state) => `${state.workspaceId}:${state.opened && state.view.root ? 1 : 0}`)
        .sort();
    return {
        queryKey: [...familyTrashKey, space.groupId, ...areas],
        queryFn: async (): Promise<TrashListing> => {
            const items: TrashItem[] = [];
            let unopened = false;
            // A folder let go of while this read runs (the family left or closed, the folder
            // deleted) is never opened again by it, and nothing read of any of them is kept.
            const stillHere = () => {
                for (const { workspaceId } of space.areas)
                    if (!standingFolder(space.groupId, workspaceId)) throw new Error(FOLDER_GONE);
            };
            for (const state of space.areas) {
                if (!state.opened || !state.view.root) {
                    unopened = true;
                    continue;
                }
                stillHere();
                const { client } = await openArea(space.userId, space.groupId, state);
                items.push(...(await client.listTrash()));
            }
            stillHere();
            // By time, never as text: the API client can hand it back as a Date.
            const at = (item: TrashItem) =>
                item.node.trashedAt ? new Date(item.node.trashedAt).getTime() : 0;
            return { items: items.sort((a, b) => at(b) - at(a)), unopened };
        },
        staleTime: 15_000,
        retry: 1,
    };
}

/*
 * The family folders' Trash as a place of the one Trash view (components/drive/trash-view.tsx,
 * docs/families-shared-pool.md 7.1), inside the family's space. Anyone in the family may restore;
 * a manager may delete anything, anyone else what is theirs alone (packages/db/src/deletes.ts). Both
 * only where this device may write in that folder.
 */
export function useFamilyTrash(): TrashPlace {
    return familyTrash(useFamilySpace());
}
export function familyTrash(space: FamilySpace): TrashPlace {
    const areaOf = (item: TrashItem) =>
        space.areas.find((area) => area.workspaceId === item.node.workspaceId);
    return {
        kind: 'family',
        query: familyTrashQuery(space),
        refused: (item) => {
            const write = areaOf(item)?.write;
            const may = folderCapabilities({
                kind: 'family',
                writable: write === 'writable',
                // Neither adds under the folder's key where it is, so a key change on its way holds
                // neither up; putting an item in the top folder does, and is checked as it is sent.
                waiting: false,
                // Restore asks nothing of the sharing setting.
                mayShare: false,
            }).restore;
            return may ? null : write === 'keys-changed' ? 'keys-changed' : 'read-only';
        },
        top: (item) => ({
            id: areaOf(item)?.view.root?.id ?? '',
            name: areaOf(item)?.name ?? 'Family folder',
        }),
        begin: () => beginTrash(space.groupId),
        empty: async (run, going, onGone, told) => {
            let gone = 0;
            const result = await run.purge(going, (keys) => onGone((gone += keys.length)), told);
            return { gone: result.gone.length, error: result.error };
        },
        words: FAMILY_TRASH_WORDS,
    };
}
