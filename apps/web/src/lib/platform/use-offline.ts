import { useSyncExternalStore } from 'react';

/*
 * Whether the browser has a network. Uploads and downloads both stop and wait for
 * it on their own; a page only has to say so.
 */
function subscribeOnline(onChange: () => void) {
    window.addEventListener('online', onChange);
    window.addEventListener('offline', onChange);
    return () => {
        window.removeEventListener('online', onChange);
        window.removeEventListener('offline', onChange);
    };
}
export function useOffline() {
    return useSyncExternalStore(
        subscribeOnline,
        () => !navigator.onLine,
        () => false,
    );
}
