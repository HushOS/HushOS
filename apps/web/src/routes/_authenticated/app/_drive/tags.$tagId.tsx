import { createFileRoute } from '@tanstack/react-router';
import { TagView } from '@/components/drive/tags/tag-view';

export const Route = createFileRoute('/_authenticated/app/_drive/tags/$tagId')({
    head: () => ({ meta: [{ title: 'Tag · HushOS' }] }),
    // A family folder's tag: the workspace whose list it is in (a tag of My files has none).
    validateSearch: (search: Record<string, unknown>): { in?: string } =>
        typeof search.in === 'string' && /^[0-9a-f-]{36}$/.test(search.in) ? { in: search.in } : {},
    component: DriveTagPage,
});

function DriveTagPage() {
    const { tagId } = Route.useParams();
    const { in: workspaceId = null } = Route.useSearch();
    return <TagView key={`${workspaceId}:${tagId}`} tagId={tagId} workspaceId={workspaceId} />;
}
