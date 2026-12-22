import { Link, useRouter } from '@tanstack/react-router';
import { ArrowLeftIcon } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';

declare module '@tanstack/react-router' {
    interface HistoryState {
        /* How many entries back the page above this one is, when it was opened from there. */
        settingsUp?: number;
    }
}

/*
 * The way up from a section to the list, and from the recovery phrase to its section. Opened from
 * there, it goes back to that entry, so the browser's own Back then leads out of Settings, to where
 * the person came from; opened from anywhere else, the page above takes this one's place.
 */
export function SettingsUp({
    to,
    label,
}: {
    to: '/app/settings' | '/app/settings/security';
    label: string;
}) {
    const router = useRouter();
    return (
        <Link
            to={to}
            replace
            aria-label={label}
            className={buttonVariants({ variant: 'ghost', size: 'icon', className: '-ml-2' })}
            onClick={(event) => {
                const up = router.state.location.state.settingsUp;
                if (!up || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                router.history.go(-up);
            }}
        >
            <ArrowLeftIcon />
        </Link>
    );
}
