import { createFileRoute, Outlet, useMatches } from '@tanstack/react-router';
import { cn } from 'cn';
import { SettingsPage } from '@/components/account/settings';
import { SettingsList, useSettingsSections } from '@/components/account/settings-list';
import { SettingsUp } from '@/components/account/settings-up';
import { PageHeader } from '@/components/shared/page-header';

/*
 * Settings: somewhere people come rarely and want to leave quickly. Its sections are short pages of
 * their own, with the list of them beside each. On a phone the list is a page too, and a section
 * opens from it, with its name in the top bar and the way back to the list before it.
 *
 * A row is its label, what it is now, and its action: no sentence under a title, none
 * beside a switch. What an action costs is said by the dialog it opens, and the security
 * caveats are on /security. What just happened is a toast, not a line that stays.
 */
export const Route = createFileRoute('/_authenticated/app/settings')({
    head: () => ({ meta: [{ title: 'Settings · HushOS' }] }),
    component: Settings,
});

/* The pages under Sign-in and security, by their names on a phone. */
const UNDER_SECURITY: Record<string, string> = {
    '/app/settings/security/recovery-phrase': 'Recovery phrase',
    '/app/settings/security/activity': 'Recent activity',
};

function Settings() {
    const { user } = Route.useRouteContext();
    // The page the router matched, not the address as typed: /app/settings/Devices is Devices too.
    const path = useMatches({
        select: (matches) => matches.at(-1)!.fullPath.replace(/\/$/, '') as string,
    });
    const sections = useSettingsSections(user.id);
    const section = sections.find((each) => path === each.to || path.startsWith(`${each.to}/`));
    // A phone's title is the page on screen; wider, the page is Settings and the list says which.
    const under = UNDER_SECURITY[path];
    const phoneTitle = under ?? section?.label;
    return (
        <SettingsPage className="pb-10">
            <PageHeader
                title="Settings"
                bar={phoneTitle === undefined}
                className={cn(phoneTitle !== undefined && 'max-md:hidden')}
            />
            {phoneTitle !== undefined && (
                <PageHeader
                    title={phoneTitle}
                    className="md:hidden"
                    back={
                        under ? (
                            <SettingsUp
                                to="/app/settings/security"
                                label="Back to Sign-in and security"
                            />
                        ) : (
                            <SettingsUp to="/app/settings" label="Back to Settings" />
                        )
                    }
                />
            )}
            {/*
             * The list stands beside the section where the pane has room for both, however much of
             * the window the sidebar takes; with less, it is a few lines of links above it.
             */}
            <div className="@container/settings px-5 sm:px-8">
                <div className="grid gap-x-8 gap-y-6 md:@[39rem]/settings:grid-cols-[12.5rem_minmax(0,1fr)] lg:gap-x-10">
                    <div
                        className={cn(
                            // Its tinted rows hang outside the column, as the sidebar's do.
                            'min-w-0 md:-ml-3 @[39rem]/settings:md:sticky @[39rem]/settings:md:top-7 @[39rem]/settings:md:self-start',
                            section && 'max-md:hidden',
                        )}
                    >
                        <SettingsList user={user} open={section?.to ?? null} />
                    </div>
                    <div className={cn('min-w-0', !section && 'max-md:hidden')}>
                        <Outlet />
                    </div>
                </div>
            </div>
        </SettingsPage>
    );
}
