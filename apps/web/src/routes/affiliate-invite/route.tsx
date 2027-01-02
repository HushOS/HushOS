import type { AffiliateInviteView } from '@hushos/billing/api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import { cn } from 'cn';
import { type ReactNode, useState } from 'react';
import { DialogField } from '@/components/account/settings';
import { AuthActions, AuthLayout, AuthNote, authLink } from '@/components/auth/auth-layout';
import { SignedInAs } from '@/components/auth/signed-in-as';
import { PendingLabel, Spinner } from '@/components/shared/motion';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button, buttonVariants } from '@/components/ui/button';
import { forgetMailedToken, useMailedToken } from '@/lib/auth/mailed-token';
import { rememberReturn } from '@/lib/auth/return-to';
import { sessionQueryOptions } from '@/lib/auth/session';
import { unsure } from '@/lib/billing/affiliate-people';
import { describeDiscount } from '@/lib/billing/growth';
import { growthApi } from '@/lib/billing/growth-api';
import { askIfAffiliate, nowAnAffiliate, useIsAffiliate } from '@/lib/billing/own-affiliate';
import { describeCommission } from '@/lib/billing/percent';
import { noAnswer } from '@/lib/platform/no-answer';
import { cue } from '@/lib/platform/sounds';

export const Route = createFileRoute('/affiliate-invite')({
    headers: () => ({
        'Cache-Control': 'private, no-store',
        Vary: 'Cookie',
        'Referrer-Policy': 'no-referrer',
    }),
    head: () => ({
        meta: [
            { title: 'Invitation · HushOS' },
            { name: 'robots', content: 'noindex' },
            { name: 'referrer', content: 'no-referrer' },
        ],
    }),
    component: InvitePage,
});

/*
 * An affiliate's mailed invitation, `/affiliate-invite#invite=<token>`, its token kept as a family's
 * is (routes/join/route.tsx). Who invites and what they offer is shown to the account it was sent to
 * and to nobody else; a no needs only the link. The yes sends back what was shown, so nobody accepts
 * terms they haven't seen.
 */

const KEPT = 'hushos.affiliate-invite';

function Page({
    title,
    ...rest
}: {
    title: string;
    description?: ReactNode;
    footer?: ReactNode;
    children?: ReactNode;
}) {
    return <AuthLayout title={title} art="EARN" {...rest} />;
}
const Opening = () => (
    <Page title="Opening your invitation">
        <Spinner className="size-5 text-primary" />
    </Page>
);

function InvitePage() {
    const token = useMailedToken(KEPT);
    const session = useQuery(sessionQueryOptions);
    // The one that was declined: another link opened in this tab is another invitation.
    const [declined, setDeclined] = useState<string | null>(null);
    // One answer at a time: while a yes or a no is on its way, the other can't be given.
    const [answering, setAnswering] = useState<Answer | null>(null);

    if (declined && (!token || token === declined))
        return <Page title="You declined this invitation" />;
    if (token === undefined || session.isPending) return <Opening />;
    if (!token)
        return (
            <Page
                title="This invitation link is incomplete"
                description="Open the link in the email again, or ask for a new invitation."
            />
        );
    const back = () => rememberReturn(`/affiliate-invite#invite=${token}`);
    const noThanks = (
        <NoThanks
            token={token}
            onDeclined={() => setDeclined(token)}
            answering={answering}
            setAnswering={setAnswering}
        />
    );
    if (!session.data)
        return (
            <Page
                title="You’re invited to earn with HushOS"
                description="Use the address this was sent to."
            >
                <AuthActions
                    action={
                        <Link to="/login" onClick={back} className={buttonVariants()}>
                            Sign in
                        </Link>
                    }
                >
                    <span>
                        New to HushOS?{' '}
                        <Link to="/register" onClick={back} className={authLink}>
                            Create an account
                        </Link>
                    </span>
                    {noThanks}
                </AuthActions>
            </Page>
        );
    const { name, email } = session.data;
    // Keyed by the token: another invitation opened in this tab starts afresh.
    return (
        <Invitation
            key={token}
            token={token}
            account={{ name, email }}
            answering={answering}
            setAnswering={setAnswering}
            noThanks={noThanks}
            signedInAs={<SignedInAs email={email} kept={KEPT} onSignOut={back} />}
        />
    );
}

type Answer = 'yes' | 'no';
type Answering = { answering: Answer | null; setAnswering: (answer: Answer | null) => void };

function Invitation({
    token,
    account,
    noThanks,
    signedInAs,
    ...answer
}: Answering & {
    token: string;
    account: { name: string; email: string };
    noThanks: ReactNode;
    signedInAs: ReactNode;
}) {
    const isAffiliate = useIsAffiliate();
    const opened = useQuery({
        queryKey: ['affiliate-invite', token, account.email],
        queryFn: () => growthApi.openInvite(token),
        staleTime: Infinity,
        retry: false,
    });
    if (opened.isPending) return <Opening />;
    if (!opened.data)
        return (
            <Page
                title="This invitation didn’t open"
                description={noAnswer(opened.error) ? 'No answer came back.' : unsure(opened.error)}
                footer={signedInAs}
            >
                <Button
                    variant="outline"
                    disabled={opened.isFetching}
                    onClick={() => void opened.refetch()}
                >
                    Try again
                </Button>
            </Page>
        );
    const invitation = opened.data;
    if (invitation.state === 'other-address')
        return (
            <Page
                title="This invitation is for another address"
                description="Sign in with the one it was sent to."
                footer={signedInAs}
            />
        );
    // Still open, and whoever sent it can't add people at the moment. Why isn't said.
    if (invitation.state === 'waiting')
        return (
            <Page
                title="This invitation can’t be accepted right now"
                description="Try again later."
                footer={signedInAs}
            >
                <AuthActions
                    action={
                        <Button
                            variant="outline"
                            disabled={opened.isFetching}
                            onClick={() => void opened.refetch()}
                        >
                            Try again
                        </Button>
                    }
                >
                    {noThanks}
                </AuthActions>
            </Page>
        );
    // Also one that was accepted, opened from the mail again.
    if (invitation.state !== 'open')
        return (
            <Page
                title="This invitation isn’t open any more"
                description={isAffiliate ? undefined : 'Ask for a new one.'}
                footer={signedInAs}
            >
                {isAffiliate && (
                    <Link to="/app/affiliate" className={buttonVariants()}>
                        Open your Affiliate page
                    </Link>
                )}
            </Page>
        );
    return (
        <Offer
            token={token}
            invitation={invitation}
            name={account.name}
            readAgain={() => opened.refetch()}
            noThanks={noThanks}
            signedInAs={signedInAs}
            {...answer}
        />
    );
}

