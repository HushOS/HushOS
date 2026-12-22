import type { SecurityEvent } from '@hushos/auth/api';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Setting, SettingsGroup } from '@/components/account/settings';
import { Button, buttonVariants } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { dayWords } from '@/lib/account/day-words';
import { securityEventsQueryOptions } from '@/lib/auth/two-step';
import { formatDay, formatTime } from '@/lib/drive/drive';

/*
 * The account's recent security activity: under two-step sign-in, the newest line alone; the rest,
 * each with its device and its minute, on a page of its own.
 */

const withMethod: Record<NonNullable<SecurityEvent['method']>, string> = {
    totp: 'an authenticator code',
    backup: 'a backup code',
    phrase: 'your recovery phrase',
    webauthn: 'a passkey or security key',
    device: 'another device',
};
export const deviceWords = { web: 'Browser', ios: 'iPhone or iPad', android: 'Android' } as const;

/* What happened, in the account's own words; a kind this page does not know is still listed. */
function eventWords(event: SecurityEvent) {
    const method = event.method ? withMethod[event.method] : null;
    switch (event.kind) {
        case 'sign-in':
            return method ? `Signed in with your password and ${method}` : 'Signed in';
        case 'step-failed':
            return method
                ? `Wrong answer to the second step, with ${method}`
                : 'Wrong answer to the second step';
        case 'totp-frozen':
            return 'Authenticator app paused after many wrong answers';
        case 'backup-code-used':
            return 'Backup code used';
        case 'phrase-used':
            return 'Recovery phrase used for the second step';
        case 'two-step-on':
            return 'Two-step sign-in turned on';
        case 'two-step-off':
            return 'Two-step sign-in turned off';
        // Said by the kind of method, so the line is right for a key too. An app's line covers
        // both an app added beside a key and one that replaced another.
        case 'method-added':
            return event.method === 'webauthn'
                ? 'Passkey or security key added'
                : event.method === 'totp'
                  ? 'Authenticator app added'
                  : event.method === 'device'
                    ? 'Approve on another device turned on'
                    : 'Second-step method added';
        case 'method-removed':
            return event.method === 'webauthn'
                ? 'Passkey or security key removed'
                : event.method === 'totp'
                  ? 'Authenticator app removed'
                  : event.method === 'device'
                    ? 'Approve on another device turned off'
                    : 'Second-step method removed';
        case 'default-changed':
            return event.method === 'webauthn'
                ? 'Default changed to passkey or security key'
                : event.method === 'totp'
                  ? 'Default changed to authenticator app'
                  : event.method === 'device'
                    ? 'Default changed to another device'
                    : 'Default changed';
        case 'key-counter':
            return 'A security key was refused: it may have been copied';
        case 'backup-codes-made':
            return 'New backup codes made';
        default:
            return 'Security change';
    }
}

/* The minute, as the emails carry it: "13 Nov, 14:08". */
const eventWhen = (iso: string) => `${formatDay(iso)}, ${formatTime(iso)}`;

/* The newest line, and the way to the rest. Nothing where there is none, or it can't be read. */
export function RecentActivity() {
    const events = useQuery(securityEventsQueryOptions);
    const newest = events.data?.[0];
    if (!newest) return null;
    return (
        <SettingsGroup outlined>
            <Setting
                label="Recent activity"
                data={{ 'data-recent-activity': '' }}
                action={
                    <Link
                        to="/app/settings/security/activity"
                        state={{ settingsUp: 1 }}
                        aria-label="See all recent activity"
                        className={buttonVariants({ variant: 'outline' })}
                    >
                        See all
                    </Link>
                }
            >
                <span className="text-muted-foreground">
                    {eventWords(newest)}, {dayWords(newest.createdAt)}
                </span>
            </Setting>
        </SettingsGroup>
    );
}

export function SecurityActivity() {
    const events = useQuery(securityEventsQueryOptions);
    if (events.isPending)
        return (
            <div className="flex flex-col gap-2 py-3" aria-busy="true">
                <Skeleton className="h-5 w-64" />
                <Skeleton className="h-4 w-40" />
            </div>
        );
    if (events.isError)
        return (
            <SettingsGroup outlined>
                <Setting
                    action={
                        <Button variant="outline" onClick={() => void events.refetch()}>
                            Try again
                        </Button>
                    }
                >
                    <span role="alert" className="text-destructive">
                        Recent activity couldn’t be loaded.
                    </span>
                </Setting>
            </SettingsGroup>
        );
    if (events.data.length === 0)
        return <p className="py-10 text-center text-muted-foreground">No recent activity</p>;
    return (
        <SettingsGroup outlined>
            <ul aria-label="Recent security activity" className="m-0 list-none p-0">
                {events.data.map((event) => (
                    <li key={event.id} data-setting className="flex min-w-0 flex-col gap-0.5 py-3">
                        <span className="text-[15px] wrap-anywhere">{eventWords(event)}</span>
                        <span className="text-[13px] text-muted-foreground">
                            {event.deviceKind ? `${deviceWords[event.deviceKind]} · ` : ''}
                            {eventWhen(event.createdAt)}
                        </span>
                    </li>
                ))}
            </ul>
        </SettingsGroup>
    );
}
