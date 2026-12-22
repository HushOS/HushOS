import { createFileRoute } from '@tanstack/react-router';
import { useSyncExternalStore } from 'react';
import { Segmented, Setting, SettingsGroup } from '@/components/account/settings';
import { useTheme } from '@/components/theme/theme-provider';
import { Switch } from '@/components/ui/switch';
import { setSoundsEnabled, useSoundsEnabled } from '@/lib/platform/sounds';
import type { Theme } from '@/lib/platform/theme';

export const Route = createFileRoute('/_authenticated/app/settings/appearance')({
    head: () => ({ meta: [{ title: 'Appearance · HushOS' }] }),
    component: Appearance,
});

const themes = [
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark' },
    { value: 'system', label: 'Same as this computer' },
] as const satisfies readonly { value: Theme; label: string }[];

/* Whether this computer asks for more contrast (its own accessibility setting), and when that changes. */
const CONTRAST_QUERY = '(prefers-contrast: more)';
const wantsContrast = () => window.matchMedia(CONTRAST_QUERY).matches;
function watchContrast(changed: () => void) {
    const query = window.matchMedia(CONTRAST_QUERY);
    query.addEventListener('change', changed);
    return () => query.removeEventListener('change', changed);
}

/* How HushOS looks and sounds in this browser. */
function Appearance() {
    const { theme, setTheme, contrast, setContrast, isPending, error } = useTheme();
    const sounds = useSoundsEnabled();
    const forced = useSyncExternalStore(watchContrast, wantsContrast, () => false);
    return (
        <SettingsGroup outlined>
            <Setting
                label="Theme"
                below={
                    error && (
                        <p role="alert" className="text-[13px] text-destructive">
                            {error}
                        </p>
                    )
                }
            >
                <Segmented
                    label="Appearance"
                    options={themes}
                    value={theme}
                    disabled={isPending}
                    onChange={setTheme}
                />
            </Setting>
            {/*
             * Off here follows the computer, which may ask for more contrast itself. Then the
             * page is in high contrast whatever this switch was: it shows on, can't be turned
             * off from here, and says whose setting it is.
             */}
            <Setting
                label={<label htmlFor="settings-contrast">High contrast</label>}
                action={
                    <Switch
                        id="settings-contrast"
                        checked={contrast || forced}
                        disabled={isPending || (forced && !contrast)}
                        aria-describedby={
                            forced && !contrast ? 'settings-contrast-forced' : undefined
                        }
                        onCheckedChange={setContrast}
                    />
                }
            >
                {forced && !contrast && (
                    <span id="settings-contrast-forced" className="text-muted-foreground">
                        Set by this computer
                    </span>
                )}
            </Setting>
            <Setting
                label={<label htmlFor="settings-sounds">Interface sounds</label>}
                action={
                    <Switch
                        id="settings-sounds"
                        checked={sounds}
                        onCheckedChange={setSoundsEnabled}
                    />
                }
            />
        </SettingsGroup>
    );
}
