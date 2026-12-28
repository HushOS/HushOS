import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';

/* Which albums' fronts are fetched: a family may have hundreds, and what is wanted is never let go of. */

const world = vi.hoisted(() => ({
    wanted: [] as string[],
    here: true,
    said: [] as string[],
    chooseCover: async () => {},
}));
vi.mock('@/lib/account/device-session', async (original) => ({
    ...(await original<object>()),
    sessionNow: () => () => world.here,
}));
vi.mock('@/components/ui/toast', () => ({
    toast: { add: ({ title }: { title: string }) => world.said.push(title) },
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/photos/photos', () => ({
    pictures: {
        want: (rows: { id: string }[]) => {
            const mine = rows.map(({ id }) => id);
            world.wanted = mine;
            return () => {
                if (world.wanted === mine) world.wanted = [];
            };
        },
        subscribe: () => () => {},
        get: () => null,
    },
}));
vi.mock('@/lib/drive/drive', () => ({
    driveError: String,
    invalidateFolders: async () => {},
    writableClientFor: () => world,
}));
vi.mock('@tanstack/react-router', () => ({
    Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
/* What a scroll says of each front. */
let watched: Map<string, Element>;
let say: (seen: Record<string, boolean>) => void;
beforeEach(() => {
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            constructor(callback: (seen: { target: Element; isIntersecting: boolean }[]) => void) {
                watched = new Map();
                say = (seen) =>
                    act(() =>
                        callback(
                            Object.entries(seen).map(([id, isIntersecting]) => ({
                                target: watched.get(id)!,
                                isIntersecting,
                            })),
                        ),
                    );
            }
            observe(element: HTMLElement) {
                watched.set(element.dataset.front!, element);
            }
            disconnect() {}
        },
    );
});
afterEach(() => vi.unstubAllGlobals());

const { AlbumsGrid, changeCover } = await import('./albums');

test('only the fronts in sight are fetched, the ones scrolled past are let go of, and all as the page goes', () => {
    const albums = Array.from({ length: 200 }, (_, at) => ({
        folder: { id: `album-${at}`, name: `Album ${at}` },
        settled: true,
        count: 1,
        cover: at === 1 ? null : at,
    }));
    const photos = {
        clients: [],
        idAt: (photo: number) => `photo-${photo}`,
        at: (photo: number) => ({ versionId: `version-${photo}` }),
        row: (photo: number) => ({ id: `photo-${photo}` }),
    };
    const { unmount } = render(<AlbumsGrid photos={photos as never} albums={albums as never} />);
    expect(watched.size).toBe(200);
    say({ 'album-0': true, 'album-1': true, 'album-2': true, 'album-3': false });
    expect(world.wanted).toEqual(['photo-0', 'photo-2']);
    say({ 'album-0': false, 'album-3': true });
    expect(world.wanted).toEqual(['photo-2', 'photo-3']);
    unmount();
    expect(world.wanted).toEqual([]);
});

test('how a cover’s change went is said only in the session it began in', async () => {
    const change = () => changeCover(null as never, { id: 'lake' } as never, 'photo');
    await change();
    expect(world.said).toEqual(['Cover changed']);
    for (const chooseCover of [async () => {}, async () => Promise.reject(new Error('Offline.'))]) {
        Object.assign(world, { here: true, chooseCover, said: [] });
        const changing = change();
        world.here = false;
        await changing;
        expect(world.said).toEqual([]);
    }
});
