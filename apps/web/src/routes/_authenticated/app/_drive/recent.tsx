import { createFileRoute } from '@tanstack/react-router';
import { RecentFilesView } from '@/components/drive/home-view';

/* All recent files, from Home: the whole list, with tags to narrow it by. */
export const Route = createFileRoute('/_authenticated/app/_drive/recent')({
    head: () => ({ meta: [{ title: 'Recent files · HushOS' }] }),
    // The file open in the viewer, as on Home.
    validateSearch: (search: Record<string, unknown>): { preview?: string } =>
        typeof search.preview === 'string' && /^[0-9a-f-]{36}$/.test(search.preview)
            ? { preview: search.preview }
            : {},
    component: RecentFilesView,
});
