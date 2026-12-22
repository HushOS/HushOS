import { createFileRoute } from '@tanstack/react-router';
import { LockKeyholeIcon, LockKeyholeOpenIcon } from 'lucide-react';
import { AccountDevices } from '@/components/account/account-devices';
import { openDeviceDialog } from '@/components/account/device-control';
import { Setting, SettingsGroup } from '@/components/account/settings';
import { Button } from '@/components/ui/button';
import { useAuthView } from '@/lib/auth/auth-view';

export const Route = createFileRoute('/_authenticated/app/settings/devices')({
    head: () => ({ meta: [{ title: 'Devices · HushOS' }] }),
    component: Devices,
});

/* Where the account is signed in, and locking it on this browser. */
function Devices() {
    const { user } = Route.useRouteContext();
    const restoring = useAuthView((state) => state.restoring);
    const unlocked = useAuthView((state) => state.unlockedUserId) === user.id;
    return (
        <div className="flex flex-col gap-8">
            <AccountDevices />
            <SettingsGroup title="On this browser" outlined>
                <Setting
                    label="Your files"
                    action={
                        <Button
                            variant="outline"
                            disabled={restoring}
                            aria-label={
                                unlocked ? 'Lock on this browser' : 'Unlock on this browser'
                            }
                            onClick={openDeviceDialog}
                        >
                            {unlocked ? <LockKeyholeIcon /> : <LockKeyholeOpenIcon />}
                            {unlocked ? 'Lock' : 'Unlock'}
                        </Button>
                    }
                />
            </SettingsGroup>
        </div>
    );
}
