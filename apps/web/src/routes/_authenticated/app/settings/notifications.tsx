import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Navigate } from '@tanstack/react-router';
import { AccountNotifications } from '@/components/account/account-notifications';
import { notificationSettingsQueryOptions } from '@/lib/account/notification-settings';

export const Route = createFileRoute('/_authenticated/app/settings/notifications')({
    head: () => ({ meta: [{ title: 'Notifications · HushOS' }] }),
    component: Notifications,
});

function Notifications() {
    const { user } = Route.useRouteContext();
    const settings = useQuery(notificationSettingsQueryOptions(user.id));
    // A server with notifications off has nothing here, and the list doesn't name it.
    if (settings.data === null) return <Navigate to="/app/settings" replace />;
    return <AccountNotifications userId={user.id} />;
}
