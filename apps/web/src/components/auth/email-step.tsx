import type { SignupIntent } from '@hushos/auth/protocol';
import type { Catalogue, FamilyPlan } from '@hushos/billing/api';
import { familyPlaces, planTierName } from '@hushos/billing/protocol';
import { revalidateLogic, useForm } from '@tanstack/react-form';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { z } from 'zod';
import { AuthInput } from '@/components/auth/auth-input';
import {
    AuthActions,
    AuthFields,
    AuthLayout,
    AuthNote,
    authLink,
} from '@/components/auth/auth-layout';
import { InviteCode, useInviteCode, type LinkInvite } from '@/components/auth/invite-code';
import { familyCost } from '@/components/site/pricing/fit-answer';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth/auth-client';
import { authError, emailValue } from '@/lib/platform/form';
import { pickCurrency, type LocaleHint } from '@/lib/billing/currency';
import { familySignupCurrency } from '@/lib/families/family-signup';
import {
    currenciesOf,
    familyPrice,
    familyTierName,
    priceOf,
    yearlyPrice,
    yearsByMonth,
} from '@/lib/billing/plans';
import {
    catalogueQueryOptions,
    formatMoney,
    formatQuota,
    localeHintQueryOptions,
} from '@/lib/billing/queries';
import {
    askingAgain,
    readSent,
    rememberSent,
    type Sent,
    sentIn,
    subscribeSent,
} from '@/lib/auth/link-sent';
import { useTypedEarly } from '@/lib/auth/typed-early';
import { cue } from '@/lib/platform/sounds';

/*
 * The first step of signing up and of resetting a password: an email address,
 * and an email sent to it: a code and a link to sign up (code-step.tsx), a link
 * alone to reset. The address is kept for this tab only, so the next page can
 * name it and send another; it never goes in the URL, and it goes once the
 * email is used or someone signs out (lib/auth/link-sent.ts).
 */

/* What this tab last sent for `purpose`: null on the server, and where nothing is kept. */
export function useSent(purpose: Sent['purpose']): Sent | null {
    return sentIn(
        useSyncExternalStore(subscribeSent, readSent, () => null),
        purpose,
    );
}

