import { useQuery } from '@tanstack/react-query';
import { capabilitiesQueryOptions, familyKeys } from '@/lib/families/families-shell';
import { driveApi, visitorCapabilities } from '@/lib/drive/drive-api';
import { goesWhenRefused } from '@/lib/platform/no-answer';

/* Whether this server shows Photos (PHOTOS_ENABLED); undefined until it has said. */
export function usePhotosOffered() {
    const { data } = useQuery({ ...capabilitiesQueryOptions, select: (c) => c.photos === true });
    return data;
}

/* The same for the viewer, asked before a photo is open: its place never changes for it. A link's visitor asks without a session. */
export function usePhotosInViewer(visiting: boolean) {
    const { data } = useQuery({
        queryKey: visiting ? [...familyKeys.capabilities, 'visitor'] : familyKeys.capabilities,
        queryFn: visiting ? visitorCapabilities : () => driveApi.capabilities(),
        staleTime: 5 * 60_000,
        ...goesWhenRefused,
        select: (c) => c.photos === true,
    });
    return data === true;
}
