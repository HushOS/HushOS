import type { DriveClient } from '@hushos/drive/client';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
        idAt: (photo: number) => those[photo]!.id,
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
const grid = (
    those: Photos,
    family: typeof LEE | null,
    marks = true,
    over: Partial<Parameters<typeof PhotoGrid>[0]> = {},
) => (
    <div style={{ overflowY: 'auto' }}>
        <PhotoGrid
            photos={those}
            marks={marks}
            family={family}
            menu={() => null}
            onMenu={() => {}}
            viewing={false}
            onOpen={() => {}}
            {...over}
            selection={{ ...UNPICKED, chosen: new Set(), ...over.selection }}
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

describe('photos that come in above', () => {
    // The page's title is above the photos.
    const TOP = -60;
    let scrolled = TOP;
    beforeEach(() => {
        scrolled = TOP;
        Element.prototype.scrollBy = (({ top }: { top: number }) =>
            void (scrolled += top)) as never;
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
            this: HTMLElement,
        ) {
            return new DOMRect(0, this.tagName === 'SECTION' ? -scrolled : 0, 600, 600);
        });
    });
    /* One month in rows of five: `above` photos that came in, then a to j, then `below` more. */
    const month = (above: number, below = 0) => {
        const ids = 'a b c d e f g h i j'.split(' ');
        ids.unshift(...Array.from({ length: above }, (_, n) => `new${n}`));
        ids.push(...Array.from({ length: below }, (_, n) => `old${n}`));
        return {
            ...photos(null),
            months: [{ year: 2024, month: 6, first: 0, count: ids.length }],
            count: ids.length,
            at: (photo: number) => ({ ...photos(null).at(0), id: ids[photo]! }),
            idAt: (photo: number) => ids[photo]!,
            row: () => null,
            indexOf: (id: string) => ids.indexOf(id),
        } as unknown as Photos;
    };
    const tile = (id: string) => document.querySelector<HTMLElement>(`[data-photo=${id}]`)!;
    /* Where a photo is on the screen. */
    const place = (id: string) =>
        Math.round(parseFloat(tile(id).closest<HTMLElement>('[data-tile]')!.style.top) - scrolled);
    const scrollTo = (top: number) => {
        scrolled = top;
        fireEvent.scroll(document.querySelector('section')!.parentElement!);
        vi.advanceTimersByTime(50);
    };

    test('are at the top of the page for whoever has done nothing there, or no more', () => {
        const { rerender } = render(grid(month(0), null));
        rerender(grid(month(5), null));
        expect([scrolled, place('new0') < place('a')]).toEqual([TOP, true]);
        // Down, back up, and the focus let go of.
        scrollTo(100);
        act(() => tile('a').focus());
        scrollTo(TOP);
        act(() => tile('a').blur());
        rerender(grid(month(10), null));
        expect(scrolled).toBe(TOP);
    });

    test.each<[string, () => void, Parameters<typeof grid>[3]?]>([
        ['has scrolled', () => scrollTo(100)],
        ['has the focus on a photo of the second row', () => act(() => tile('g').focus())],
        ['has a photo open', () => {}, { viewing: true }],
        ['has selected one', () => {}, { selection: { selecting: true } as PhotoSelection }],
        ['has a finger or a button down', () => void fireEvent.pointerDown(tile('b'))],
        ['has a menu open', () => void fireEvent.contextMenu(tile('b')), { menu: () => [] }],
    ])('move nothing for somebody who %s, however often', (_who, begin, over) => {
        const { rerender } = render(grid(month(0), null, true, over));
        begin();
        const looked = scrolled < 0 ? 'f' : 'a';
        const stood = place(looked);
        rerender(grid(month(5), null, true, over));
        expect(place(looked)).toBe(stood);
        // Between it and those that came in before.
        rerender(grid(month(10, 5), null, true, over));
        expect(place(looked)).toBe(stood);
        window.dispatchEvent(new Event('pointerup'));
    });

    test('the one pressed stays where it is, not the one with the focus: by its check too', () => {
        for (const check of [false, true]) {
            const { rerender, unmount } = render(grid(month(0), null));
            act(() => tile('a').focus());
            const [first, stood] = [place('a'), place('e')];
            const pressed = check ? tile('e').parentElement!.querySelector('input')! : tile('e');
            fireEvent.pointerDown(pressed);
            // The first of the row stays in it; the last goes to the next.
            rerender(grid(month(3), null));
            expect(place('e')).toBe(stood);
            expect(place('a')).toBeLessThan(first);
            window.dispatchEvent(new Event('pointerup'));
            unmount();
            scrolled = TOP;
        }
    });

    test('a drag begins at the one pressed, though it is in another column by then', () => {
        const begin = vi.fn();
        const over = {
            selection: { begin, setDragging: () => {}, rangeTo: () => {} },
        } as unknown as Parameters<typeof grid>[3];
        const { rerender } = render(grid(month(0), null, true, over));
        const check = tile('b').parentElement!.querySelector('input')!;
        const [x, y] = [150, place('b') + 10];
        const pointer = { pointerId: 1, isPrimary: true, button: 0, pointerType: 'mouse' };
        fireEvent.pointerDown(check, { ...pointer, clientX: x, clientY: y });
        rerender(grid(month(2), null, true, over));
        fireEvent.pointerMove(check, { ...pointer, clientX: x, clientY: y + 20 });
        expect(begin).toHaveBeenCalledExactlyOnceWith('b');
        fireEvent.pointerUp(check, pointer);
    });

    test('the one with the focus stays where it is when those beside it move on by a row', () => {
        const { rerender } = render(grid(month(0), null));
        act(() => tile('e').focus());
        const stood = place('e');
        rerender(grid(month(3), null));
        expect([place('a'), place('e')]).toEqual([stood - (place('e') - place('a')), stood]);
        expect(place('a')).toBeLessThan(stood);
        // Further than the page draws.
        rerender(grid(month(200), null));
        expect(place('e')).toBe(stood);
        expect(tile('e')).toHaveFocus();
    });
});

test('the page left, no picture is wanted any more', () => {
    const { unmount } = render(grid(photos(null), null));
    vi.advanceTimersByTime(1_000);
    expect(pictures.want.mock.lastCall![0]).toHaveLength(2);
    unmount();
    vi.advanceTimersByTime(1_000);
    expect(pictures.want.mock.lastCall![0]).toEqual([]);
});
