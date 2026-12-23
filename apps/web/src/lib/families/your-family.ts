import { useQuery } from '@tanstack/react-query';
import { useDeviceFamily } from '@/lib/families/device-family-state';
import {
    activeFamily,
    capabilitiesQueryOptions,
    familiesQueryOptions,
    useGroupsEnabled,
} from '@/lib/families/families-shell';

/*
 * The account's family (one at most, docs/families-shared-pool.md 7.1). Someone in no family,
 * or only waiting to join, has none.
 */
export function useYourFamily(userId: string) {
    const enabled = useGroupsEnabled();
    const served = useQuery(capabilitiesQueryOptions).data?.groups;
    const { data } = useQuery({ ...familiesQueryOptions(userId), enabled });
    const device = useDeviceFamily(userId);
    if (served === false) return undefined;
    if (data) return activeFamily(data);
    // Until the server lists it: as this device kept it, and nothing that takes a role.
    return device ? { id: device.groupId, name: device.family, roles: [] } : undefined;
}
