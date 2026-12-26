import type { DriveNode } from '@hushos/drive/client';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ROW_STEP } from '@/lib/viewers/preview-row';
import { PreviewRow } from './preview-row';

beforeEach(() => {
    vi.useFakeTimers();
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
});
afterEach(() => void vi.useRealTimers());

const files = ['a', 'b', 'c'].map(
    (id) => ({ id, name: `${id}.jpg`, metadata: { mime: 'image/jpeg' } }) as unknown as DriveNode,
);
const small = { use: () => null, want: () => {} };
function slid() {
    const said: (string | null)[] = [];
    const { container } = render(
        <PreviewRow
            files={files}
            current={files[0]!}
            place={{ at: 0, of: 3 }}
            small={small}
            ready
            onOver={(node) => said.push(node && node.id)}
            onChange={({ id }) => said.push(`opened ${id}`)}
        />,
    );
    const row = container.querySelector('[aria-hidden]')!;
    const to = (at: number) => {
        row.scrollLeft = at * ROW_STEP;
        fireEvent.scroll(row);
    };
    fireEvent.pointerDown(row, { pointerType: 'pen', button: 0 });
    return { said, row, to };
}

/* Fails if a video begins again, or a large file is read again, each time the row passes it. */
test('the open photo comes back only where the row rests, never as it is passed', () => {
    const { said, row, to } = slid();
    to(0.2);
    expect(said).toEqual([null]);
    to(1);
    to(0);
    expect(said).toEqual([null, 'b', 'a']);
    fireEvent.pointerUp(row);
    act(() => void vi.advanceTimersByTime(1_000));
    expect(said).toEqual([null, 'b', 'a', null]);
});

/* Fails if the small picture stays in the photo's place for good. */
test('a pen whose press the browser takes for scrolling lets go of the row', () => {
    const { said, row, to } = slid();
    fireEvent.pointerCancel(row, { pointerType: 'pen' });
    to(1);
    act(() => void vi.advanceTimersByTime(1_000));
    expect(said).toEqual(['b', 'opened b']);
});

/* Fails if the one slid to opens although the open one was tapped. */
test('a tap on the open photo’s own picture goes back to it', () => {
    const { said, row, to } = slid();
    to(1);
    fireEvent.pointerUp(row);
    fireEvent.click(row, { clientX: -ROW_STEP });
    act(() => void vi.advanceTimersByTime(1_000));
    expect(said).toEqual(['b', null]);
});
