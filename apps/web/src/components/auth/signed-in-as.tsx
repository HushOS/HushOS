import { useRouter } from '@tanstack/react-router';
import { authLink } from '@/components/auth/auth-layout';
import { forgetMailedToken, type MailedToken } from '@/lib/auth/mailed-token';
import { forgetSession } from '@/lib/auth/session';
import { signOut } from '@/lib/auth/sign-out';

/* Under a mailed invitation: whose account is open, and the way to another one and back here. */
export function SignedInAs({
    email,
    kept,
    onSignOut,
}: {
    email: string;
    kept: MailedToken;
    /* Remembers this page, with its token. */
    onSignOut: () => void;
}) {
    const router = useRouter();
    async function switchAccount() {
        // The return saved after sign-out carries the token; the tab's own copy goes.
        forgetMailedToken(kept);
        try {
            await signOut();
        } finally {
            forgetSession(router.options.context.queryClient, false);
            // After sign-out, which drops any saved return: back here once signed in again.
            onSignOut();
            await router.navigate({ to: '/login' });
            router.options.context.queryClient.clear();
        }
    }
    return (
        <span>
            Signed in as {email}.{' '}
            <button type="button" className={authLink} onClick={() => void switchAccount()}>
                Use another account
            </button>
        </span>
    );
}
