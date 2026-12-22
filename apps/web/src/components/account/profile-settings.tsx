import { useRouteContext, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { AccountFamily } from '@/components/account/account-family';
import { DeleteAccountDialog } from '@/components/account/account-dialogs';
import { DialogField, Setting, SettingsGroup } from '@/components/account/settings';
import { CopyRowButton } from '@/components/shared/copy-button';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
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
                <Setting
                    label="Account ID"
                    action={<CopyRowButton value={user.id} label="account ID" />}
                >
                    <span className="font-mono text-sm wrap-anywhere">{user.id}</span>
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

/* The name: the one profile field the server lets you change. */
function NameSetting({ name }: { name: string }) {
    const [editing, setEditing] = useState(false);
    return (
        <>
            <Setting
                label="Name"
                action={
                    <Button
                        type="button"
                        variant="outline"
                        aria-label="Edit name"
                        onClick={() => setEditing(true)}
                    >
                        Edit
                    </Button>
                }
            >
                <span className="wrap-anywhere">{name}</span>
            </Setting>
            <NameDialog name={name} open={editing} onOpenChange={setEditing} />
        </>
    );
}

function NameDialog({
    name,
    open,
    onOpenChange,
}: {
    name: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const field = useRef<HTMLInputElement>(null);
    const [pending, setPending] = useState(false);
    return (
        <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
            <DialogContent className="sm:max-w-[440px]" initialFocus={field}>
                <NameForm
                    name={name}
                    field={field}
                    pending={pending}
                    setPending={setPending}
                    onClose={() => onOpenChange(false)}
                />
            </DialogContent>
        </Dialog>
    );
}

/* Mounted while the dialog is open, so each opening starts from the name as it is then. */
function NameForm({
    name,
    field,
    pending,
    setPending,
    onClose,
}: {
    name: string;
    field: RefObject<HTMLInputElement | null>;
    pending: boolean;
    setPending: (pending: boolean) => void;
    onClose: () => void;
}) {
    const router = useRouter();
    const [draft, setDraft] = useState(name);
    const [error, setError] = useState('');
    // Not select(): that takes the focus before the dialog has noted where to give it back.
    useEffect(() => field.current?.setSelectionRange(0, field.current.value.length), [field]);
    async function save() {
        if (pending) return;
        const value = draft.trim();
        if (!value) return setError('Enter your name.');
        if (value.length > 100) return setError('Use no more than 100 characters.');
        if (value === name) return onClose();
        setPending(true);
        setError('');
        try {
            await authClient.updateProfile(value);
            cue('success');
            // The name lives in the cached session; forget it so the guard refetches.
            forgetSession(router.options.context.queryClient);
            await router.invalidate();
            onClose();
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
            className="flex flex-col gap-5"
            onSubmit={(event) => {
                event.preventDefault();
                void save();
            }}
        >
            <DialogHeader>
                <DialogTitle>Edit name</DialogTitle>
            </DialogHeader>
            <DialogField
                ref={field}
                label="Name"
                autoComplete="name"
                maxLength={100}
                value={draft}
                // Not disabled: that would drop the focus, and Enter after an error would do nothing.
                readOnly={pending}
                error={error}
                onChange={(event) => setDraft(event.target.value)}
            />
            <DialogFooter>
                <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
                    Cancel
                </Button>
                <Button type="submit" disabled={pending}>
                    {pending ? 'Saving…' : 'Save'}
                </Button>
            </DialogFooter>
        </form>
    );
}
