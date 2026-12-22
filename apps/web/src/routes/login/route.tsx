import {
    createFileRoute,
    Link,
    redirect,
    useRouter,
    type SearchSchemaInput,
} from '@tanstack/react-router';
import { revalidateLogic, useForm } from '@tanstack/react-form';
import { useEffect, useState } from 'react';
import type { StepChallenge } from '@hushos/auth/api';
import { DeviceStorageUnreadable, TwoStepRequired } from '@hushos/auth/client';
import { z } from 'zod';
import { AuthInput } from '@/components/auth/auth-input';
import {
    AuthActions,
    AuthFields,
    AuthHead,
    AuthLayout,
    AuthNote,
    authLink,
} from '@/components/auth/auth-layout';
import { SignInStep } from '@/components/auth/sign-in-step';
import { Steps } from '@/components/auth/steps';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth/auth-client';
import { rememberReturn, returnTarget, safeReturnPath } from '@/lib/auth/return-to';
import { ensureSessionUser, sessionQueryOptions } from '@/lib/auth/session';
import { useTypedEarly } from '@/lib/auth/typed-early';
import { authError, emailValue } from '@/lib/platform/form';
import { oneOf } from '@/lib/platform/search';
import { cardMeta, publicOrigin } from '@/lib/site/social';
import { cue } from '@/lib/platform/sounds';

const securityChanged = oneOf(['password', 'master-key', 'recovery-key', 'uncertain']);
/* Why the sign-in after a security change did not happen here: this browser's device key was unreadable. */
const storage = oneOf(['blocked', 'timeout', 'unavailable']);

const loginFields = z.object({
    email: emailValue,
    password: z.string().min(1, 'Enter your password.'),
});

