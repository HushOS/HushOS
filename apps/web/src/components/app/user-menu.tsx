import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import {
    ChevronsUpDownIcon,
    CircleHelpIcon,
    GiftIcon,
    LockKeyholeIcon,
    LockKeyholeOpenIcon,
    LogOutIcon,
    PercentIcon,
    SettingsIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { useEffect, useState } from 'react';
import {
    onAccountDialog,
    openAccountDialog,
    type AccountDialog,
} from '@/components/app/account-dialog';
import { lockDevice, openDeviceDialog } from '@/components/account/device-control';
import { TextSwap } from '@/components/shared/motion';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
    AlertDialog,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useSidebar } from '@/components/ui/sidebar';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAuthView } from '@/lib/auth/auth-view';
import { helpContactQueryOptions } from '@/lib/site/social';
import { cue } from '@/lib/platform/sounds';
import { useIsAffiliate } from '@/lib/billing/own-affiliate';
import { leaveApp } from '@/lib/auth/sign-out';

/*
 * The account menu, opened from the sidebar's last row: who is signed in, Settings, Invite
 * friends, an affiliate's own page, Help, Lock and Sign out. Everything a person sets is in Settings.
 */
export function UserMenu({
    user,
    side = 'top',
    align = 'start',
    folded = false,
    className,
}: {
    user: { id: string; name: string; email: string };
    side?: 'top' | 'right';
    align?: 'start' | 'end';
    /* The sidebar folded to icons: the avatar alone, so its tooltip carries the name. */
    folded?: boolean;
    className?: string;
}) {
    const { data: contact } = useQuery(helpContactQueryOptions);
    const affiliate = useIsAffiliate();
    const unlocked = useAuthView((state) => state.unlockedUserId) === user.id;
    const restoring = useAuthView((state) => state.restoring);
    // On a phone this menu is inside the sidebar's sheet: a choice that opens a dialog closes the
    // sheet first, and the dialog is the page's (AccountDialogs), not the sheet's.
    const { setOpenMobile } = useSidebar();
    const ask = (which: AccountDialog) => {
        setOpenMobile(false);
        openAccountDialog(which);
    };
    return (
        <>
            <DropdownMenu>
                {/*
                 * The sidebar's last row, across its width: the avatar, the name (cut with an
                 * ellipsis when long; whole in the tooltip and in the button's name) and
                 * a chevron at the right edge. Folded to icons it is the avatar alone, centred.
                 */}
                <DropdownMenuTrigger
                    // The name it shows is in the name it answers to (WCAG 2.5.3), folded or not.
                    aria-label={`${user.name}, account menu`}
                    // Folded to the avatar, the name is nowhere else to be seen; open, it is beside it.
                    title={folded ? user.name : undefined}
                    className={cn(
                        'flex h-11 w-full min-w-0 shrink-0 cursor-pointer items-center gap-3 rounded-md px-3 text-left transition-colors outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring aria-expanded:bg-highlight rail:size-10 rail:justify-center rail:gap-0 rail:px-0',
                        className,
                    )}
                >
                    <PersonAvatar name={user.name} seed={user.id} size={28} />
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold rail:hidden">
                        {user.name}
                    </span>
                    <ChevronsUpDownIcon
                        aria-hidden="true"
                        className="size-4 shrink-0 text-muted-foreground rail:hidden"
                    />
                </DropdownMenuTrigger>
                <DropdownMenuContent side={side} align={align} sideOffset={6} className="w-66">
                    <DropdownMenuGroup>
                        <DropdownMenuLabel className="flex flex-col gap-0.5 px-2 py-2">
                            <span className="truncate text-sm font-semibold text-foreground">
                                {user.name}
                            </span>
                            <span className="truncate text-[13px] font-normal text-muted-foreground">
                                {user.email}
                            </span>
                        </DropdownMenuLabel>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                        <DropdownMenuItem render={<Link to="/app/settings" />}>
                            <SettingsIcon aria-hidden="true" /> Settings
                        </DropdownMenuItem>
                        <DropdownMenuItem render={<Link to="/app/referrals" />}>
                            <GiftIcon aria-hidden="true" /> Invite friends
                        </DropdownMenuItem>
                        {affiliate && (
                            <DropdownMenuItem render={<Link to="/app/affiliate" />}>
                                <PercentIcon aria-hidden="true" /> Affiliate
                            </DropdownMenuItem>
                        )}
                        {contact && (
                            <DropdownMenuItem
                                render={<a href={`mailto:${contact}`} aria-label="Help" />}
                            >
                                <CircleHelpIcon aria-hidden="true" /> Help
                            </DropdownMenuItem>
                        )}
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    {/* The device control owns the lock and unlock dialogs; this only opens them. */}
                    <DropdownMenuItem
                        disabled={restoring}
                        aria-label={unlocked ? 'Lock on this browser' : 'Unlock on this browser'}
                        onClick={() => {
                            setOpenMobile(false);
                            openDeviceDialog();
                        }}
                    >
                        {unlocked ? (
                            <LockKeyholeIcon aria-hidden="true" />
                        ) : (
                            <LockKeyholeOpenIcon aria-hidden="true" />
                        )}
                        {unlocked ? 'Lock' : 'Unlock'}
                    </DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" onClick={() => ask('sign-out')}>
                        <LogOutIcon aria-hidden="true" />
                        Sign out
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </>
    );
}

