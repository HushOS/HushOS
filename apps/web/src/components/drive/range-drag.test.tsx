import { fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { edgeSpeed, useRangeDrag } from './range-drag';

/* A list picked from by dragging: what begins one, what doesn't, and how it scrolls by itself at an edge. */

test('the list stands still under a drag, and goes faster the nearer it is to an edge', () => {
    const at = (y: number) => edgeSpeed(y, 100, 900);
    expect([at(180), at(500), at(820)]).toEqual([0, 0, 0]);
    expect(at(850)).toBeGreaterThan(0);
    expect(at(880)).toBeGreaterThan(at(850));
    expect(at(120)).toBe(-at(880));
    // Past the edge, over the bar or out of the window, no faster than at it.
    expect(at(2_000)).toBe(at(900));
    expect(at(-50)).toBe(at(100));
});
test('a list lower than two edges still has a middle that stands still', () => {
    expect(edgeSpeed(50, 0, 100)).toBe(0);
    expect(edgeSpeed(95, 0, 100)).toBeGreaterThan(0);
});

const said: string[] = [];
/* Items 10px high, one under the other, scrolled by so many of them. */
const list = { scrolled: 0, pinched: false };
function List() {
    const element = useRef<HTMLDivElement>(null);
    useRangeDrag(element, {
        itemAt: (_x, y) => String(Math.floor(y / 10) + list.scrolled),
        onBegin: (item) => said.push(`from ${item}`),
        onReach: (item) => said.push(`to ${item}`),
        onEnd: (item) => said.push(`end ${item}`),
        off: () => list.pinched,
    });
    return (
        <div ref={element} data-testid="list">
            <div data-own-drag>
                <span>Handle</span>
            </div>
            <a href="#there">Link</a>
            <input type="checkbox" />
        </div>
    );
}
const pointer = (type: string, target: Element | Window, clientY: number, over: object = {}) =>
    fireEvent(
        target,
        new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerId: 1,
            pointerType: 'mouse',
            clientY,
            ...over,
        }),
    );
afterEach(() => {
    said.length = 0;
    list.scrolled = 0;
    list.pinched = false;
    vi.restoreAllMocks();
});

test('what is dragged itself, or pressed, inside the list begins no range', () => {
    render(<List />);
    for (const name of ['Handle', 'Link']) {
        pointer('pointerdown', screen.getByText(name), 5);
        pointer('pointermove', window, 45);
        pointer('pointerup', window, 45);
    }
    expect(said).toEqual([]);
});

test('a press that hardly moves is a press, and another finger neither moves a drag nor ends it', () => {
    render(<List />);
    const between = screen.getByTestId('list');
    pointer('pointerdown', between, 5);
    pointer('pointermove', window, 7);
    pointer('pointerup', window, 7);
    expect(said).toEqual([]);
    pointer('pointerdown', between, 5);
    pointer('pointermove', window, 35);
    pointer('pointermove', window, 95, { pointerId: 2, isPrimary: false });
    pointer('pointerup', window, 95, { pointerId: 2, isPrimary: false });
    pointer('pointermove', window, 38);
    pointer('pointermove', window, 41);
    // Taken by the browser: over, as if let go.
    pointer('pointercancel', window, 41);
    pointer('pointermove', window, 95);
    expect(said).toEqual(['from 0', 'to 3', 'to 4', 'end 4']);
});

test('a drag begins at what was under the press, though the list has scrolled before the pointer moves', () => {
    render(<List />);
    pointer('pointerdown', screen.getByTestId('list'), 5);
    list.scrolled = 2;
    pointer('pointermove', window, 25);
    expect(said).toEqual(['from 0', 'to 4']);
    pointer('pointerup', window, 25);
});

/* WebKit's first press after a drag and drop. */
test('a press that only the mouse’s own event tells of begins a drag, and a tap’s doesn’t', async () => {
    render(<List />);
    const between = screen.getByTestId('list');
    fireEvent.mouseDown(between, { button: 0, clientY: 5 });
    pointer('pointermove', window, 25);
    pointer('pointerup', window, 25);
    expect(said).toEqual(['from 0', 'to 2', 'end 2']);
    said.length = 0;
    pointer('pointerdown', between, 5, { pointerType: 'touch' });
    pointer('pointerup', window, 5, { pointerType: 'touch' });
    // After a finger held for a moment, no longer the same instant.
    await new Promise((resolve) => setTimeout(resolve, 60));
    fireEvent.mouseDown(between, { button: 0, clientY: 5 });
    pointer('pointermove', window, 25);
    expect(said).toEqual([]);
});

test('a wheel turned with the pointer standing still reaches what comes under it, and nothing once it’s over', () => {
    render(<List />);
    const wheel = (by: number) => {
        list.scrolled += by;
        fireEvent.scroll(screen.getByTestId('list'));
    };
    wheel(1);
    pointer('pointerdown', screen.getByTestId('list'), 5);
    pointer('pointermove', window, 25);
    wheel(4);
    pointer('pointerup', window, 25);
    wheel(1);
    expect(said).toEqual(['from 1', 'to 3', 'to 7', 'end 7']);
});

/* Fails if two fingers that take hold of the list go on selecting, or begin to. */
test('a drag ends where two fingers take hold of the list, and none begins under them', () => {
    render(<List />);
    const element = screen.getByTestId('list');
    pointer('pointerdown', element, 5);
    pointer('pointermove', window, 25);
    list.pinched = true;
    pointer('pointermove', window, 55);
    pointer('pointermove', window, 65);
    expect(said).toEqual(['from 0', 'to 2', 'end 2']);
    pointer('pointerup', window, 65);
    pointer('pointerdown', element, 5);
    pointer('pointermove', window, 45);
    expect(said).toHaveLength(3);
});

/* Fails if the finger that stays after a pinch selects from where it had come down. */
test('a second finger takes the first one’s press back', () => {
    render(<List />);
    const element = screen.getByTestId('list');
    pointer('pointerdown', screen.getByRole('checkbox'), 5, { pointerType: 'touch' });
    pointer('pointerdown', element, 45, { pointerType: 'touch', pointerId: 9, isPrimary: false });
    pointer('pointermove', window, 35, { pointerType: 'touch' });
    expect(said).toEqual([]);
});

/* Fails if what a pinch brings under the pointer is selected before the drag has heard of the pinch. */
test('a scroll under a pinch reaches nothing', () => {
    render(<List />);
    const element = screen.getByTestId('list');
    pointer('pointerdown', element, 5);
    pointer('pointermove', window, 25);
    list.pinched = true;
    list.scrolled = 20;
    fireEvent.scroll(element);
    pointer('pointerup', window, 25);
    expect(said).toEqual(['from 0', 'to 2', 'end 2']);
});
