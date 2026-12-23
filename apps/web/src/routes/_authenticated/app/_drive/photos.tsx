import { createFileRoute } from '@tanstack/react-router';
import { PhotosView } from '@/components/photos/photos-view';

/* Every photo and video by when it was taken: this person's own, or their family's. */
export const Route = createFileRoute('/_authenticated/app/_drive/photos')({
    head: () => ({ meta: [{ title: 'Photos · HushOS' }] }),
    validateSearch: (search: Record<string, unknown>): { of?: 'family'; preview?: string } => ({
        ...(search.of === 'family' && { of: 'family' as const }),
        // The photo open in the viewer, as on Home.
        ...(typeof search.preview === 'string' &&
            /^[0-9a-f-]{36}$/.test(search.preview) && { preview: search.preview }),
    }),
    component: PhotosView,
});
