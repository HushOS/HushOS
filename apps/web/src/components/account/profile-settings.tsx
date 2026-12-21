import { useRouteContext, useRouter } from '@tanstack/react-router';
import { useState } from 'react';
import { AccountFamily } from '@/components/account/account-family';
import { DeleteAccountDialog } from '@/components/account/account-dialogs';
import { Setting, SettingsGroup } from '@/components/account/settings';
import { CopyValue } from '@/components/shared/copy-value';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { authClient } from '@/lib/auth/auth-client';
import { forgetSession } from '@/lib/auth/session';
import { authError } from '@/lib/platform/form';
import { cue } from '@/lib/platform/sounds';

/* Who this is: the name and email, the family they are in, the account's ID, and deleting it. */
export function ProfileSettings() {
    const { user } = useRouteContext({ from: '/_authenticated' });
    const [deleting, setDeleting] = useState(false);
    return (
        <div className="flex flex-col gap-8">
            <SettingsGroup outlined>
                <NameSetting name={user.name} />
                <Setting label="Email">
                    <span className="text-muted-foreground wrap-anywhere">{user.email}</span>
                </Setting>
            </SettingsGroup>
            <AccountFamily userId={user.id} />
            <SettingsGroup outlined>
                <Setting label="Account ID">
                    <span className="font-mono text-sm">
                        <CopyValue value={user.id} label="Account ID" />
                    </span>
                </Setting>
                <Setting
                    label="Delete account"
                    action={
                        <Button
                            variant="destructive-outline"
                            aria-label="Delete account"
                            onClick={() => setDeleting(true)}
                        >
                            Delete
                        </Button>
                    }
                />
            </SettingsGroup>
            <DeleteAccountDialog open={deleting} onOpenChange={setDeleting} />
        </div>
    );
}

/* The name, edited in place: the one profile field the server lets you change. */
function NameSetting({ name }: { name: string }) {
    const router = useRouter();
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(name);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    async function save() {
        const value = draft.trim();
        if (!value) {
            setError('Enter your name.');
            return;
        }
        if (value.length > 100) {
            setError('Use no more than 100 characters.');
            return;
        }
        setPending(true);
        setError('');
        try {
            await authClient.updateProfile(value);
            cue('success');
            // The name lives in the cached session; forget it so the guard refetches.
            forgetSession(router.options.context.queryClient);
            await router.invalidate();
            setEditing(false);
            toast.add({ type: 'success', title: 'Name saved' });
        } catch (cause) {
            cue('error');
            setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    return (
        <form
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                void save();
            }}
        >
            <Setting
                label={editing ? <label htmlFor="settings-name">Name</label> : 'Name'}
                action={
                    editing ? (
                        <>
                            <Button
                                type="button"
                                variant="outline"
                                disabled={pending}
                                onClick={() => {
                                    setEditing(false);
                                    setError('');
                                }}
                            >
                                Cancel
                            </Button>
                            <Button type="submit" disabled={pending}>
                                {pending ? 'Saving…' : 'Save name'}
                            </Button>
                        </>
                    ) : (
                        <Button
                            type="button"
                            variant="outline"
                            aria-label="Edit name"
                            onClick={() => {
                                setDraft(name);
                                setEditing(true);
                            }}
                        >
                            Edit
                        </Button>
                    )
                }
                below={
                    editing &&
                    error && (
                        <p
                            id="settings-name-error"
                            role="alert"
                            className="text-[13px] text-destructive"
                        >
                            {error}
                        </p>
                    )
                }
            >
                {editing ? (
                    <Input
                        id="settings-name"
                        autoComplete="name"
                        maxLength={100}
                        // oxlint-disable-next-line jsx-a11y/no-autofocus -- the field Edit just opened
                        autoFocus
                        value={draft}
                        disabled={pending}
                        aria-invalid={Boolean(error)}
                        aria-describedby={error ? 'settings-name-error' : undefined}
                        onChange={(event) => setDraft(event.target.value)}
                        className="text-[15px]"
                    />
                ) : (
                    <span className="wrap-anywhere">{name}</span>
                )}
            </Setting>
        </form>
    );
}
