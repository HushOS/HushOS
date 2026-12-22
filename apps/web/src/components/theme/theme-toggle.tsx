import { cn } from 'cn';
import { MonitorIcon, MoonIcon, SunIcon } from 'lucide-react';

import { useTheme } from '@/components/theme/theme-provider';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export const themeOptions = {
    light: { label: 'Light', icon: SunIcon },
    dark: { label: 'Dark', icon: MoonIcon },
    system: { label: 'System', icon: MonitorIcon },
} as const;

/* Radio items for the appearance choice, shared by the header and the profile menu. */
export function ThemeRadioItems() {
    const { theme, setTheme } = useTheme();
    return (
        <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
            <DropdownMenuLabel>Appearance</DropdownMenuLabel>
            {Object.entries(themeOptions).map(([value, { label, icon: OptionIcon }]) => (
                <DropdownMenuRadioItem
                    key={value}
                    value={value}
                    closeOnClick
                    className="whitespace-nowrap"
                >
                    <OptionIcon aria-hidden="true" />{' '}
                    {value === 'system' ? 'Same as this computer' : label}
                </DropdownMenuRadioItem>
            ))}
        </DropdownMenuRadioGroup>
    );
}

/* The site's appearance control: quiet words at the footer's end and in the phone menu. */
export function AppearanceMenu({ className }: { className?: string }) {
    const { isPending, error } = useTheme();
    return (
        <div className="relative flex">
            <DropdownMenu>
                <DropdownMenuTrigger
                    className={cn(
                        'flex cursor-pointer items-center rounded-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring aria-expanded:text-foreground disabled:opacity-50',
                        className,
                    )}
                    disabled={isPending}
                    aria-busy={isPending}
                >
                    Light, dark or automatic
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
