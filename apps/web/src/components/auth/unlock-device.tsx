import { revalidateLogic, useForm } from '@tanstack/react-form';
import type { StepChallenge } from '@hushos/auth/api';
import { useEffect, useState } from 'react';
import { DeviceStorageUnreadable, TwoStepRequired } from '@hushos/auth/client';
import { z } from 'zod';
import { AuthInput } from '@/components/auth/auth-input';
import { AuthNote } from '@/components/auth/auth-layout';
import { SignInStep } from '@/components/auth/sign-in-step';
import { Steps } from '@/components/auth/steps';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth/auth-client';
import { authError } from '@/lib/platform/form';
import { cue } from '@/lib/platform/sounds';

const unlockFields = z.object({ password: z.string().min(1, 'Enter your password.') });

/*
 * Unlocks HushOS on this browser without leaving the page. Signing in again
 * runs OPAQUE for the known email, which is exactly what unlocking is.
 */
export function UnlockDevice({
    user,
    onUnlocked,
    onCancel,
    owner: given,
    className,
}: {
    user: { email: string };
    /* `password`: what was just typed, for a page that would ask for it again at once. */
    onUnlocked?: (password: string) => void | Promise<void>;
    /* In a dialog: Cancel beside Unlock. */
    onCancel?: () => void;
    /* A page's mark for the sign-ins this form starts, for one that asks which form unlocked it. */
    owner?: object;
    className?: string;
}) {
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    // This browser's device key could not be read: the person may unlock as a new device instead.
    const [offerNewDevice, setOfferNewDevice] = useState(false);
    // Unlocking is a sign-in, so an account with two-step sign-in may be asked for its step:
    // on a browser the account does not know, or one whose session did not pass it.
    const [step, setStep] = useState<StepChallenge | null>(null);
    // This form's own mark on the sign-ins it starts. The form is mounted in more than one
    // place at once (the locked page, and the Unlock dialog behind its button): one of them
    // going away lets go of its own waiting sign-in, never the other's.
    const [owner] = useState(() => given ?? {});
    useEffect(() => () => authClient.cancelStep(owner), [owner]);
    const form = useForm({
        defaultValues: { password: '' },
        validationLogic: revalidateLogic(),
        validators: { onDynamic: unlockFields },
        // What the press asked for, given with that press and never kept: a press that fails
        // validation leaves nothing behind for the next one.
        onSubmitMeta: { asNewDevice: false },
        onSubmit: async ({ value, meta }) => {
            setPending(true);
            setError('');
            try {
                await authClient.login(user.email, value.password, {
                    asNewDevice: meta.asNewDevice,
                    owner,
                });
                cue('success');
                // Emptied before what unlocking opens takes over, which can take a while: this
                // form stays on screen, busy, and a lock meanwhile would leave the password in it.
                form.reset();
                await onUnlocked?.(value.password);
            } catch (error) {
                if (error instanceof TwoStepRequired) {
                    setOfferNewDevice(false);
                    setStep(error.challenge);
                    return;
                }
                cue('error');
                setOfferNewDevice(error instanceof DeviceStorageUnreadable);
                setError(authError(error));
            } finally {
                setPending(false);
            }
        },
    });
    return (
        <div className={className}>
            <Steps step={step ? 'step' : 'password'} at={step ? 1 : 0}>
                {step ? (
                    <div className="flex flex-col gap-4">
                        <p className="text-sm text-muted-foreground">
                            This account has two-step sign-in on.
                        </p>
                        <SignInStep
                            key={step.token}
                            challenge={step}
                            owner={owner}
                            size={onCancel ? 'default' : 'lg'}
                            onSignedIn={async () => {
                                const { password } = form.state.values;
                                form.reset();
                                await onUnlocked?.(password);
                                setStep(null);
                            }}
                            onOver={(reason) => {
                                setStep(null);
                                setError(reason);
                                form.reset();
                            }}
                        />
                    </div>
                ) : (
                    <form
                        method="post"
                        onSubmit={(event) => {
                            event.preventDefault();
                            // Sign in, Unlock and Try again: always as this device.
                            void form.handleSubmit({ asNewDevice: false });
                        }}
                        aria-busy={pending}
                        noValidate
                    >
                        <div className="flex flex-col gap-4">
                            {error && <AuthNote tone="danger">{error}</AuthNote>}
                            <form.Field name="password">
                                {(field) => (
                                    <AuthInput
                                        label="Password"
                                        hint={user.email}
                                        id="unlock-password"
                                        name={field.name}
                                        type="password"
                                        autoComplete="current-password"
                                        value={field.state.value}
                                        onChange={(event) => field.handleChange(event.target.value)}
                                        onBlur={field.handleBlur}
                                        errors={field.state.meta.errors}
                                        disabled={pending}
                                        required
                                    />
                                )}
                            </form.Field>
                            <div className="flex justify-end gap-2">
                                {onCancel && (
                                    <Button
                                        type="button"
                                        variant="outline"
                                        disabled={pending}
                                        onClick={onCancel}
                                    >
                                        Cancel
                                    </Button>
                                )}
                                {offerNewDevice && (
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size={onCancel ? 'default' : 'lg'}
                                        disabled={pending}
                                        onClick={() =>
                                            void form.handleSubmit({ asNewDevice: true })
                                        }
                                    >
                                        Unlock as a new device
                                    </Button>
                                )}
                                <Button
                                    type="submit"
                                    size={onCancel ? 'default' : 'lg'}
                                    disabled={pending}
                                >
                                    {pending
                                        ? 'Unlocking…'
                                        : offerNewDevice
                                          ? 'Try again'
                                          : 'Unlock'}
                                </Button>
                            </div>
                        </div>
                    </form>
                )}
            </Steps>
        </div>
    );
}
