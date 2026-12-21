import { useQuery } from '@tanstack/react-query';
import { createFileRoute, getRouteApi, Link } from '@tanstack/react-router';
import { useSyncExternalStore } from 'react';
import { Setting, SettingsGroup } from '@/components/account/settings';
import { CopyRowButton } from '@/components/shared/copy-button';
import { buttonVariants } from '@/components/ui/button';
import { helpContactQueryOptions } from '@/lib/site/social';

export const Route = createFileRoute('/_authenticated/app/settings/about')({
    head: () => ({ meta: [{ title: 'About · HushOS' }] }),
    component: About,
});

const root = getRouteApi('__root__');
const noSubscription = () => () => {};

/*
 * Which HushOS this is and which server it is on, so a person with accounts on two knows where
 * they are, then who to ask and what was agreed to. The version is a commit: its first seven
 * characters name it, and Copy gives the whole of it.
 */
function About() {
    const release = root.useLoaderData()?.release ?? null;
    const { data: contact } = useQuery(helpContactQueryOptions);
    // The server renders without a host; the browser fills it in after hydrating.
    const host = useSyncExternalStore(
        noSubscription,
        () => window.location.host,
        () => '',
    );
    return (
        <div className="flex flex-col gap-8">
            <SettingsGroup outlined>
                <Setting
                    label="Version"
                    action={release && <CopyRowButton value={release} label="version" />}
                >
                    {release ? (
                        <span className="font-mono text-sm">{release.slice(0, 7)}</span>
                    ) : (
                        <span className="text-muted-foreground">Unknown</span>
                    )}
                </Setting>
                <Setting
                    label="Server"
                    action={<CopyRowButton value={host} label="server address" />}
                >
                    <span className="font-mono text-sm wrap-anywhere">{host}</span>
                </Setting>
            </SettingsGroup>
            <SettingsGroup outlined>
                {contact && (
                    <Setting
                        label="Help"
                        action={
                            <a
                                href={`mailto:${contact}`}
                                aria-label="Email for help"
                                className={buttonVariants({ variant: 'outline' })}
                            >
                                Email
                            </a>
                        }
                    />
                )}
                <Setting
                    label="Privacy policy"
                    action={
                        <Link
                            to="/privacy"
                            target="_blank"
                            aria-label="Open the privacy policy"
                            className={buttonVariants({ variant: 'outline' })}
                        >
                            Open
                        </Link>
                    }
                />
                <Setting
                    label="Terms"
                    action={
                        <Link
                            to="/terms"
                            target="_blank"
                            aria-label="Open the terms"
                            className={buttonVariants({ variant: 'outline' })}
                        >
                            Open
                        </Link>
                    }
                />
            </SettingsGroup>
        </div>
    );
}