function Offer({
    token,
    invitation: { from, terms, url },
    name: accountName,
    readAgain,
    noThanks,
    signedInAs,
    answering,
    setAnswering,
}: Answering & {
    token: string;
    invitation: Extract<AffiliateInviteView, { state: 'open' }>;
    name: string;
    readAgain: () => Promise<unknown>;
    noThanks: ReactNode;
    signedInAs: ReactNode;
}) {
    const router = useRouter();
    const queryClient = useQueryClient();
    const [name, setName] = useState(accountName);
    const accepting = answering === 'yes';
    const [refused, setRefused] = useState('');
    const facts: [string, ReactNode][] = [
        [
            'Your code',
            <span key="code" className="font-mono">
                {terms.code}
            </span>,
        ],
        [
            'Your link',
            <span key="url" className="font-mono">
                {url.replace(/^https?:\/\//, '')}
            </span>,
        ],
        // Without a discount at Polar, checkout takes nothing off.
        ...(terms.hasDiscount
            ? [['They get', describeDiscount(terms, 'their')] as [string, ReactNode]]
            : []),
        ['You earn', `${describeCommission(terms.commissionBps)} of what they pay, before tax`],
        ['You can add people', terms.mayBringIn ? 'Yes' : 'No'],
    ];
    async function accept() {
        if (!name.trim()) return setRefused('Enter a name.');
        setAnswering('yes');
        setRefused('');
        try {
            const { id } = await growthApi.acceptInvite({ token, name, shown: terms });
            forgetMailedToken(KEPT);
            await nowAnAffiliate(queryClient);
            cue('success');
            await router.navigate({ to: '/app/affiliate', search: { place: id }, replace: true });
        } catch (error) {
            cue('error');
            setRefused(unsure(error));
            if (noAnswer(error)) void askIfAffiliate(queryClient);
            // What was offered may be why, or it may be accepted after all.
            await readAgain();
        } finally {
            setAnswering(null);
        }
    }
    return (
        <Page title={`${from} invites you`} footer={signedInAs}>
            <form
                noValidate
                className="flex flex-col gap-5"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (!answering) void accept();
                }}
            >
                {refused && <AuthNote tone="danger">{refused}</AuthNote>}
                <DialogField
                    label="Name on your page"
                    value={name}
                    maxLength={100}
                    autoComplete="name"
                    onChange={(event) => {
                        setName(event.target.value);
                        setRefused('');
                    }}
                />
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2.5 text-sm">
                    {facts.map(([label, value]) => (
                        <div key={label} className="contents">
                            <dt className="text-muted-foreground">{label}</dt>
                            <dd className="wrap-anywhere">{value}</dd>
                        </div>
                    ))}
                </dl>
                <div className="flex flex-col gap-2 text-sm">
                    <p>
                        {from} and whoever is above see your name, code, commission and results.
                        Never your customers.
                    </p>
                    <p>
                        {from} can change your commission, pause you or remove you. HushOS pays you,
                        30 days after an order at the earliest.
                    </p>
                </div>
                <AuthActions
                    action={
                        <Button type="submit" disabled={answering !== null}>
                            <PendingLabel pending={accepting} idle="Accept" busy="Accepting" />
                        </Button>
                    }
                >
                    {noThanks}
                    <a
                        href="/terms#5a-invites-and-affiliates"
                        target="_blank"
                        rel="noreferrer"
                        className={authLink}
                    >
                        Terms for affiliates
                    </a>
                </AuthActions>
            </form>
        </Page>
    );
}

/* The no, by anybody who has the link. */
function NoThanks({
    token,
    onDeclined,
    answering,
    setAnswering,
}: Answering & { token: string; onDeclined: () => void }) {
    const [asked, setAsked] = useState(false);
    const sending = answering === 'no';
    const [failed, setFailed] = useState(false);
    async function decline() {
        setAnswering('no');
        setFailed(false);
        try {
            await growthApi.declineInvite(token);
            forgetMailedToken(KEPT);
            onDeclined();
        } catch {
            setFailed(true);
        } finally {
            setAnswering(null);
        }
    }
    return (
        <>
            <button
                type="button"
                className={cn(authLink, 'disabled:opacity-50')}
                disabled={answering !== null}
                onClick={() => setAsked(true)}
            >
                No thanks
            </button>
            <AlertDialog open={asked} onOpenChange={(next) => !sending && setAsked(next)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Decline this invitation?</AlertDialogTitle>
                        <AlertDialogDescription>
                            They can’t invite you again for a year.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    {failed && (
                        <p role="alert" className="text-[13px] text-destructive">
                            No answer came back. Try again.
                        </p>
                    )}
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={sending}>Not now</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={answering !== null}
                            onClick={() => void decline()}
                        >
                            <PendingLabel pending={sending} idle="Decline" busy="Declining" />
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}