export function EmailStep({
    purpose,
    intent,
    invite = null,
}: {
    purpose: 'register' | 'recover';
    /* The plan picked on Pricing. */
    intent?: SignupIntent;
    /* What an invite link brought. */
    invite?: LinkInvite | null;
}) {
    const router = useRouter();
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const register = purpose === 'register';
    const code = useInviteCode(invite, intent?.plan);
    const form = useForm({
        defaultValues: { email: '' },
        validationLogic: revalidateLogic(),
        validators: {
            onDynamic: z.object({ email: emailValue }),
        },
        onSubmit: async ({ value }) => {
            setError('');
            setPending(true);
            try {
                // Known before the email goes out, so a typo is caught here and not discovered as
                // missing space after the account exists.
                const referral = register ? await code.settle() : undefined;
                if (referral === null) return;
                const signup = referral ? { ...intent, referral, source: 'referral' } : intent;
                const email = value.email.trim();
                const { handle } = await authClient.requestEmail(email, purpose, signup);
                rememberSent({ email, purpose, intent: signup, handle });
                // Kept, and busy, until the next page replaces the form.
                cue('success');
                await router.navigate({
                    to: purpose === 'register' ? '/register/check-email' : '/recover/check-email',
                });
            } catch (cause) {
                cue('error');
                setError(authError(cause));
            } finally {
                setPending(false);
            }
        },
    });
    const early = useTypedEarly(({ name, value }) => {
        if (name === 'email') form.setFieldValue(name, value);
    });
    return (
        <AuthLayout
            step={register ? 1 : undefined}
            title={register ? 'Create your account' : 'Reset your password'}
            art={register ? 'START' : 'RESET'}
            description={
                register
                    ? 'We’ll email you a code.'
                    : 'You’ll need your recovery kit, or the 24 words on it. We’ll email you a link to start.'
            }
            footer={
                register ? (
                    <>
                        Already have an account?{' '}
                        <Link to="/login" className={authLink}>
                            Sign in
                        </Link>
                    </>
                ) : (
                    <>
                        Remembered it?{' '}
                        <Link to="/login" className={authLink}>
                            Sign in
                        </Link>
                    </>
                )
            }
        >
            {register && intent?.plan && (
                <ChosenPlan id={intent.plan} currency={intent.currency} people={intent.people} />
            )}
            <form
                ref={early}
                method="post"
                onSubmit={(event) => {
                    event.preventDefault();
                    void form.handleSubmit();
                }}
                aria-busy={pending}
                noValidate
            >
                <AuthFields>
                    {error && <AuthNote tone="danger">{error}</AuthNote>}
                    <form.Field name="email">
                        {(field) => (
                            <AuthInput
                                label="Email"
                                id="email"
                                name={field.name}
                                type="email"
                                autoComplete="email"
                                placeholder="name@example.com"
                                value={field.state.value}
                                onChange={(event) => field.handleChange(event.target.value)}
                                onBlur={field.handleBlur}
                                errors={field.state.meta.errors}
                                disabled={pending}
                                required
                                maxLength={254}
                            />
                        )}
                    </form.Field>
                    {register && <InviteCode invite={code} disabled={pending} />}
                    <AuthActions
                        action={
                            <Button ref={code.submit} size="lg" type="submit" disabled={pending}>
                                {pending ? 'Sending…' : register ? 'Continue' : 'Send link'}
                            </Button>
                        }
                    />
                    {register && (
                        <p className="text-[13px] text-muted-foreground">
                            By continuing you agree to the{' '}
                            <Link to="/terms" target="_blank" className={policyLink}>
                                Terms
                            </Link>{' '}
                            and{' '}
                            <Link to="/privacy" target="_blank" className={policyLink}>
                                Privacy Policy
                            </Link>
                            .
                        </p>
                    )}
                </AuthFields>
            </form>
        </AuthLayout>
    );
}

