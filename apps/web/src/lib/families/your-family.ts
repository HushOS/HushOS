import { useQuery } from '@tanstack/react-query';
import { useDeviceFamily } from '@/lib/families/device-family-state';
import {
    activeFamily,
    capabilitiesQueryOptions,
    familiesQueryOptions,
    useGroupsEnabled,
} from '@/lib/families/families-shell';
import { neverAnswered } from '@/lib/platform/no-answer';

/*
 * The account's family (one at most, docs/families-shared-pool.md 7.1). Someone in no family,
 * or only waiting to join, has none.
 */
export function useYourFamily(userId: string) {
    return useFamilyStanding(userId).family;
}

/*
 * The same, and how it is known: none is someone in no family only once the server said so
 * ('known'), not while it is asked ('waiting') or when it couldn't be ('failed'). `list`: how asking
 * the server went by itself, whatever this device kept.
 */
export function useFamilyStanding(userId: string) {
    const enabled = useGroupsEnabled();
    const capabilities = useQuery(capabilitiesQueryOptions);
    const families = useQuery({ ...familiesQueryOptions(userId), enabled });
    const device = useDeviceFamily(userId);
    if (capabilities.data?.groups === false)
        return { family: undefined, standing: 'known', list: 'read' } as const;
    // Until the server first says how the account stands: as this device kept it, and nothing that
    // takes a role. Never once it has refused to.
    const refused = !capabilities.data && !neverAnswered(capabilities);
    const unsaid = neverAnswered(families) && !refused;
    const kept =
        device && unsaid ? { id: device.groupId, name: device.family, roles: [] } : undefined;
    const family = families.data ? activeFamily(families.data) : kept;
    const failed = (capabilities.data ? families : capabilities).isError;
    const list = families.data ? 'read' : failed ? 'failed' : 'waiting';
    const standing = list === 'read' || kept ? 'known' : list;
    return { family, standing, list } as const;
}
