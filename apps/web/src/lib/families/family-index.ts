import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import type { FamiliesSync } from '@/lib/families/families';
import { familiesSyncAllKey } from '@/lib/families/families-keys';
import {
    activeFamily,
    capabilitiesQueryOptions,
    familiesQueryOptions,
} from '@/lib/families/families-shell';
import { familyIndexOf, watchFamilyIndex } from '@/lib/families/family-index-state';

/*
 * Whether what Home has of the family's folders is all there is: they open and are indexed in the
 * background after the family's check (lib/families/spaces.ts openForSearch), so until then no
 * rows says nothing. Waits only for a check or an indexing that is on its way for the family there is
 * now. Kept off the families layer, like the rest of what the shell reads of it.
 */
export type FamilyIndex =
    /* In no family, or the server serves none. */
    | 'none'
    /* Not checked or not indexed yet. */
    | 'pending'
    /* Every folder is in. */
    | 'whole'
    /* Something couldn't be checked, opened or indexed: what it holds is unknown. */
    | 'partial';

export function useFamilyIndex(userId: string): FamilyIndex {
    const queryClient = useQueryClient();
    const capabilities = useQuery(capabilitiesQueryOptions);
    const groups = capabilities.data?.groups === true;
    const families = useQuery({ ...familiesQueryOptions(userId), enabled: groups });
    const family = activeFamily(families.data);
    const familyId = family?.id;
    const entry = useSyncExternalStore(
        watchFamilyIndex,
        () => familyIndexOf(familyId),
        () => familyIndexOf(undefined),
    );
    // The app-wide pass the Drive runtime runs (drive-shell.tsx): read here, and asked for once more
    // when it ended before this list of families was read and accepted none of the one there is.
    const queryKey = familiesSyncAllKey(userId);
    const pass = useQuery<FamiliesSync>({ queryKey, enabled: false });
    const endedAt = Math.max(pass.dataUpdatedAt, pass.errorUpdatedAt);
    const missed =
        familyId !== undefined &&
        !entry.running &&
        pass.fetchStatus === 'idle' &&
        endedAt > 0 &&
        families.dataUpdatedAt > endedAt &&
        pass.data?.results.get(familyId)?.status !== 'accepted';
    useEffect(() => {
        if (missed) void queryClient.refetchQueries({ queryKey: familiesSyncAllKey(userId) });
    }, [missed, queryClient, userId]);

    if (capabilities.data && !groups) return 'none';
    const failed = groups ? families.isError : capabilities.isError;
    if (!families.data) return failed ? 'partial' : 'pending';
    if (!familyId) return 'none';
    if (entry.known) return entry.known;
    const running =
        entry.running ||
        missed ||
        pass.fetchStatus === 'fetching' ||
        // Not begun yet: the runtime starts it as Drive opens.
        (pass.fetchStatus === 'idle' && endedAt === 0);
    return running ? 'pending' : 'partial';
}