/*
 * The dialogs the account menu opens, mounted once by the app's layout and asked for from the
 * menu (account-dialog.ts). The menu's own place is the sidebar, which on a phone is a modal
 * sheet: a dialog mounted there would open inside the sheet and go when it closes.
 */
export function AccountDialogs({ user }: { user: { id: string } }) {
    const unlocked = useAuthView((state) => state.unlockedUserId) === user.id;
    const [open, setOpen] = useState<AccountDialog | null>(null);
    useEffect(() => onAccountDialog(setOpen), []);
    const close = (next: boolean) => !next && setOpen(null);
    return <SignOutDialog open={open === 'sign-out'} onOpenChange={close} unlocked={unlocked} />;
}

/* Sign out asks first, and offers the lighter choice: lock, which keeps the session. */
function SignOutDialog({
    open,
    onOpenChange,
    unlocked,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    unlocked: boolean;
}) {
    const router = useRouter();
    const [pending, setPending] = useState(false);
    const [failed, setFailed] = useState(false);
    async function signOut() {
        setPending(true);
        setFailed(false);
        try {
            // Busy here until the sign-in page replaces the app; the page behind holds still.
            await leaveApp(router);
        } catch {
            cue('error');
            setFailed(true);
            setPending(false);
        }
    }
    return (
        <AlertDialog
            open={open}
            onOpenChange={(next) => {
                if (pending) return;
                if (!next) setFailed(false);
                onOpenChange(next);
            }}
        >
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Sign out of HushOS?</AlertDialogTitle>
                    <AlertDialogDescription>
                        You’ll need your email and password to get back in.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                {failed && (
                    <Alert variant="destructive">
                        <AlertDescription>
                            Locked, but not signed out. Check your connection and try again.
                        </AlertDescription>
                    </Alert>
                )}
                <AlertDialogFooter>
                    <Button variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
                        Cancel
                    </Button>
                    {unlocked && (
                        <Button
                            variant="outline"
                            disabled={pending}
                            onClick={() => {
                                onOpenChange(false);
                                void lockDevice();
                            }}
                        >
                            <LockKeyholeIcon aria-hidden="true" />
                            Lock instead
                        </Button>
                    )}
                    <Button variant="destructive" disabled={pending} onClick={() => void signOut()}>
                        <TextSwap>
                            {pending ? 'Signing out…' : failed ? 'Try again' : 'Sign out'}
                        </TextSwap>
                    </Button>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}
