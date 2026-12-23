import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CircleIcon } from 'lucide-react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { MenuEntry } from '@/components/drive/node-actions';
import type { Photos } from '@/lib/photos/timeline';

/*
 * Selecting on the page itself (docs/photos-design.md 4.4), by mouse, by finger, by keys and by what a screen
 * reader lists: each reaches the same selections, and what isn't here or isn't settled is in none of them.
 */
vi.mock('@/lib/photos/photos', () => ({
    pictures: { want: () => {}, get: () => null, subscribe: () => () => {} },
}));
const { PhotoGrid } = await import('./photo-grid');
const { usePhotoSelection } = await import('@/lib/photos/selecting');

/* Photos a, b, c… with months of these many; `unsettled` are drawn but not the server's word yet. */
function photosOf(ids: string, counts: number[], unsettled = ''): Photos {
    const at = (photo: number) => ({
        id: ids[photo]!,
        versionId: `${ids[photo]}-1`,
        groupId: null,
        family: null,
        kind: 'picture',
        marks: 0,
        clock: 0,
    });
    return {
        months: counts.map((count, index) => ({
            year: 2024,
            month: 12 - index,
            first: counts.slice(0, index).reduce((sum, n) => sum + n, 0),
            count,
        })),
        count: ids.length,
        at,
        idAt: (photo: number) => ids[photo],
        indexOf: (id: string) => ids.indexOf(id),
        row: () => null,
        settled: (photo: number) =>
            unsettled.includes(ids[photo]!) ? null : ({ id: ids[photo] } as DriveNode),
        clients: [{ want: () => {}, subscribeCatalogue: () => () => {} } as unknown as DriveClient],
    } as unknown as Photos;
}
/* Three in a row of 128px tiles 4px apart, under headings of 48px. */
const WIDTH = 392;
const STEP = 132;
beforeEach(() => {
    // Nothing scrolls here (photo-grid.test.tsx has what stays in place).
    Element.prototype.scrollBy = () => {};
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(WIDTH);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(2_000);
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const opened = vi.fn();
function Page({
    photos,
    scope = 'yours',
    menu = () => null,
}: {
    photos: Photos;
    scope?: string;
    menu?: (photo: number) => MenuEntry[][] | null;
}) {
    const selection = usePhotoSelection(photos, scope, 0);
    return (
        <div style={{ overflowY: 'auto' }}>
            <PhotoGrid
                photos={photos}
                marks={false}
                family={null}
                selection={selection}
                menu={menu}
                onMenu={() => {}}
                viewing={false}
                onOpen={(photo) => opened(photos.idAt(photo))}
            />
            <output>{selection.nodes.map((node) => node.id).join('')}</output>
            <button onClick={selection.clear}>Clear</button>
        </div>
    );
}
const picked = () => screen.getByRole('status').textContent;
const tile = (id: string) => document.querySelector<HTMLElement>(`[data-photo="${id}"]`)!;
const check = (id: string) =>
    within(tile(id).closest<HTMLElement>('[data-tile]')!).getByRole('checkbox', { hidden: true });
/* The middle of a photo of the first month, by its place. */
const middle = (at: number) => ({
    clientX: (at % 3) * STEP + 64,
    clientY: 48 + Math.floor(at / 3) * STEP + 64,
});
const pointer = (type: string, target: Element | Window, over: object) =>
    fireEvent(
        target,
        new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerId: 1,
            pointerType: 'mouse',
            ...over,
        }),
    );

test('a photo opens until something is selected; then each is a switch, and none opens', async () => {
    const user = userEvent.setup();
    render(<Page photos={photosOf('abcdef', [6])} />);
    await user.click(tile('b'));
    expect(opened).toHaveBeenLastCalledWith('b');
    expect(tile('b')).not.toHaveAttribute('aria-pressed');
    opened.mockClear();
    await user.click(check('b'));
    await user.click(tile('d'));
    expect(picked()).toBe('bd');
    expect(tile('d')).toHaveAttribute('aria-pressed', 'true');
    expect(tile('e')).toHaveAttribute('aria-pressed', 'false');
    await user.click(tile('d'));
    await user.click(tile('b'));
    expect(picked()).toBe('');
    expect(opened).not.toHaveBeenCalled();
});