/* The inbox page, for an email whose link is the way on. */
export function CheckEmailStep({
    purpose,
    note = '',
}: {
    purpose: 'register' | 'recover';
    /* Why the link, when a code was asked for a moment ago. */
    note?: string;
}) {
    // Rendered on the server without storage; the address arrives once the page hydrates.
    const sent = useSent(purpose);
    const [resent, setResent] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    async function resend() {
        if (!sent) return;
        setPending(true);
        setError('');
        const keep = askingAgain(sent);
        try {
            const { handle } = await authClient.requestEmail(sent.email, sent.purpose, sent.intent);
            cue('success');
            setResent(true);
            // Codes are open again: the page that asked for the link becomes the one for the code.
            if (handle) keep({ ...sent, handle });
        } catch (cause) {
            cue('error');
            setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    return (
        <AuthLayout
            step={purpose === 'register' ? 2 : undefined}
            title="Check your inbox"
            art="MAIL"
            description={
                <>
                    We sent a link to{' '}
                    {sent ? (
                        <span className="font-semibold text-foreground">{sent.email}</span>
                    ) : (
                        'your email'
                    )}
                    . Open it to{' '}
                    {purpose === 'register'
                        ? 'carry on.'
                        : 'reset your password. It works once, for 30 minutes.'}
                </>
            }
        >
            {note && !resent && !error && <AuthNote tone="info">{note}</AuthNote>}
            {resent && sent && <AuthNote tone="success">New link sent to {sent.email}.</AuthNote>}
            {error && <AuthNote tone="danger">{error}</AuthNote>}
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <Link to={purpose === 'register' ? '/register' : '/recover'} className={authLink}>
                    Use another email
                </Link>
                {sent && (
                    <button
                        type="button"
                        disabled={pending}
                        onClick={() => void resend()}
                        className="cursor-pointer font-semibold underline underline-offset-4 hover:text-primary disabled:opacity-60"
                    >
                        {pending ? 'Sending…' : 'Send a new link'}
                    </button>
                )}
            </div>
            <p className="text-[13px] text-muted-foreground">Not there? Check your spam folder.</p>
        </AuthLayout>
    );
}

/* A link in the small print, in its own size. */
const policyLink = 'font-semibold text-foreground underline underline-offset-2 hover:text-primary';

/*
 * The plan picked on the pricing page, said once at the top of sign-up: what it
 * is, what it costs, and that paying comes after the account exists. A family
 * tier says it's a family plan and that the family is made first.
 */
function ChosenPlan({
    id,
    currency: shown,
    people,
}: {
    id: string;
    currency?: string;
    people?: number;
}) {
    const { data: catalogue } = useQuery(catalogueQueryOptions);
    const { data: hint } = useQuery(localeHintQueryOptions);
    if (!catalogue) return null;
    const family = catalogue.families.find((candidate) => candidate.id === id);
    if (family)
        return (
            <ChosenFamily
                catalogue={catalogue}
                plan={family}
                hint={hint}
                shown={shown}
                people={people}
            />
        );
    const plan = catalogue.plans.find((candidate) => candidate.id === id);
    if (!plan) return null;
    const currencies = currenciesOf(catalogue.plans);
    const currency = pickCurrency({
        hint,
        available: currencies,
        fallback: currencies[0] ?? plan.currency,
    });
    const price = priceOf(plan, currency);
    const name = planTierName({ name: plan.name });
    return (
        <ChosenCard title={`${name} · ${formatQuota(plan.quotaBytes)}`}>
            {plan.interval === 'year'
                ? // Written as the pricing page wrote it, by the month or by the year.
                  yearlyPrice(price.amount, price.currency, yearsByMonth(catalogue, currency)).line
                : `${formatMoney(price.amount, price.currency)} a month.`}{' '}
            You pay after your account is set up.
        </ChosenCard>
    );
}

/* A family tier, priced as Create a family will charge it after sign-up (familySignupCurrency). */
function ChosenFamily({
    catalogue,
    plan,
    hint,
    shown,
    people,
}: {
    catalogue: Catalogue;
    plan: FamilyPlan;
    hint: LocaleHint | undefined;
    shown?: string;
    people?: number;
}) {
    const currency = familySignupCurrency(catalogue, plan, hint, shown);
    const price = currency ? familyPrice(plan, currency) : null;
    if (!price) return null;
    const places = familyPlaces(plan, people) ?? plan.includedMembers;
    const amount = familyCost({ ...price, includedMembers: plan.includedMembers }, places);
    return (
        <ChosenCard title={`${familyTierName(plan)} · ${formatQuota(plan.quotaBytes)}`} family>
            {places > plan.includedMembers
                ? `A family plan for ${places} people.`
                : `A family plan with ${plan.includedMembers} members included.`}{' '}
            {plan.interval === 'year'
                ? yearlyPrice(amount, price.currency, yearsByMonth(catalogue, price.currency)).line
                : `${formatMoney(amount, price.currency)} a month.`}{' '}
            You name your family and pay after your account is set up.
        </ChosenCard>
    );
}

function ChosenCard({
    title,
    family = false,
    children,
}: {
    title: string;
    family?: boolean;
    children: ReactNode;
}) {
    return (
        <div
            data-chosen-plan={family ? 'family' : 'personal'}
            className="flex items-start justify-between gap-4 rounded-md bg-accent px-4 py-3 text-accent-foreground"
        >
            <span className="flex flex-col gap-0.5">
                <span className="text-[15px] font-bold">{title}</span>
                <span className="text-sm">{children}</span>
            </span>
            <Link
                to="/pricing"
                className="shrink-0 text-sm font-semibold underline underline-offset-2"
            >
                Change
            </Link>
        </div>
    );
}
