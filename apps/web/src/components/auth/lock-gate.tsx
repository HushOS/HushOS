import type { SessionUser } from '@hushos/auth/protocol';
import { IsRestoringProvider, useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { UnlockDevice } from '@/components/auth/unlock-device';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { authClient } from '@/lib/auth/auth-client';
import { useAuthView } from '@/lib/auth/auth-view';

/*
 * Whether this browser is unlocked for the account. `trying`: saved device access is tried before
 * anything is called locked, so a refresh never flashes the unlock form. A query, so the attempt is
 * made once per account, credential and lock, whoever asks, and its settling is the flag.
 */
export function useLock(user: SessionUser) {
    const unlocked = useAuthView((state) => state.unlockedUserId) === user.id;
    const restoring = useAuthView((state) => state.restoring);
    const lockRevision = useAuthView((state) => state.lockRevision);
    const restored = useQuery({
        queryKey: ['auth', 'restore', user.id, user.credentialVersion, lockRevision],
        queryFn: () =>
            authClient.restore(user, { validated: true }).then(
                () => true,
                () => false,
            ),
        staleTime: Infinity,
        retry: false,
    });
    return { unlocked, trying: !unlocked && (restoring || !restored.isFetched), lockRevision };
}

/*
 * Pages that need the account unlocked here and nothing of the drive. While saved access is tried
 * they stand as they do before an answer, and nothing beneath asks the server for anything: held by
 * the switch TanStack has for a cache still being restored, so no query can forget to wait. That is
 * once: from then on the locked screen stands whenever it is locked, whatever is tried behind it.
 */
export function WhileUnlocked({ user, children }: { user: SessionUser; children: ReactNode }) {
    const { unlocked, trying } = useLock(user);
    const [known, setKnown] = useState(!trying);
    if (!trying && !known) setKnown(true);
    if (!unlocked && known) return <LockedHere user={user} />;
    return <IsRestoringProvider value={!unlocked}>{children}</IsRestoringProvider>;
}

/* The one locked screen, in the middle of the page. */
export function LockedHere({
    user,
    signOutFailed = false,
}: {
    user: SessionUser;
    signOutFailed?: boolean;
}) {
    return (
        <Centered>
            <h1 className="text-[26px] leading-tight font-extrabold tracking-[-0.03em]">
                HushOS is locked here
            </h1>
            <p className="mt-1.5 text-[15px] text-muted-foreground">
                Enter your password to open your files on this browser.
            </p>
            {signOutFailed && <SignOutFailed />}
            <UnlockDevice user={user} className="mt-5 w-full" />
        </Centered>
    );
}

export function SignOutFailed() {
    return (
        <Alert variant="destructive" className="mt-5 text-left">
            <AlertDescription>
                Signing out didn’t finish. Check your connection, then try again.
            </AlertDescription>
        </Alert>
    );
}

export function Centered({ children }: { children: ReactNode }) {
    return (
        <div className="flex flex-1 items-center justify-center px-5 py-16 sm:px-8">
            <div className="flex w-full max-w-[380px] flex-col items-start">{children}</div>
        </div>
    );
}
