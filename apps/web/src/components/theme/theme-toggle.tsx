import { cn } from 'cn';
import { MonitorIcon, MoonIcon, SunIcon } from 'lucide-react';

import { useTheme } from '@/components/theme/theme-provider';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { segmentOn, segmentTrack } from '@/components/ui/segment';
import type { Theme } from '@/lib/platform/theme';

const themeOptions = {
    light: { label: 'Light', icon: SunIcon },
    dark: { label: 'Dark', icon: MoonIcon },
    system: { label: 'Automatic', icon: MonitorIcon },
} as const satisfies Record<Theme, unknown>;

function ThemeRadioItems() {
    const { theme, setTheme } = useTheme();
    return (
        <DropdownMenuRadioGroup value={theme} onValueChange={setTheme} aria-label="Theme">
            {Object.entries(themeOptions).map(([value, { label, icon: OptionIcon }]) => (
                <DropdownMenuRadioItem
                    key={value}
                    value={value}
                    closeOnClick
                    className="whitespace-nowrap"
                >
                    <OptionIcon aria-hidden="true" /> {label}
                </DropdownMenuRadioItem>
            ))}
        </DropdownMenuRadioGroup>
    );
}

/* The theme in the site's footer: one quiet word that opens the choice. */
export function AppearanceMenu({ className }: { className?: string }) {
    const { theme, isPending, error } = useTheme();
    const { icon: ThemeIcon } = themeOptions[theme];
    return (
        <div className="relative flex">
            <DropdownMenu>
                <DropdownMenuTrigger
                    className={cn(
                        'flex cursor-pointer items-center gap-1.5 rounded-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring aria-expanded:text-foreground disabled:opacity-50',
                        className,
                    )}
                    disabled={isPending}
                    aria-busy={isPending}
                >
                    <ThemeIcon className="size-4" aria-hidden="true" /> Theme
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={4} className="w-auto min-w-44">
                    <ThemeRadioItems />
                </DropdownMenuContent>
            </DropdownMenu>
            {error && (
                <Alert
                    variant="destructive"
                    className="absolute right-0 bottom-full z-50 mb-2 w-64 shadow-overlay"
                >
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            )}
        </div>
    );
}

/* The theme in the site's phone menu: a setting's own row, so it can't be read as one more page. */
export function ThemeRow({ className }: { className?: string }) {
    const { theme, setTheme, isPending, error } = useTheme();
    return (
        <div className={className}>
            <div className="flex min-h-[50px] items-center justify-between gap-4">
                <span className="text-base text-muted-foreground" aria-hidden="true">
                    Theme
                </span>
                <fieldset className={cn('m-0 flex gap-1 rounded-md border-0 p-1', segmentTrack)}>
                    <legend className="sr-only">Theme</legend>
                    {(Object.keys(themeOptions) as Theme[]).map((value) => (
                        <button
                            key={value}
                            type="button"
                            aria-pressed={theme === value}
                            disabled={isPending}
                            onClick={() => setTheme(value)}
                            className={cn(
                                'h-9 cursor-pointer rounded-sm px-2.5 text-sm font-semibold whitespace-nowrap outline-none focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid disabled:cursor-default',
                                theme === value ? segmentOn : 'text-muted-foreground',
                            )}
                        >
                            {themeOptions[value].label}
                        </button>
                    ))}
                </fieldset>
            </div>
            {error && (
                <p role="alert" className="text-[13px] text-destructive">
                    {error}
                </p>
            )}
        </div>
    );
}
