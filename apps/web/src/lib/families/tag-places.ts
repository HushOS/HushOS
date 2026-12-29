import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { driveKeys } from '@/lib/drive/drive';
import { tagKeys } from '@/lib/drive/tags';
import {
    activeFamily,
    capabilitiesQueryOptions,
    familiesQueryOptions,
    useFamilySync,
} from '@/lib/families/families';
import { followFamily, openArea } from '@/lib/families/spaces';
import { goesWhenRefused, unreadable } from '@/lib/platform/no-answer';

/*
 * Every place with a tag list of its own that this person can open here: My files, and each of
 * the family's folders whose key opened on this device (docs/folder-capabilities.md, Tags). The
 * Tags pages list and open them; a family folder's list is the family's, written only where this
 * device may write there. Loads the families layer, so only the Tags pages import it.
 */
export type TagPlace = {
    /* null for My files. */
    workspaceId: string | null;
    groupId: string | null;
    /* The family's name; null for My files. */
    family: string | null;
    /* "My files", or "<family> › <folder>". */
    label: string;
    writable: boolean;
    /* Its client is open here, so its list and its items can be read. */
    ready: boolean;
    /* Why it could not be opened, worded for the person. */
    error: Error | null;
};

export const MY_FILES_PLACE: TagPlace = {
    workspaceId: null,
    groupId: null,
    family: null,
    label: 'My files',
    writable: true,
    ready: true,
    error: null,
};

/* What the Tags pages know of the places: and, when the family's folders could not be looked up, why. */
export type TagPlaces = {
    places: TagPlace[];
    checking: boolean;
    /* The lookup of the family's folders failed: the places past My files are unknown, not absent. */
    error: Error | null;
    /* Asks again for whatever failed: the lookup, and any folder that did not open. */
    retry: () => void;
};

/* How often a shown tag page pulls each family folder's changes into its catalogue. */
const CATCH_UP_MS = 30_000;
/* How often it asks whether this person is still in the family (FamilySpaceScope's route 2 poll). */
const FAMILIES_POLL_MS = 30_000;

/* `only`: one family folder's page (a tag's), which opens that folder and follows no other. */
export function useTagPlaces(userId: string, only?: string): TagPlaces {
    const queryClient = useQueryClient();
    const capabilities = useQuery(capabilitiesQueryOptions);
    const groups = capabilities.data?.groups === true;
    // Read every so often, as a family's own pages read it: a removal (or the family ending)
    // takes its folders off this page without a reload.
    const families = useQuery({
        ...familiesQueryOptions(userId),
        enabled: groups,
        refetchInterval: FAMILIES_POLL_MS,
    });
    const family = groups ? activeFamily(families.data) : undefined;
    const sync = useFamilySync(userId, family?.id ?? '', family, { index: only === undefined });
    const result = family ? sync.data?.result : undefined;
    const unchecked = sync.data?.fromPass === true;
    const familyId = family?.id;
    const areas = useMemo(
        () =>
            result?.status === 'accepted'
                ? result.areas
                      .filter((area) => area.opened && area.view.root)
                      .sort((a, b) =>
                          (a.name ?? '').localeCompare(b.name ?? '', undefined, { numeric: true }),
                      )
                : [],
        [result],
    );

    // A family folder no longer listed (removed, left, the family ended, the folder deleted): its
    // cached tags go too, so nothing of it shows again before a fresh read.
    const listed = areas.map((state) => state.workspaceId).join(',');
    useEffect(() => {
        // Only once both the list of families and the family's own sync have answered.
        if (families.isPending || (family !== undefined && result === undefined)) return;
        const keep = new Set(listed ? listed.split(',') : []);
        queryClient.removeQueries({
            predicate: (query) => {
                const [drive, tags, place] = query.queryKey;
                return (
                    drive === 'drive' &&
                    tags === 'tags' &&
                    typeof place === 'string' &&
                    place !== 'mine' &&
                    !keep.has(place)
                );
            },
        });
    }, [listed, families.isPending, family, result, queryClient]);

    // As the family's own pages do: each folder's client follows the latest sync, and one the
    // server stopped listing (or a family gone from this device) goes, never read as My files.
    useEffect(() => {
        // What another check found, its own page's follow.
        if (familyId && result && !unchecked) followFamily(userId, familyId);
    }, [familyId, result, unchecked, userId]);

    const shown = only === undefined ? areas : areas.filter((state) => state.workspaceId === only);
    // Opened as a family folder's page opens it (the same query), catalogue and all.
    const opened = useQueries({
        queries: shown.map((state) => ({
            queryKey: [...driveKeys.all, 'space', state.workspaceId, 'open'],
            queryFn: () => openArea(userId, family!.id, state),
            staleTime: Infinity,
            ...goesWhenRefused,
            retry: false,
        })),
    });
    // The open stays fresh, and no folder page is following the folder's feed here: what others
    // added or tagged since reaches the catalogue (counts, a tag's files) on entry and while shown.
    useQueries({
        queries: shown.map((state, index) => ({
            queryKey: [...driveKeys.all, 'space', state.workspaceId, 'tag-catch-up'],
            queryFn: async () => {
                try {
                    await opened[index]!.data!.client.catchUp();
                } catch {
                    // A feed refused (access gone, or the folder deleted): ask the server whether
                    // this person is still in the family at once, not at the next poll.
                    void families.refetch();
                }
                // And the family's list itself: a tag another member added or put on a file.
                await queryClient.invalidateQueries({
                    queryKey: tagKeys.registry(state.workspaceId),
                });
                return Date.now();
            },
            enabled: opened[index]?.data !== undefined,
            staleTime: 0,
            refetchOnMount: 'always' as const,
            refetchInterval: CATCH_UP_MS,
            retry: false,
        })),
    });

    const places = [
        MY_FILES_PLACE,
        ...shown.map((state, index): TagPlace => ({
            workspaceId: state.workspaceId,
            groupId: family!.id,
            family: family!.name,
            label: `${family!.name} › ${state.name ?? 'Family folder'}`,
            writable: !unchecked && state.write === 'writable',
            ready: opened[index]?.data !== undefined,
            error: opened[index] && unreadable(opened[index]) ? opened[index].error : null,
        })),
    ];
    const checking =
        capabilities.isPending ||
        (groups && families.isPending) ||
        (family !== undefined && sync.isPending);
    // A lookup that failed is said, never read as "no family folders": Tags would list My files
    // alone, and a family tag's page would say its folder is gone. One that only got no answer
    // leaves the folders found before.
    const failed = [capabilities, ...(groups ? [families] : [])].find(unreadable);
    const error = failed?.error ?? (family && !result ? sync.error : null);
    const retry = () => {
        if (capabilities.isError) void capabilities.refetch();
        if (families.isError) void families.refetch();
        if (sync.isError) void sync.refetch();
        for (const at of opened) if (at.isError) void at.refetch();
    };
    return { places, checking, error, retry };
}
