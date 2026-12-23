import { useQuery } from '@tanstack/react-query';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';

/* Whether this server shows Photos (PHOTOS_ENABLED); undefined until it has said. */
export function usePhotosOffered() {
    const { data } = useQuery({ ...capabilitiesQueryOptions, select: (c) => c.photos === true });
    return data;
}
