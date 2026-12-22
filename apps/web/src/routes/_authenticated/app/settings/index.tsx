import { createFileRoute } from '@tanstack/react-router';
import { ProfileSettings } from '@/components/account/profile-settings';

/* Settings itself: on a phone the list alone, wider the list with Profile beside it (./route.tsx). */
export const Route = createFileRoute('/_authenticated/app/settings/')({
    component: ProfileSettings,
});
