import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';
import {
    ChangePasswordDialog,
    NewKeyDialog,
    ReplaceSharingKeysDialog,
} from '@/components/account/account-dialogs';
import { AccountTwoStep } from '@/components/account/account-two-step';
import { Setting, SettingsGroup } from '@/components/account/settings';
import { Button, buttonVariants } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';

export const Route = createFileRoute('/_authenticated/app/settings/security/')({
    head: () => ({ meta: [{ title: 'Sign-in and security · HushOS' }] }),
    component: Security,
});

/*
 * Getting in and staying the only one who can: the password, the recovery phrase, two-step
 * sign-in, and the two keys that can be replaced. Each heavy one asks once, in a dialog.
 */
function Security() {
    const { user } = Route.useRouteContext();
    const [dialog, setDialog] = useState<
        'password' | 'recovery-key' | 'master-key' | 'identity' | null
    >(null);
    const close = (open: boolean) => !open && setDialog(null);
    return (
        <div className="flex flex-col gap-8">
            <SettingsGroup title="Sign-in" outlined>
                <Setting
                    label="Password"
                    action={
                        <Button
                            variant="outline"
                            aria-label="Change password"
                            onClick={() => setDialog('password')}
                        >
                            Change
                        </Button>
                    }
                >
                    <span aria-hidden="true" className="tracking-[0.2em] text-muted-foreground">
                        ••••••••••
                    </span>
                </Setting>
                <Setting
                    label="Recovery phrase"
                    action={
                        <>
                            <Button variant="outline" onClick={() => setDialog('recovery-key')}>
                                Make a new phrase
                            </Button>
                            <Link
                                to="/app/settings/security/recovery-phrase"
                                state={{ settingsUp: 1 }}
                                className={buttonVariants({ variant: 'outline' })}
                            >
                                View
                            </Link>
                        </>
                    }
                >
                    <span className="whitespace-nowrap text-muted-foreground">24 words</span>
                </Setting>
            </SettingsGroup>

            <AccountTwoStep user={user} />

            <SettingsGroup title="Keys" outlined>
                <Setting
                    label="Sharing keys"
                    action={
                        <Button
                            variant="outline"
                            aria-label="Replace sharing keys"
                            onClick={() => setDialog('identity')}
                        >
                            Replace
                        </Button>
                    }
                />
                <Setting
                    label="Account key"
                    action={
                        <Button
                            variant="outline"
                            aria-label="Rotate account key"
                            onClick={() => setDialog('master-key')}
                        >
                            Rotate
                        </Button>
                    }
                />
            </SettingsGroup>

            <ChangePasswordDialog
                user={user}
                open={dialog === 'password'}
                onOpenChange={close}
                onChanged={() => toast.add({ type: 'success', title: 'Password changed' })}
            />
            <NewKeyDialog
                user={user}
                action="recovery-key"
                open={dialog === 'recovery-key'}
                onOpenChange={close}
            />
            <NewKeyDialog
                user={user}
                action="master-key"
                open={dialog === 'master-key'}
                onOpenChange={close}
            />
            <ReplaceSharingKeysDialog
                userId={user.id}
                open={dialog === 'identity'}
                onOpenChange={close}
            />
        </div>
    );
}
