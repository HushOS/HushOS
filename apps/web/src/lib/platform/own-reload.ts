/*
 * Whether this page came from a reload the app made itself, with nobody there: a public page's after a
 * deploy (release.ts), or the router's for a page whose file a deploy took away (its
 * lazyRouteComponent). The reload leaves a mark in the tab, and the load after it takes that away.
 * Whoever must know that somebody opened HushOS asks here (lib/families/here.ts).
 */
const MARK = 'hushos.own-reload';
/* What the router notes in the tab right before it reloads, one for each missing file. */
const ROUTER_MARK = 'tanstack_router_reload:';

const routerReloads = () =>
    Object.keys(sessionStorage).filter((key) => key.startsWith(ROUTER_MARK)).length;

export function markOwnReload() {
    try {
        sessionStorage.setItem(MARK, '1');
    } catch {
        // Storage refused: the load reads as somebody's.
    }
}

/* Where this document was loaded, before anybody moved on. */
const loadedAt = typeof window === 'undefined' ? '' : window.location.pathname;
let byItself = false;
let watching = false;

/* Once a page load, before anything asks: reads the mark, and notes the router's reload as the page goes. */
export function watchOwnReloads() {
    if (watching || typeof window === 'undefined') return;
    watching = true;
    try {
        byItself = sessionStorage.getItem(MARK) !== null;
        sessionStorage.removeItem(MARK);
        const before = routerReloads();
        window.addEventListener('pagehide', () => {
            if (routerReloads() > before) markOwnReload();
        });
    } catch {
        // Storage refused: the router can't note its reload either, and then makes none.
    }
}

/*
 * Whether the app came on screen through such a reload. Asked as it does, and true once: whoever leaves
 * the app and comes back to it went there, and so did whoever reached it from a public page.
 */
export function openedByItself() {
    watchOwnReloads();
    const answer = byItself && loadedAt.startsWith('/app');
    byItself = false;
    return answer;
}
