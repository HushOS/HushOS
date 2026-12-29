import { beforeEach, expect, test, vi } from 'vitest';

let leave = () => {};
/* A page load after a reload the app made itself, told from every other. `load`: the next document of the tab. */
const load = async (path: string) => {
    window.history.replaceState(null, '', path);
    vi.resetModules();
    const page = await import('./own-reload');
    // The document before is gone, and its listener with it.
    const listens = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => {
        if (type === 'pagehide') leave = listener as () => void;
    });
    page.watchOwnReloads();
    listens.mockRestore();
    return page;
};
beforeEach(() => sessionStorage.clear());

test('the router’s reload for a missing page is the app’s own, once, and the reload after it somebody’s', async () => {
    const first = await load('/app/drive');
    expect(first.openedByItself()).toBe(false);
    sessionStorage.setItem(
        'tanstack_router_reload:Failed to fetch dynamically imported module: /a.js',
        '1',
    );
    leave();
    const second = await load('/app/drive');
    expect(second.openedByItself()).toBe(true);
    // Gone from the app and back in the same page: somebody went there.
    expect(second.openedByItself()).toBe(false);
    leave();
    expect((await load('/app/drive')).openedByItself()).toBe(false);
});

test('a public page that reloaded itself, and led somebody to the app, is somebody', async () => {
    (await load('/pricing')).markOwnReload();
    leave();
    const page = await load('/pricing');
    window.history.replaceState(null, '', '/app');
    expect(page.openedByItself()).toBe(false);
});
