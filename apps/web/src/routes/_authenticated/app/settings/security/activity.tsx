import { createFileRoute } from '@tanstack/react-router';
import { SecurityActivity } from '@/components/account/security-activity';
import { SettingsUp } from '@/components/account/settings-up';

export const Route = createFileRoute('/_authenticated/app/settings/security/activity')({
    head: () => ({ meta: [{ title: 'Recent activity · HushOS' }] }),
    component: Activity,
});

/* What happened to the account's sign-in lately, newest first. */
function Activity() {
    return (
        <div className="flex flex-col gap-3">
            {/* On a phone both are in the top bar (settings/route.tsx). */}
            <div className="flex items-center gap-1 max-md:hidden">
                <SettingsUp to="/app/settings/security" label="Back to Sign-in and security" />
                <h2 className="text-lg font-bold tracking-[-0.01em]">Recent activity</h2>
            </div>
            <SecurityActivity />
        </div>
    );
}