test('Shift and a click, on a photo or on its check, selects up to it from the last one pressed', async () => {
    const user = userEvent.setup();
    render(<Page photos={photosOf('abcdefgh', [8])} />);
    await user.click(check('f'));
    await user.click(check('c'));
    await user.keyboard('{Shift>}');
    await user.click(tile('a'));
    expect(picked()).toBe('abcf');
    await user.click(check('d'));
    expect(picked()).toBe('cdf');
});

test('dragged from a check, what it passes is selected and let go again, and ending where it began presses nothing', () => {
    render(<Page photos={photosOf('abcdefgh', [8])} />);
    fireEvent.click(check('h'));
    pointer('pointerdown', check('b'), middle(1));
    pointer('pointermove', window, middle(4));
    expect(picked()).toBe('bcdeh');
    pointer('pointermove', window, middle(2));
    expect(picked()).toBe('bch');
    pointer('pointermove', window, middle(1));
    pointer('pointerup', window, middle(1));
    // The browser's click where a press ends on what it began on.
    fireEvent.click(check('b'));
    expect(picked()).toBe('bh');
    expect(tile('b')).toHaveFocus();
});

test('a mouse selects from between photos too; a finger only from a check, and scrolls anywhere else', () => {
    render(<Page photos={photosOf('abcdefgh', [8])} />);
    const list = screen.getByRole('region', { name: 'Photos' });
    const gap = { clientX: 130, clientY: 60 };
    pointer('pointerdown', list, { ...gap, pointerType: 'touch' });
    pointer('pointermove', window, { ...middle(4), pointerType: 'touch' });
    pointer('pointerup', window, { ...middle(4), pointerType: 'touch' });
    expect(picked()).toBe('');
    // Nor a mouse from a photo itself, or with its other button.
    pointer('pointerdown', tile('b'), middle(1));
    pointer('pointermove', window, middle(4));
    pointer('pointerdown', list, { ...gap, button: 2 });
    pointer('pointermove', window, middle(4));
    pointer('pointerup', window, { ...middle(4), button: 2 });
    expect(picked()).toBe('');
    pointer('pointerdown', list, gap);
    pointer('pointermove', window, middle(4));
    pointer('pointerup', window, middle(4));
    expect(picked()).toBe('abcde');
    pointer('pointerdown', check('g'), { ...middle(6), pointerType: 'touch' });
    pointer('pointermove', window, { ...middle(7), pointerType: 'touch' });
    pointer('pointerup', window, { ...middle(7), pointerType: 'touch' });
    expect(picked()).toBe('abcdegh');
});

test('photos that arrive above during a drag take nothing from it', () => {
    const { rerender } = render(<Page photos={photosOf('defgh', [5])} />);
    pointer('pointerdown', check('e'), middle(1));
    pointer('pointermove', window, middle(3));
    expect(picked()).toBe('efg');
    rerender(<Page photos={photosOf('abcdefgh', [8])} />);
    expect(picked()).toBe('efg');
    // On to where h is now, and back to e.
    pointer('pointermove', window, middle(7));
    expect(picked()).toBe('efgh');
    pointer('pointermove', window, middle(4));
    pointer('pointerup', window, middle(4));
    expect(picked()).toBe('e');
});

test('a drag whose last photo goes meanwhile ends all the same, and the keys go to no other in its place', () => {
    const { rerender } = render(<Page photos={photosOf('abcdef', [6])} />);
    pointer('pointerdown', check('b'), middle(1));
    pointer('pointermove', window, middle(5));
    rerender(<Page photos={photosOf('abcde', [5])} />);
    pointer('pointerup', window, middle(5));
    expect(picked()).toBe('bcde');
    expect(document.querySelector('[data-photo]:focus')).toBeNull();
    expect(tile('b')).toHaveAttribute('tabindex', '0');
    // Others came above: the one it ended on has moved on.
    pointer('pointerdown', check('b'), middle(1));
    pointer('pointermove', window, middle(2));
    rerender(<Page photos={photosOf('xyabcde', [7])} />);
    pointer('pointerup', window, middle(2));
    expect(tile('c')).toHaveFocus();
});

test('another library begins with nothing selected, and so does this one when it’s back', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Page photos={photosOf('abc', [3])} />);
    await user.click(check('b'));
    expect(picked()).toBe('b');
    rerender(<Page photos={photosOf('bxy', [3])} scope="lee" />);
    expect(picked()).toBe('');
    rerender(<Page photos={photosOf('abc', [3])} />);
    expect(picked()).toBe('');
});

