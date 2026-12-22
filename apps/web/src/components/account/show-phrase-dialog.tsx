import { useEffect, useState } from 'react';
import { Shell } from '@/components/account/dialog-shell';
import { DialogField } from '@/components/account/settings';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth/auth-client';
import { authError } from '@/lib/platform/form';
import { cue } from '@/lib/platform/sounds';

/*
 * The account's password before its recovery phrase is shown: whoever reads the words can open the
 * account anywhere. The password alone, also with two-step sign-in on: nothing is changed by it.
 */
export function ShowPhraseDialog({
    open,
    onOpenChange,
    onPassword,
    problem = '',
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /* Opens the words, or throws. The dialog goes with the page that showed it. */
    onPassword: (password: string) => Promise<void>;
    /* Why the words aren't here yet, when an unlock just now should have brought them. */
    problem?: string;
}) {
    const [password, setPassword] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState(problem);
    // However it closes, and when this browser locks or the page is left: never there for the next.
    function forget() {
        setPassword('');
        setError('');
    }
    function close() {
        forget();
        onOpenChange(false);
    }
    useEffect(() => authClient.beforeLock(forget), []);
    async function submit() {
        if (!password) return setError('Enter your password.');
        setPending(true);
        setError('');
        try {
            await onPassword(password);
        } catch (cause) {
            cue('error');
            setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    return (
        <Shell
            open={open}
            onOpenChange={(value) => (value ? onOpenChange(value) : close())}
            pending={pending}
            title="Show recovery phrase"
            onSubmit={() => void submit()}
            footer={
                <>
                    <Button type="button" variant="outline" disabled={pending} onClick={close}>
                        Cancel
                    </Button>
                    <Button type="submit" disabled={pending}>
                        {pending ? 'Checking…' : 'Show phrase'}
                    </Button>
                </>
            }
        >
            <DialogField
                label="Password"
                type="password"
                autoComplete="current-password"
                value={password}
                disabled={pending}
                onChange={(event) => setPassword(event.target.value)}
                error={error}
            />
        </Shell>
    );
}
