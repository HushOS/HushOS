import { createFileRoute } from '@tanstack/react-router';
import { TagsView, type TagFilter } from '@/components/drive/tags/tags-view';

export const Route = createFileRoute('/_authenticated/app/_drive/tags/')({
    head: () => ({ meta: [{ title: 'Tags · HushOS' }] }),
    // The list's filter, kept in the address so Back from a tag's page comes back to it.
    validateSearch: (search: Record<string, unknown>): { place?: TagFilter } =>
        search.place === 'mine' || search.place === 'family' ? { place: search.place } : {},
    component: TagsPage,
});

function TagsPage() {
    const { place } = Route.useSearch();
    const navigate = Route.useNavigate();
    return (
        <TagsView
            filter={place}
            onFilter={(next) =>
                void navigate({ search: next ? { place: next } : {}, replace: true })
            }
        />
    );
}
