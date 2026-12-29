import { createFileRoute } from '@tanstack/react-router';
import { PhotosView } from '@/components/photos/photos-view';

const isId = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);

/* Every photo and video by when it was taken: this person's own, or their family's. */
export const Route = createFileRoute('/_authenticated/app/_drive/photos')({
    head: () => ({ meta: [{ title: 'Photos · HushOS' }] }),
    validateSearch: (
        search: Record<string, unknown>,
    ): { of?: 'family'; show?: 'albums'; album?: string; preview?: string } => {
        const family = search.of === 'family';
        return {
            ...(family && { of: 'family' as const }),
            // Albums are a family's: all of them, or the one that is open.
            ...(family && isId(search.album)
                ? { album: search.album }
                : family && search.show === 'albums' && { show: 'albums' as const }),
            // The photo open in the viewer, as on Home.
            ...(isId(search.preview) && { preview: search.preview }),
        };
    },
    component: PhotosView,
});
