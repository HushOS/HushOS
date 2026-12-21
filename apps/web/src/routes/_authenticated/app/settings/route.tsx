import { createFileRoute, Outlet, useLocation } from '@tanstack/react-router';
import { cn } from 'cn';
import { SettingsPage } from '@/components/account/settings';
import { AboutLine, SettingsList, useSettingsSections } from '@/components/account/settings-list';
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

const PHRASE = '/app/settings/security/recovery-phrase';

function Settings() {
    const { user } = Route.useRouteContext();
    const path = useLocation({ select: (location) => location.pathname.replace(/\/$/, '') });
    const sections = useSettingsSections(user.id);
    const section = sections.find((each) => path === each.to || path.startsWith(`${each.to}/`));
    // A phone's title is the page on screen; wider, the page is Settings and the list says which.
    const phoneTitle = path === PHRASE ? 'Recovery phrase' : section?.label;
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
                        path === PHRASE ? (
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
            <div className="grid gap-x-8 px-5 sm:px-8 md:grid-cols-[12.5rem_minmax(0,1fr)] lg:gap-x-10">
                <div
                    className={cn(
                        // Its tinted rows hang outside the column, as the sidebar's do.
                        'flex min-w-0 flex-col gap-6 md:sticky md:top-7 md:-ml-3 md:self-start',
                        section && 'max-md:hidden',
                    )}
                >
                    <SettingsList user={user} open={section?.to ?? null} />
                    <AboutLine className="md:px-3" />
                </div>
                <div className={cn('min-w-0', !section && 'max-md:hidden')}>
                    <Outlet />
                </div>
            </div>
        </SettingsPage>
    );
}
