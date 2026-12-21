import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { cn } from 'cn';
import {
    BellIcon,
    ChevronRightIcon,
    CircleHelpIcon,
    GiftIcon,
    HardDriveIcon,
    LockKeyholeIcon,
    LockKeyholeOpenIcon,
    LogOutIcon,
    MonitorSmartphoneIcon,
    ShieldIcon,
    SunIcon,
    UserIcon,
} from 'lucide-react';
import { useSyncExternalStore, type ReactNode } from 'react';
import { devicesQueryOptions } from '@/components/account/account-devices';
import { openDeviceDialog } from '@/components/account/device-control';
import { openAccountDialog } from '@/components/app/account-dialog';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { useIsMobile } from '@/hooks/use-mobile';
import { notificationSettingsQueryOptions } from '@/lib/account/notification-settings';
import type { SettingsPath } from '@/lib/account/settings-address';
import { useAuthView } from '@/lib/auth/auth-view';
import { twoStepQueryOptions } from '@/lib/auth/two-step';
import {
    formatQuota,
    formatSpace,
    storageQueryOptions,
    useBillingEnabled,
} from '@/lib/billing/queries';
import { helpContactQueryOptions } from '@/lib/site/social';

/*
 * Settings' sections. From a tablet up they are a plain list beside the section that is open; on a
 * phone they are a page of their own, in groups as on iOS, each row with what it is now, and under
 * them what the menu under the name holds: Invite friends, Help, Lock and Sign out.
 */
type Section = { to: SettingsPath; label: string; icon: typeof UserIcon };

export function useSettingsSections(userId: string) {
    const billing = useBillingEnabled();
    // Hidden on a server with notifications off; there while that isn't known yet.
    const notifications = useQuery(notificationSettingsQueryOptions(userId)).data !== null;
    const sections: Section[] = [
        { to: '/app/settings/profile', label: 'Profile', icon: UserIcon },
        { to: '/app/settings/security', label: 'Sign-in and security', icon: ShieldIcon },
        { to: '/app/settings/devices', label: 'Devices', icon: MonitorSmartphoneIcon },
        ...(notifications
            ? [
                  {
                      to: '/app/settings/notifications',
                      label: 'Notifications',
                      icon: BellIcon,
                  } as const,
              ]
            : []),
        { to: '/app/settings/appearance', label: 'Appearance', icon: SunIcon },
        {
            to: '/app/settings/storage',
            label: billing ? 'Plan and storage' : 'Storage',
            icon: HardDriveIcon,
        },
    ];
    return sections;
}

const ROW =
    'flex min-w-0 cursor-pointer items-center gap-3 text-left text-[15px] outline-none hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring';
/* A phone's row: tall, across the card, with a hairline over every one but the first. */
const PHONE_ROW = 'max-md:min-h-13 max-md:w-full max-md:px-4 max-md:py-2';
const PHONE_CARD =
    'max-md:overflow-hidden max-md:rounded-xl max-md:border max-md:border-rule max-md:[&>li+li]:border-t max-md:[&>li+li]:border-rule';

function Value({ children }: { children: ReactNode }) {
    return (
        <span className="ml-auto truncate pl-3 text-sm text-muted-foreground tabular-nums md:hidden">
            {children}
        </span>
    );
}
const Onward = () => (
    <ChevronRightIcon
        aria-hidden="true"
        className="size-4 shrink-0 text-muted-foreground md:hidden"
    />
);

export function SettingsList({
    user,
    open,
}: {
    user: { id: string; name: string; email: string };
    /* The section on screen; null on Settings itself, which a phone shows as the list. */
    open: SettingsPath | null;
}) {
    const phoneList = useIsMobile() && open === null;
    const [profile, ...rest] = useSettingsSections(user.id);
    // On a wide window Settings itself shows Profile, beside the list.
    const current = open ?? (phoneList ? null : profile!.to);
    const link = (section: Section, children: ReactNode) => {
        const active = section.to === current;
        return (
            <Link
                to={section.to}
                // One step under the list, so Back in the section's bar comes back to it.
                state={{ settingsUp: open === null ? 1 : undefined }}
                activeOptions={{ exact: true }}
                aria-current={active ? 'page' : undefined}
                data-settings-section={section.label}
                className={cn(
                    ROW,
                    PHONE_ROW,
                    'md:h-10 md:rounded-md md:px-3 md:pointer-coarse:h-11',
                    active && 'md:bg-accent md:font-semibold md:text-accent-foreground',
                )}
            >
                {children}
            </Link>
        );
    };
    return (
        <nav aria-label="Settings" className="flex min-w-0 flex-col max-md:gap-5">
            <ul className={cn('m-0 flex list-none flex-col p-0', PHONE_CARD)}>
                <li>
                    {link(
                        profile!,
                        <>
                            <UserIcon
                                aria-hidden="true"
                                className="size-[18px] shrink-0 max-md:hidden"
                            />
                            <span className="max-md:sr-only">Profile</span>
                            {phoneList && (
                                <>
                                    <PersonAvatar name={user.name} seed={user.id} size={40} />
                                    <span className="flex min-w-0 flex-1 flex-col py-1">
                                        <span className="truncate font-semibold">{user.name}</span>
                                        <span className="truncate text-sm text-muted-foreground">
                                            {user.email}
                                        </span>
                                    </span>
                                </>
                            )}
                            <Onward />
                        </>,
                    )}
                </li>
            </ul>
            <ul className={cn('m-0 flex list-none flex-col p-0 md:mt-0.5 md:gap-0.5', PHONE_CARD)}>
                {rest.map((section) => (
                    <li key={section.to}>
                        {link(
                            section,
                            <>
                                <section.icon
                                    aria-hidden="true"
                                    className="size-[18px] shrink-0 max-md:text-muted-foreground"
                                />
                                <span className="max-md:shrink-0">{section.label}</span>
                                {phoneList && <Now path={section.to} />}
                                <Onward />
                            </>,
                        )}
                    </li>
                ))}
            </ul>
            {phoneList && <PhoneExtras userId={user.id} />}
        </nav>
    );
}

