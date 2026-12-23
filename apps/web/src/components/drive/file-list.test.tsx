import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { beforeAll, expect, test, vi } from 'vitest';
import type { ItemsIn } from './file-list';

vi.mock('@/components/drive/frozen-line', () => ({
    FrozenLine: () => null,
    useFrozen: () => false,
}));
vi.mock('@/components/drive/restored-line', () => ({
    LineWithTags: () => null,
    RestoredLine: () => null,
    useRestoredLine: () => ({ restored: null, id: undefined }),
}));
vi.mock('@/components/drive/sharing/unverified-mark', () => ({ UnverifiedMark: () => null }));
const { CornerCheck, useListSelection } = await import('./file-list');

/* Home's two lists as one: `b` stands in both, and `new` isn't settled, so nothing can be done with it. */
const DRAWN = ['a', 'b', 'new', 'c', 'b', 'd'];
const IDS = DRAWN.filter((id) => id !== 'new');
function List() {
    const root = useRef<HTMLDivElement>(null);
    const { selected, toggle, moveFocus } = useListSelection(IDS, root);
    return (
        <div ref={root}>
            <input type="checkbox" aria-label="Something else" />
            {DRAWN.map((id, at) => (
                <div
                    key={at}
                    data-node-id={id}
                    ref={(row) => {
                        // Ten pixels each, one under the other.
                        if (row) row.getBoundingClientRect = () => new DOMRect(0, at * 10, 100, 10);
                    }}
                >
                    <CornerCheck
                        name={`${id}${at}`}
                        checked={selected.has(id)}
                        revealed
                        onToggle={() => toggle(id)}
                        className=""
                        iconClassName=""
                    />
                </div>
            ))}
            <button type="button" onClick={() => moveFocus(1, true)}>
                Shift and down
            </button>
            <output>
                {IDS.filter((id, at) => selected.has(id) && IDS.indexOf(id) === at).join()}
            </output>
        </div>
    );
}
const pointer = (type: string, target: Element | Window, at: number, pointerType = 'mouse') =>
    act(() => {
        fireEvent(
            target,
            new PointerEvent(type, {
                bubbles: true,
                isPrimary: true,
                pointerId: 1,
                pointerType,
                clientX: 50,
                clientY: at * 10 + 5,
            }),
        );
    });
const check = (at: number) => screen.getByRole('checkbox', { name: `Select ${DRAWN[at]}${at}` });
const picked = () => screen.getByRole('status').textContent;

beforeAll(() => {
    window.matchMedia ??= (() => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
    })) as never;
    Element.prototype.scrollIntoView = () => {};
});

test('a drag from a check picks every item up to the pointer beside what was selected, and gives them back', () => {
    for (const by of ['mouse', 'touch']) {
        const { unmount } = render(<List />);
        fireEvent.click(check(0));
        pointer('pointerdown', check(3), 3, by);
        // Far under the list is its last item.
        pointer('pointermove', window, 40, by);
        // From `c` on, by the second of `b`'s rows: the first is above where the drag began.
        expect(picked()).toBe('a,b,c,d');
        pointer('pointermove', window, 3.2, by);
        expect(picked()).toBe('a,c');
        // Over the one that isn't settled, up to it.
        pointer('pointermove', window, 1, by);
        expect(picked()).toBe('a,b,c');
        pointer('pointerup', window, 1, by);
        unmount();
    }
});

test('a drag from any other checkbox in the list picks nothing', () => {
    render(<List />);
    pointer('pointerdown', screen.getByRole('checkbox', { name: 'Something else' }), 0);
    pointer('pointermove', window, 3);
    pointer('pointerup', window, 3);
    expect(picked()).toBe('');
});

test('Shift and an arrow go on from where a drag ended, back to where it began', async () => {
    render(<List />);
    pointer('pointerdown', check(0), 0);
    pointer('pointermove', window, 1);
    pointer('pointerup', window, 1);
    expect(picked()).toBe('a,b');
    // The click a drag ends with is no press: this one comes after it.
    await new Promise((resolve) => setTimeout(resolve));
    fireEvent.click(screen.getByRole('button', { name: 'Shift and down' }));
    expect(picked()).toBe('a,b,c');
});

/* A folder that draws only what is on the screen, with uploads on their way in the middle of it. */
const ON_THEIR_WAY = Array.from({ length: 40 }, (_, at) => `up${at}`);
const FOLDER = ['a', 'b', 'c', ...ON_THEIR_WAY, 'd', 'e'];
const SETTLED = ['a', 'b', 'c', 'd', 'e'];
function Folder({ seen }: { seen: string[] }) {
    const root = useRef<HTMLDivElement>(null);
    const itemsIn = useRef<ItemsIn | null>(({ top }) => {
        const under = FOLDER[Math.floor(top / 10)];
        return under === undefined ? [] : [under];
    });
    const { selected } = useListSelection(SETTLED, root, itemsIn, FOLDER);
    return (
        <div ref={root}>
            {FOLDER.filter((id) => seen.includes(id)).map((id) => (
                <div
                    key={id}
                    {...{ [id.startsWith('up') ? 'data-pending-row' : 'data-node-id']: id }}
                    ref={(row) => {
                        const at = FOLDER.indexOf(id);
                        if (row) row.getBoundingClientRect = () => new DOMRect(0, at * 10, 100, 10);
                    }}
                >
                    <input type="checkbox" aria-label={id} />
                </div>
            ))}
            <output>{[...selected].join()}</output>
        </div>
    );
}
test('a drag over uploads on their way picks what it passed, though only its first item is still drawn', () => {
    const { rerender } = render(<Folder seen={['a', 'b', 'c', 'up0']} />);
    pointer('pointerdown', screen.getByRole('checkbox', { name: 'a' }), 0);
    rerender(<Folder seen={['a', 'up19', 'up20', 'up21']} />);
    pointer('pointermove', window, 23);
    expect(picked()).toBe('a,b,c');
    // Past the end of the list, the nearest is what is drawn there.
    rerender(<Folder seen={['a', 'up38', 'up39']} />);
    pointer('pointermove', window, 60);
    expect(picked()).toBe('a,b,c');
    pointer('pointermove', window, 43);
    expect(picked()).toBe('a,b,c,d');
    pointer('pointerup', window, 43);
});

test('a row dragged by its check is never moved, whatever was heard of the press; by the rest of it it is', () => {
    render(<List />);
    const row = check(3).closest('[data-node-id]')!;
    check(3).getBoundingClientRect = () => new DOMRect(0, 30, 20, 10);
    const dragged = (clientX: number) =>
        fireEvent(
            row,
            new MouseEvent('dragstart', { bubbles: true, cancelable: true, clientX, clientY: 35 }),
        );
    expect(dragged(60)).toBe(true);
    expect(dragged(10)).toBe(false);
    // WebKit's first press after a drag and drop: the mouse's own event alone.
    fireEvent.mouseDown(check(3), { button: 0, clientX: 10, clientY: 35 });
    expect(dragged(60)).toBe(false);
    pointer('pointermove', window, 5);
    pointer('pointerup', window, 5);
    expect(picked()).toBe('b,c,d');
});
