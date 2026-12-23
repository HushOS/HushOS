import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { expect, test, vi } from 'vitest';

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
    const { selected, toggle } = useListSelection(IDS, root);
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

test('a drag from a check picks every item up to the pointer beside what was selected, and gives them back', () => {
    window.matchMedia ??= (() => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
    })) as never;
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
