import { createFileRoute, Navigate } from '@tanstack/react-router';

/* A family folder at its old address: /app/family/folders/<folder> now, a file open in it kept. */
export const Route = createFileRoute('/_authenticated/app/_drive/s/$groupId/f/$folderId')({
    validateSearch: (search: Record<string, unknown>): { preview?: string } =>
        typeof search.preview === 'string' && /^[0-9a-f-]{36}$/.test(search.preview)
            ? { preview: search.preview }
            : {},
    component: OldFolderAddress,
});

function OldFolderAddress() {
    const { folderId } = Route.useParams();
    const search = Route.useSearch();
    return (
        <Navigate
            to="/app/family/folders/$folderId"
            params={{ folderId }}
            search={search}
            replace
        />
    );
}
