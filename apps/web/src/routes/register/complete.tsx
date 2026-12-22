import type { SessionUser } from '@hushos/auth/protocol';
import type { Enrollment } from '@hushos/auth/api';
import { createFileRoute, Link, useHydrated, useLocation, useRouter } from '@tanstack/react-router';
import { revalidateLogic, useForm } from '@tanstack/react-form';
import { useState } from 'react';
import { z } from 'zod';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@hushos/auth/protocol';
import { AuthInput, StrengthHint } from '@/components/auth/auth-input';
import { AuthActions, AuthFields, AuthLayout, AuthNote } from '@/components/auth/auth-layout';
import { VerifiedEmailStep } from '@/components/auth/verified-email-step';
import { Button, buttonVariants } from '@/components/ui/button';
import { getCurrentEnrollment } from '@/lib/auth/auth';
import { authClient } from '@/lib/auth/auth-client';
import { authError, newPasswordValue } from '@/lib/platform/form';
import { forgetSession } from '@/lib/auth/session';
import { cue } from '@/lib/platform/sounds';
import { signOut as signOutOfBrowser } from '@/lib/auth/sign-out';

/* One password field: Show is beside it, so it can be read back instead of typed twice. */
const signupFields = z.object({
    name: z.string().trim().min(1, 'Enter your name.').max(100),
    password: newPasswordValue,
});

export const Route = createFileRoute('/register/complete')({
    loader: () => getCurrentEnrollment(),
    staleTime: 0,
    gcTime: 0,
    component: CompletePage,
});

function CompletePage() {
    const { user } = Route.useRouteContext();
    const initialEnrollment = Route.useLoaderData();
    const [signedOut, setSignedOut] = useState(false);
    if (user && !signedOut)
        return <SignOutFirst user={user} onSignedOut={() => setSignedOut(true)} />;
    return (
        <VerifiedEmailStep initialEnrollment={initialEnrollment} purpose="register">
            {(enrollment) => <ThisSignup enrollment={enrollment} />}
        </VerifiedEmailStep>
    );
}

/*
 * One browser has one verified email for all its tabs. Each tab's history keeps which one is its
 * own, from the code step or the link, and the server refuses to make the account for any other; when another
 * tab has verified an address since, this one says so instead of going on with that one.
 */
function ThisSignup({ enrollment }: { enrollment: Enrollment }) {
    const verified = useLocation({ select: ({ state }) => state.enrollmentId });
    // The server renders without the tab's history: the page first shows what it was sent.
    const hydrated = useHydrated();
    const [changed, setChanged] = useState(false);
    if (changed || (hydrated && verified && verified !== enrollment.id))
        return (
            <AuthLayout
                title="Continued in another tab"
                description="This sign-up was continued elsewhere. Start again to use this tab."
            >
                <AuthActions
                    action={
                        <Link to="/register" className={buttonVariants({ size: 'lg' })}>
                            Start again
                        </Link>
                    }
                />
            </AuthLayout>
        );
    return <CompleteForm enrollment={enrollment} onChanged={() => setChanged(true)} />;
}

function SignOutFirst({ user, onSignedOut }: { user: SessionUser; onSignedOut: () => void }) {
    const router = useRouter();
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    async function signOut() {
        setPending(true);
        setError('');
        try {
            await signOutOfBrowser();
            forgetSession(router.options.context.queryClient, false);
            onSignedOut();
        } catch {
            cue('error');
            setError('Signing out didn’t finish. Check your connection and try again.');
            setPending(false);
        }
    }
    return (
        <AuthLayout
            title="You’re already signed in"
            description={
                <>
                    <span className="font-semibold text-foreground">{user.name}</span> ({user.email}
                    )
                </>
            }
        >
            {error && <AuthNote tone="danger">{error}</AuthNote>}
            <div className="flex flex-col gap-2 *:h-11 *:w-full *:text-[15px]">
                <Link to="/app" className={buttonVariants({ size: 'lg' })}>
                    Open HushOS
                </Link>
                <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    disabled={pending}
                    onClick={() => void signOut()}
                >
                    {pending ? 'Signing out…' : 'Sign out and create another account'}
                </Button>
            </div>
        </AuthLayout>
    );
}

function CompleteForm({
    enrollment,
    onChanged,
}: {
    enrollment: Enrollment;
    onChanged: () => void;
}) {
    const router = useRouter();
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const form = useForm({
        defaultValues: { name: '', password: '' },
        validationLogic: revalidateLogic(),
        validators: { onDynamic: signupFields },
        onSubmit: async ({ value }) => {
            setPending(true);
            setError('');
            try {
                await authClient.register(enrollment, value.name, value.password);
                // Kept, and busy, until the recovery step replaces the form.
                cue('success');
                router.options.context.queryClient.clear();
                await router.navigate({
                    to: '/setup/recovery-key',
                    search: { reason: 'signup' },
                    replace: true,
                });
            } catch (cause) {
                cue('error');
                if ((cause as { code?: unknown }).code === 'enrollment-changed') onChanged();
                else setError(authError(cause));
            } finally {
                // Unmounted by now, unless the navigation came back here.
                setPending(false);
            }
        },
    });
    return (
        <AuthLayout
            step={3}
            title="Your name and password"
            art="READY"
            description={
                <>
                    Your email is confirmed:{' '}
                    <span className="font-semibold text-foreground">{enrollment.email}</span>
                </>
            }
        >
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    void form.handleSubmit();
                }}
                noValidate
                aria-busy={pending}
            >
                <AuthFields>
                    {error && <AuthNote tone="danger">{error}</AuthNote>}
                    <form.Field name="name">
                        {(field) => (
                            <AuthInput
                                label="Name"
                                hint="Shown to people you share with."
                                id="name"
                                name={field.name}
                                type="text"
                                autoComplete="name"
                                value={field.state.value}
                                onChange={(event) => field.handleChange(event.target.value)}
                                onBlur={field.handleBlur}
                                errors={field.state.meta.errors}
                                disabled={pending}
                                required
                                maxLength={100}
                            />
                        )}
                    </form.Field>
                    <form.Field name="password">
                        {(field) => (
                            <>
                                <AuthInput
                                    label="Password"
                                    id="password"
                                    name={field.name}
                                    type="password"
                                    autoComplete="new-password"
                                    value={field.state.value}
                                    onChange={(event) => field.handleChange(event.target.value)}
                                    onBlur={field.handleBlur}
                                    errors={field.state.meta.errors}
                                    disabled={pending}
                                    required
                                    maxLength={PASSWORD_MAX_LENGTH}
                                />
                                {field.state.meta.errors.length === 0 && (
                                    <StrengthHint
                                        password={field.state.value}
                                        min={PASSWORD_MIN_LENGTH}
                                    />
                                )}
                            </>
                        )}
                    </form.Field>
                    <AuthActions
                        action={
                            <Button type="submit" size="lg" disabled={pending}>
                                {pending ? 'Creating your account…' : 'Create account'}
                            </Button>
                        }
                    />
                </AuthFields>
            </form>
        </AuthLayout>
    );
}
