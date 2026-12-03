import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useSwipe } from './use-swipe';

/*
 * A 400 pixel viewer with a file on each side, and a finger that lands while the file is still
 * sliding in. jsdom moves nothing on its own, so the content stands where it is put.
 */
const step = vi.fn();
beforeEach(() => {
    step.mockClear();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal(
        'DOMMatrixReadOnly',
        class {
            m41: number;
            constructor(transform: string) {
                this.m41 = Number(/translateX\((-?[\d.]+)px\)/.exec(transform)?.[1] ?? 0);
            }
        },
    );
});
afterEach(() => vi.unstubAllGlobals());

function viewer(at: number) {
    function Viewer() {
        const surface = useSwipe({
            allowed: () => true,
            hasPrevious: true,
            hasNext: true,
            onStep: step,
        });
        return (
            <div ref={surface} data-testid="surface">
                <div />
            </div>
        );
    }
    const surface = render(<Viewer />).getByTestId('surface');
    Object.defineProperty(surface, 'clientWidth', { value: 400 });
    const content = surface.firstElementChild as HTMLElement;
    content.style.transform = `translateX(${at}px)`;
    const touch = (type: string, x: number, t: number) => {
        const event = new Event(type, { bubbles: true });
        const said = {
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
            clientX: x,
            clientY: 9,
        };
        for (const [name, value] of Object.entries({ ...said, timeStamp: t }))
            Object.defineProperty(event, name, { value });
        surface.dispatchEvent(event);
    };
    /* Slowly from `from` to `to`, resting before it lifts unless it is a flick. */
    const drag = (from: number, to: number, flick = false) => {
        touch('pointerdown', from, 0);
        for (let i = 1; i <= 5; i++)
            touch('pointermove', from + ((to - from) * i) / 5, i * (flick ? 10 : 200));
        const shown = content.style.transform;
        touch('pointerup', to, flick ? 55 : 1500);
        return shown;
    };
    return { drag };
}

test('a file caught as it slides in and brought to its place is the one that stays', () => {
    // 200 right of its place; dragged 200 left, slowly, and let go there.
    expect(viewer(200).drag(300, 100)).toBe('');
    expect(step).not.toHaveBeenCalled();
});

test('dragged on past it, or flicked, it goes to the next', () => {
    expect(viewer(200).drag(380, 60)).toBe('translateX(-120px)');
    expect(step.mock.calls).toEqual([[1]]);
    step.mockClear();
    cleanup();
    viewer(200).drag(300, 240, true);
    expect(step.mock.calls).toEqual([[1]]);
});
