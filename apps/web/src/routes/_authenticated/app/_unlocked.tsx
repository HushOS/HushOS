import { createFileRoute, Outlet } from '@tanstack/react-router';
import { WhileUnlocked } from '@/components/auth/lock-gate';

/*
 * Pages that need nothing of the drive, so they never wait for it, and that a locked browser shows
 * nothing of. What they read goes from the cache with a lock (`forgetAffiliates`).
 */
export const Route = createFileRoute('/_authenticated/app/_unlocked')({
    component: UnlockedLayout,
});

function UnlockedLayout() {
    const { user } = Route.useRouteContext();
    return (
        <WhileUnlocked user={user}>
            <Outlet />
        </WhileUnlocked>
    );
}