test('a menu asked for on a photo that isn’t confirmed never opens later', () => {
    const entries: MenuEntry[][] = [[{ label: 'Select', icon: CircleIcon, onSelect: () => {} }]];
    const photos = photosOf('abc', [3]);
    const page = (settled: string) => (
        <Page
            photos={photos}
            menu={(photo) => (settled.includes('abc'[photo]!) ? entries : null)}
        />
    );
    const { rerender } = render(page('ab'));
    fireEvent.contextMenu(tile('c'));
    rerender(page('abc'));
    fireEvent.touchStart(tile('a'));
    expect(screen.queryByRole('menu')).toBeNull();
    // Nor again, once the photo it was open on has gone and come back.
    fireEvent.contextMenu(tile('b'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    rerender(page('ac'));
    rerender(page('abc'));
    expect(screen.queryByRole('menu')).toBeNull();
});

test('Shift and the arrows select from the photo they start at, and back', async () => {
    const user = userEvent.setup();
    render(<Page photos={photosOf('abcdefgh', [8])} />);
    act(() => tile('b').focus());
    // Focus alone moves with the arrows, and selects nothing.
    await user.keyboard('{ArrowRight}');
    expect(picked()).toBe('');
    await user.keyboard('{Shift>}{ArrowDown}');
    expect(picked()).toBe('cdef');
    expect(tile('f')).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(picked()).toBe('cde');
    await user.keyboard('{End}');
    expect(picked()).toBe('cdefgh');
    await user.keyboard('{/Shift}{Enter}');
    expect(picked()).toBe('cdefg');
    // From a check that was clicked too, which takes no keys itself.
    await user.click(check('a'));
    await user.keyboard('{Shift>}{ArrowRight}');
    expect(tile('b')).toHaveFocus();
    expect(picked()).toBe('abcdefg');
});

test('the photo with the focus gone, the keys go on from the one in its place, but never from under a dialog', () => {
    const { rerender } = render(<Page photos={photosOf('abcdef', [6])} />);
    act(() => tile('c').focus());
    fireEvent.click(tile('c'));
    rerender(<Page photos={photosOf('abef', [4])} />);
    expect(tile('e')).toHaveFocus();
    rerender(<Page photos={photosOf('ab', [2])} />);
    expect(tile('b')).toHaveFocus();
    act(() => screen.getByRole('button', { name: 'Clear' }).focus());
    rerender(<Page photos={photosOf('a', [1])} />);
    expect(tile('a')).not.toHaveFocus();
});

test('while selecting, each month has all of its photos selected or let go at once', async () => {
    const user = userEvent.setup();
    render(<Page photos={photosOf('abcdefgh', [3, 5])} />);
    const named = (name: string) => screen.queryByRole('button', { name });
    expect(named('Select all in December 2024')).toBeNull();
    await user.click(check('e'));
    await user.click(named('Select all in December 2024')!);
    expect(picked()).toBe('abce');
    await user.click(named('Select all in November 2024')!);
    await user.click(named('Deselect all in December 2024')!);
    expect(picked()).toBe('defgh');
});

test('while the order is a moment behind the rows, no other photo is acted on in a selected one’s place', async () => {
    const user = userEvent.setup();
    const before = photosOf('abc', [3]);
    const { rerender } = render(<Page photos={before} />);
    await user.click(check('b'));
    // The row `b` was in holds `x` now.
    const settled = (photo: number) => (photo === 1 ? { id: 'x' } : before.settled(photo));
    rerender(<Page photos={{ ...before, settled } as Photos} />);
    expect(picked()).toBe('');
});

test('a photo the server hasn’t confirmed isn’t selected until it has, and one that goes is no more', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Page photos={photosOf('abcde', [5], 'c')} />);
    await user.click(check('c'));
    expect(picked()).toBe('');
    // Confirmed a moment later, it isn't one nobody saw selected.
    rerender(<Page photos={photosOf('abcde', [5])} />);
    expect(picked()).toBe('');
    rerender(<Page photos={photosOf('abcde', [5], 'c')} />);
    await user.click(check('a'));
    await user.keyboard('{Shift>}');
    await user.click(tile('d'));
    expect(picked()).toBe('abd');
    expect(tile('c')).toHaveAttribute('aria-pressed', 'false');
    rerender(<Page photos={photosOf('acde', [4])} />);
    expect(picked()).toBe('acd');
    // Another's photos begin with none selected, and so do these again.
    rerender(<Page photos={photosOf('acde', [4])} scope="lee" />);
    expect(picked()).toBe('');
});
