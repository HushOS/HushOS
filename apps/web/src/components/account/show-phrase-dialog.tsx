import { useState } from 'react';
import { Shell } from '@/components/account/dialog-shell';
import { DialogField } from '@/components/account/settings';
import { Button } from '@/components/ui/button';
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
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /* Opens the words, or throws. The dialog goes with the page that showed it. */
    onPassword: (password: string) => Promise<void>;
}) {
    const [password, setPassword] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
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
            onOpenChange={(value) => {
                if (!value) {
                    setPassword('');
                    setError('');
                }
                onOpenChange(value);
            }}
            pending={pending}
            title="Show recovery phrase"
            onSubmit={() => void submit()}
            footer={
                <>
                    <Button
                        type="button"
                        variant="outline"
                        disabled={pending}
                        onClick={() => onOpenChange(false)}
                    >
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