export const Route = createFileRoute('/login')({
    validateSearch: (
        search: {
            securityChanged?: unknown;
            storage?: unknown;
            redirect?: unknown;
        } & SearchSchemaInput,
    ) => ({
        securityChanged: securityChanged(search.securityChanged),
        storage: storage(search.storage),
        // Only ever a same-site path: anything else is dropped here, before any page reads it.
        redirect: safeReturnPath(search.redirect) ?? undefined,
    }),
    beforeLoad: async ({ context, search, preload }) => {
        if (preload) return;
        const user = await ensureSessionUser(context.queryClient).catch(() => null);
        if (!user) return;
        const rotated =
            search.securityChanged === 'master-key' || search.securityChanged === 'recovery-key'
                ? search.securityChanged
                : undefined;
        throw rotated
            ? redirect({ to: '/setup/recovery-key', search: { reason: rotated } })
            : redirect({ href: search.redirect ?? '/app' });
    },
    headers: () => ({
        'Cache-Control': 'private, no-store',
        Vary: 'Cookie',
        'Referrer-Policy': 'no-referrer',
    }),
    loader: () => ({ origin: publicOrigin() }),
    head: ({ loaderData }) => ({
        meta: [
            { title: 'Sign in · HushOS' },
            ...(loaderData
                ? cardMeta({
                      origin: loaderData.origin,
                      card: 'login',
                      title: 'Sign in to HushOS',
                      description: 'Your drive, unlocked on your own device.',
                  })
                : []),
            {
                name: 'description',
                content: 'Sign in to HushOS.',
            },
            { name: 'robots', content: 'noindex' },
            { name: 'referrer', content: 'no-referrer' },
        ],
    }),
    component: LoginPage,
});
function LoginPage() {
    const router = useRouter();
    const { securityChanged, storage: unreadable, redirect: returnTo } = Route.useSearch();
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    // This browser's device key could not be read: the person may sign in as a new device instead.
    const [offerNewDevice, setOfferNewDevice] = useState(false);
    // A browser that lands here because its device was removed from the account (the
    // server rendered this page without a session) asks once: the auth client then clears
    // what this browser kept for that account.
    const [removed, setRemoved] = useState(false);
    // The password was right and the account asks for a second step: the card asks for it.
    const [step, setStep] = useState<StepChallenge | null>(null);
    // A sign-in left at its step holds the worker; leaving the page lets go of it, and of
    // nothing another form started (`owner`).
    const [owner] = useState(() => ({}));
    useEffect(() => () => authClient.cancelStep(owner), [owner]);
    /* Signed in: on to the page asked for, or to the new recovery phrase after a rotation. */
    async function enter() {
        // The form keeps what was typed and stays busy until the app replaces it:
        // emptied first, it would look for a moment as if signing in had failed.
        cue('success');
        const queryClient = router.options.context.queryClient;
        queryClient.clear();
        // Known again before moving on: a public page (a shared link) reads the session from the cache,
        // and an empty cache there reads as signed out.
        await queryClient.fetchQuery(sessionQueryOptions).catch(() => null);
        const rotated =
            securityChanged === 'master-key' || securityChanged === 'recovery-key'
                ? securityChanged
                : undefined;
        if (rotated) {
            // The recovery step comes first; it goes on to the page asked for when it is done.
            if (returnTo) rememberReturn(returnTo);
            await router.navigate({
                to: '/setup/recovery-key',
                search: { reason: rotated },
                replace: true,
            });
        } else
            await router.navigate({
                href: returnTarget(returnTo, window.location.hash),
                replace: true,
            });
    }
    useEffect(() => {
        void authClient
            .session()
            .catch(() => {})
            .finally(() => {
                // The note is read once and gone: only finding it says anything. React runs this
                // twice in development, and the second read would unsay the first.
                if (authClient.takeRemovedNotice()) setRemoved(true);
            });
    }, []);
    const form = useForm({
        defaultValues: { email: '', password: '' },
        validationLogic: revalidateLogic(),
        validators: { onDynamic: loginFields },
        // What the press asked for, given with that press and never kept: a press that fails
        // validation leaves nothing behind for the next one.
        onSubmitMeta: { asNewDevice: false },
        onSubmit: async ({ value, meta }) => {
            setError('');
            setPending(true);
            try {
                await authClient.login(value.email, value.password, {
                    asNewDevice: meta.asNewDevice,
                    owner,
                });
                await enter();
            } catch (error) {
                if (error instanceof TwoStepRequired) {
                    setOfferNewDevice(false);
                    setStep(error.challenge);
                    return;
                }
                cue('error');
                setOfferNewDevice(error instanceof DeviceStorageUnreadable);
                setError(
                    // An old page that cannot answer a second step: a reload brings one that can.
                    (error as { code?: unknown } | null)?.code === 'update-required'
                        ? 'This page is out of date. Reload it, then sign in again.'
                        : authError(error, { signIn: true }),
                );
            } finally {
                // Unmounted by now, unless the app sent this page back to itself (a session the
                // browser did not keep): then the form, still filled in, can be used again.
                setPending(false);
            }
        },
    });
    const early = useTypedEarly(({ name, value }) => {
        if (name === 'email' || name === 'password') form.setFieldValue(name, value);
    });
    const notice = securityChanged
        ? securityChanged === 'password' && unreadable
            ? {
                  ...notices.password,
                  tone: 'warning' as const,
                  text: `You weren’t signed in here: ${new DeviceStorageUnreadable(unreadable).why}. Use your new password.`,
              }
            : notices[securityChanged]
        : null;
    return (
        <AuthLayout
            art={step ? 'CODE' : 'HELLO'}
            footer={
                !step && (
                    <>
                        New to HushOS?{' '}
                        <Link
                            to="/register"
                            className={authLink}
                            // Signing up instead still ends on the page that sent them here.
                            onClick={() => returnTo && rememberReturn(returnTo)}
                        >
                            Create an account
                        </Link>
                    </>
                )
            }
        >
            <Steps step={step ? 'step' : 'password'} at={step ? 1 : 0}>
                {step ? (
                    <SignInStep
                        key={step.token}
                        page
                        challenge={step}
                        owner={owner}
                        onSignedIn={enter}
                        onOver={(reason) => {
                            setStep(null);
                            setError(reason);
                            // The password is asked for again: nothing of the old one is kept, and
                            // the empty field is not an error until the person tries again.
                            form.setFieldValue('password', '', { dontValidate: true });
                        }}
                    />
                ) : (
                    <div className="flex flex-col gap-5">
                        <AuthHead title="Welcome back" />
                        <form
                            ref={early}
                            method="post"
                            onSubmit={(event) => {
                                event.preventDefault();
                                // Sign in, Unlock and Try again: always as this device.
                                void form.handleSubmit({ asNewDevice: false });
                            }}
                            aria-busy={pending}
                            noValidate
                        >
                            <AuthFields>
                                {notice && (
                                    <AuthNote tone={notice.tone} title={notice.title}>
                                        {notice.text}
                                    </AuthNote>
                                )}
                                {removed && !notice && (
                                    <AuthNote>
                                        This browser was removed from your account. Sign in again.
                                    </AuthNote>
                                )}
                                {error && <AuthNote tone="danger">{error}</AuthNote>}
                                <form.Field name="email">
                                    {(field) => (
                                        <AuthInput
                                            label="Email"
                                            id="email"
                                            name={field.name}
                                            type="email"
                                            autoComplete="username"
                                            placeholder="name@example.com"
                                            value={field.state.value}
                                            onChange={(event) =>
                                                field.handleChange(event.target.value)
                                            }
                                            onBlur={field.handleBlur}
                                            errors={field.state.meta.errors}
                                            disabled={pending}
                                            required
                                            maxLength={254}
                                        />
                                    )}
                                </form.Field>
                                <form.Field name="password">
                                    {(field) => (
                                        <AuthInput
                                            label="Password"
                                            action={
                                                <Link to="/recover" className={authLink}>
                                                    Forgot your password?
                                                </Link>
                                            }
                                            id="password"
                                            name={field.name}
                                            type="password"
                                            autoComplete="current-password"
                                            value={field.state.value}
                                            onChange={(event) =>
                                                field.handleChange(event.target.value)
                                            }
                                            onBlur={field.handleBlur}
                                            errors={field.state.meta.errors}
                                            disabled={pending}
                                            required
                                        />
                                    )}
                                </form.Field>
                                <AuthActions
                                    action={
                                        <Button type="submit" size="lg" disabled={pending}>
                                            {pending
                                                ? 'Signing in…'
                                                : offerNewDevice
                                                  ? 'Try again'
                                                  : 'Sign in'}
                                        </Button>
                                    }
                                >
                                    {offerNewDevice && (
                                        <Button
                                            type="button"
                                            variant="outline"
                                            size="lg"
                                            className="h-11 w-full text-[15px]"
                                            disabled={pending}
                                            onClick={() =>
                                                void form.handleSubmit({ asNewDevice: true })
                                            }
                                        >
                                            Sign in as a new device
                                        </Button>
                                    )}
                                </AuthActions>
                            </AuthFields>
                        </form>
                    </div>
                )}
            </Steps>
        </AuthLayout>
    );
}

/* Why someone is back at sign in, said once above the form. */
const notices = {
    password: {
        tone: 'success',
        title: 'Password changed',
        text: 'Sign in with your new password.',
    },
    'master-key': {
        tone: 'info',
        title: 'Account key rotated',
        text: 'Sign in to save your new recovery phrase.',
    },
    'recovery-key': {
        tone: 'info',
        title: 'New recovery phrase made',
        text: 'Sign in to save it.',
    },
    uncertain: {
        tone: 'warning',
        title: 'We lost the connection',
        text: 'Try your new password first, then the old one.',
    },
} as const;
