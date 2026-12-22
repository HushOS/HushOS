import { createFileRoute } from '@tanstack/react-router';
import { ProfileSettings } from '@/components/account/profile-settings';

export const Route = createFileRoute('/_authenticated/app/settings/profile')({
    head: () => ({ meta: [{ title: 'Profile · HushOS' }] }),
    component: ProfileSettings,
});
