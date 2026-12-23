import type { DriveClient } from '@hushos/drive/client';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { PhotoSelection } from '@/lib/photos/selecting';
import type { Photos } from '@/lib/photos/timeline';

/* What the grid says of each photo, and what it asks for: a family's is always marked, and nothing outlives it. */

const pictures = vi.hoisted(() => ({
    want: vi.fn(),
    get: () => null,
    subscribe: () => () => {},
}));
vi.mock('@/lib/photos/photos', () => ({ pictures }));

const { PhotoGrid } = await import('./photo-grid');
const UNPICKED = { selecting: false } as PhotoSelection;
const LEE = { id: 'lee', name: 'The Lees' };
/* One's own, then one this person's phone put in the family's folder. `named`: as that folder has it. */
function photos(named: string | null): Photos {
    const those = [
        { id: 'mine', groupId: null, family: null },
        { id: 'theirs', groupId: 'lee', family: named },
    ].map((photo) => ({
        ...photo,
        versionId: `${photo.id}-1`,
        kind: 'picture',
        marks: 0,
        clock: 0,
    }));
    return {
        months: [{ year: 2024, month: 6, first: 0, count: 2 }],
        count: 2,
        at: (photo: number) => those[photo],
        indexOf: (id: string) => those.findIndex((photo) => photo.id === id),
        row: (photo: number) => those[photo],
        clients: [{ want: () => {}, subscribeCatalogue: () => () => {} } as unknown as DriveClient],
    } as unknown as Photos;
}
beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(600);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    pictures.want.mockClear();
});
const grid = (those: Photos, family: typeof LEE | null, marks = true) => (
    <div style={{ overflowY: 'auto' }}>
        <PhotoGrid
            photos={those}
            marks={marks}
            family={family}
            selection={{ ...UNPICKED, chosen: new Set() }}
            menu={() => null}
            onMenu={() => {}}
            onOpen={() => {}}
        />
    </div>
);
const names = () =>
    screen.getAllByRole('button').map((tile) => tile.getAttribute('aria-label')!.split(', in ')[1]);

test('a family’s photo is marked before the family is known, by its folder’s own name or without one', () => {
    const { rerender } = render(grid(photos(null), null));
    expect(names()).toEqual([undefined, 'Your family']);
    rerender(grid(photos('Lees'), null));
    expect(names()).toEqual([undefined, 'Lees']);
    rerender(grid(photos('Lees'), LEE));
    expect(names()).toEqual([undefined, 'The Lees']);
    // The family's own page says it once, at the top.
    rerender(grid(photos('Lees'), LEE, false));
    expect(names()).toEqual([undefined, undefined]);
});

test('a video without a picture is told from a photo without one, whether its length is known or not', () => {
    const those = photos(null);
    const one = those.at(0);
    const as = (over: object) =>
        ({
            ...those,
            at: (photo: number) => ({ ...those.at(photo), ...(photo ? {} : over) }),
        }) as Photos;
    const marks = () =>
        [...document.querySelector('[data-photo=mine]')!.querySelectorAll('svg')].map((mark) =>
            [...mark.classList].find((name) => name.startsWith('lucide-')),
        );
    const { rerender } = render(grid(as({}), null));
    expect([one.kind, marks()]).toEqual(['picture', ['lucide-image']]);
    rerender(grid(as({ kind: 'video', lengthMs: 83_000 }), null));
    expect(marks()).toEqual(['lucide-play']);
    expect(document.querySelector('[data-photo=mine]')!.textContent).toBe('1:23');
    rerender(grid(as({ kind: 'video', lengthMs: null }), null));
    expect(marks()).toEqual(['lucide-play']);
});

test('the page left, no picture is wanted any more', () => {
    const { unmount } = render(grid(photos(null), null));
    vi.advanceTimersByTime(1_000);
    expect(pictures.want.mock.lastCall![0]).toHaveLength(2);
    unmount();
    vi.advanceTimersByTime(1_000);
    expect(pictures.want.mock.lastCall![0]).toEqual([]);
});
