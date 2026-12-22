import { queryOptions } from '@tanstack/react-query';
import { notificationSettings } from '@/lib/account/web-push';

/* The account's notification settings; null on a server with notifications off. */
export const notificationSettingsQueryOptions = (userId: string) =>
    queryOptions({
        queryKey: ['account', 'notifications', userId] as const,
        queryFn: () => notificationSettings(),
        staleTime: 60_000,
    });
