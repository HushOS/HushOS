import { createFileRoute, Navigate } from '@tanstack/react-router';

/* The family's folders at their old address: /app/family/folders now. */
export const Route = createFileRoute('/_authenticated/app/_drive/s/$groupId/')({
    component: () => <Navigate to="/app/family/folders" replace />,
});