/* What a section is now, on its row of the phone's list. */
function Now({ path }: { path: SettingsPath }) {
    if (path === '/app/settings/security') return <TwoStepNow />;
    if (path === '/app/settings/devices') return <DevicesNow />;
    if (path === '/app/settings/storage') return <StorageNow />;
    return <span className="ml-auto" />;
}
function TwoStepNow() {
    const { data } = useQuery(twoStepQueryOptions);
    return <Value>{data ? `Two-step ${data.on ? 'on' : 'off'}` : ''}</Value>;
}
function DevicesNow() {
    const { data } = useQuery(devicesQueryOptions);
    return <Value>{data?.devices.length ?? ''}</Value>;
}
function StorageNow() {
    const { data } = useQuery(storageQueryOptions);
    return (
        <Value>
            {data ? `${formatSpace(data.usedBytes)} of ${formatQuota(data.quotaBytes)}` : ''}
        </Value>
    );
}

/* What the menu under the name holds beside Settings, at the foot of the phone's list. */
function PhoneExtras({ userId }: { userId: string }) {
    const { data: contact } = useQuery(helpContactQueryOptions);
    const unlocked = useAuthView((state) => state.unlockedUserId) === userId;
    const restoring = useAuthView((state) => state.restoring);
    const icon = 'size-[18px] shrink-0 text-muted-foreground';
    const list = cn('m-0 flex list-none flex-col p-0', PHONE_CARD);
    return (
        <>
            <ul className={list}>
                <li>
                    <Link to="/app/referrals" className={cn(ROW, PHONE_ROW)}>
                        <GiftIcon aria-hidden="true" className={icon} />
                        Invite friends
                        <span className="ml-auto" />
                        <Onward />
                    </Link>
                </li>
                {contact && (
                    <li>
                        <a
                            href={`mailto:${contact}`}
                            aria-label="Help"
                            className={cn(ROW, PHONE_ROW)}
                        >
                            <CircleHelpIcon aria-hidden="true" className={icon} />
                            Help
                        </a>
                    </li>
                )}
            </ul>
            <ul className={list}>
                <li>
                    <button
                        type="button"
                        disabled={restoring}
                        aria-label={unlocked ? 'Lock on this browser' : 'Unlock on this browser'}
                        onClick={openDeviceDialog}
                        className={cn(ROW, PHONE_ROW, 'disabled:opacity-50')}
                    >
                        {unlocked ? (
                            <LockKeyholeIcon aria-hidden="true" className={icon} />
                        ) : (
                            <LockKeyholeOpenIcon aria-hidden="true" className={icon} />
                        )}
                        {unlocked ? 'Lock' : 'Unlock'}
                    </button>
                </li>
                <li>
                    <button
                        type="button"
                        onClick={() => openAccountDialog('sign-out')}
                        className={cn(ROW, PHONE_ROW, 'text-destructive')}
                    >
                        <LogOutIcon aria-hidden="true" className="size-[18px] shrink-0" />
                        Sign out
                    </button>
                </li>
            </ul>
        </>
    );
}

const root = getRouteApi('__root__');
const noSubscription = () => () => {};

/*
 * The foot of the list: which HushOS this is, and on a self-hosted one, which server, so a
 * person with accounts on two knows where they are.
 */
export function AboutLine({ className }: { className?: string }) {
    const release = root.useLoaderData()?.release ?? null;
    const selfHosted = !useBillingEnabled();
    // The server renders without a host; the browser fills it in after hydrating.
    const host = useSyncExternalStore(
        noSubscription,
        () => window.location.host,
        () => '',
    );
    const parts = [
        release ? `HushOS ${release.slice(0, 7)}` : 'HushOS',
        selfHosted && host ? `Server ${host}` : null,
    ].filter(Boolean);
    return (
        <p className={cn('font-mono text-xs text-muted-foreground wrap-anywhere', className)}>
            {parts.join(' · ')}
        </p>
    );
}
