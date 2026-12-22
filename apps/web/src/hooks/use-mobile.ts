import { useSyncExternalStore } from 'react';

/* Whether `query` matches; false on the server and the first client render, which hydrate alike. */
export function useMediaQuery(query: string) {
    return useSyncExternalStore(
        (onChange) => {
            const media = window.matchMedia(query);
            media.addEventListener('change', onChange);
            return () => media.removeEventListener('change', onChange);
        },
        () => window.matchMedia(query).matches,
        () => false,
    );
}

/*
 * Tailwind's `md` and `lg` exactly, in rem, so a script and a class never disagree on which
 * layout is up: both move with the browser's font size (768 and 1024px only at the default 16px).
 */
export function useIsMobile() {
    return useMediaQuery('(width < 48rem)');
}

/* Between a phone and a desk. */
export function useIsTablet() {
    return useMediaQuery('(48rem <= width < 64rem)');
}

export function useIsDesktop() {
    return useMediaQuery('(min-width: 64rem)');
}
