import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Setting, SettingsGroup } from '@/components/account/settings';
import { Switch } from '@/components/ui/switch';
import { notificationSettingsQueryOptions } from '@/lib/account/notification-settings';
import {
    saveNotificationSettings,
    turnOffWebPush,
    turnOnWebPush,
    webPushOn,
    webPushSupported,
} from '@/lib/account/web-push';

type Toggles = { shared: boolean; family: boolean };

/*
 * Settings → Notifications (docs/devices-design.md 5, Settings): whether this browser gets them,
 * and the two kinds a person can turn off. Security notices always come. Hidden on a server with
 * notifications off. The browser asks its permission only from the switch, never on its own.
 */
export function AccountNotifications({ userId }: { userId: string }) {
    const queryClient = useQueryClient();
    const options = notificationSettingsQueryOptions(userId);
    // Read again on opening: another device may have changed them.
    const settings = useQuery({ ...options, refetchOnMount: 'always' });
    const [browser, setBrowser] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const saving = useRef(0);

    useEffect(() => {
        let current = true;
        void webPushOn(userId)
            .then((on) => current && setBrowser(on))
            .catch(() => {});
        return () => {
            current = false;
        };
    }, [userId]);

    // Shown with the defaults when they can't be read, so the section never vanishes on a passing error.
    const unread = settings.isError && settings.data === undefined;
    // undefined while loading, null on a server with notifications off.
    const toggles: Toggles | null | undefined = unread
        ? { shared: true, family: true }
        : settings.data;
    if (!toggles) return null;
    const problem =
        error ?? (unread ? 'Couldn’t load your notification settings. Reload the page.' : null);

    async function setBrowserOn(on: boolean) {
        setBusy(true);
        setError(null);
        try {
            await (on ? turnOnWebPush(userId) : turnOffWebPush(userId));
            setBrowser(on);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Please try again.');
        } finally {
            setBusy(false);
        }
    }

    async function setToggle(key: keyof Toggles, on: boolean) {
        // Nothing to change where they were never read: a guess about the other must not pass for its answer.
        const show = (value: boolean) =>
            queryClient.setQueryData(options.queryKey, (now) => now && { ...now, [key]: value });
        setError(null);
        saving.current++;
        // A reading on its way would put back what is being changed.
        await queryClient.cancelQueries({ queryKey: options.queryKey });
        show(on);
        try {
            // Only this switch is sent: the other may have changed since it was read.
            const saved = await saveNotificationSettings({ [key]: on });
            // The answer has both, but one that crossed another save may be old on that one.
            if (saving.current === 1) queryClient.setQueryData(options.queryKey, saved);
        } catch {
            show(!on);
            setError('Couldn’t save that. Try again.');
        } finally {
            // Both as they are now, once nothing is on its way to change them.
            if (--saving.current === 0)
                void queryClient.invalidateQueries({ queryKey: options.queryKey });
        }
    }

    return (
        <SettingsGroup outlined>
            {webPushSupported() && (
                <Setting
                    label={<label htmlFor="notifications-browser">On this browser</label>}
                    action={
                        <Switch
                            id="notifications-browser"
                            checked={browser}
                            disabled={busy}
                            onCheckedChange={(on) => void setBrowserOn(on)}
                        />
                    }
                />
            )}
            <Setting
                label={<label htmlFor="notifications-shared">Shared with you</label>}
                action={
                    <Switch
                        id="notifications-shared"
                        checked={toggles.shared}
                        onCheckedChange={(on) => void setToggle('shared', on)}
                    />
                }
            />
            <Setting
                label={
                    <label htmlFor="notifications-family">Family invitations and requests</label>
                }
                action={
                    <Switch
                        id="notifications-family"
                        checked={toggles.family}
                        onCheckedChange={(on) => void setToggle('family', on)}
                    />
                }
            />
            {problem && (
                <p role="alert" className="py-3 text-sm text-destructive">
                    {problem}
                </p>
            )}
        </SettingsGroup>
    );
}
