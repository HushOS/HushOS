import { useSyncExternalStore } from 'react';
import { reach } from '@/lib/platform/reach';

/*
 * Whether there is no way to HushOS: the browser has no network, or a transfer found that nothing is
 * behind the one it has. Uploads and downloads both stop and wait for it on their own; a page only has
 * to say so.
 */
function subscribeOnline(onChange: () => void) {
    const stop = reach.subscribe(onChange);
    window.addEventListener('online', onChange);
    window.addEventListener('offline', onChange);
    return () => {
        stop();
        window.removeEventListener('online', onChange);
        window.removeEventListener('offline', onChange);
    };
}
export function useOffline() {
    return useSyncExternalStore(
        subscribeOnline,
        () => !navigator.onLine || reach.lost(),
        () => false,
    );
}
