import { createFileRoute, Navigate } from '@tanstack/react-router';

/* The recovery phrase's old address. */
export const Route = createFileRoute('/_authenticated/app/recovery-key')({
    head: () => ({ meta: [{ title: 'Recovery phrase · HushOS' }] }),
    component: () => <Navigate to="/app/settings/security/recovery-phrase" replace />,
});
