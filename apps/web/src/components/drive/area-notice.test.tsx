import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AreaNotice } from './area-notice';
import type { FamilyArea } from './family-area';

/*
 * The notice above a family folder's list moves every row under it: a key change over in a moment says
 * nothing, and no press on a row has the row moved away beneath it. What asks for attention is said at once.
 */
const SAID = 'Updating this folder';
let folder = 0;
let area: FamilyArea;
beforeEach(() => {
    vi.useFakeTimers();
    area = {
        workspaceId: `folder-${folder++}`,
        write: 'writable',
        rotation: { targetEpoch: 2 },
        recheck: () => {},
    } as FamilyArea;
});
afterEach(() => vi.useRealTimers());

const notice = (waiting: boolean, more: Partial<FamilyArea> = {}) => (
    <AreaNotice area={{ ...area, ...more }} waiting={waiting} />
);
const said = () => screen.queryByText(SAID) !== null;
const later = (ms: number) => void act(() => vi.advanceTimersByTime(ms));

test('a key change is said once it has gone on for five seconds, and gone with it', () => {
    const page = render(notice(true));
    later(4_900);
    expect(said()).toBe(false);
    later(200);
    expect(said()).toBe(true);
    page.rerender(notice(false, { rotation: null }));
    later(0);
    expect(said()).toBe(false);
});

test('one that ends sooner is never said, and the next begins its own wait', () => {
    const page = render(notice(true));
    later(4_000);
    page.rerender(notice(false, { rotation: null }));
    later(10_000);
    expect(said()).toBe(false);
    page.rerender(notice(true, { rotation: { targetEpoch: 3 } }));
    later(4_000);
    expect(said()).toBe(false);
    later(1_100);
    expect(said()).toBe(true);
});

test('a folder opened inside one that has waited says it from its first frame', () => {
    // The folder above, which the change has reached already.
    const above = render(notice(false));
    later(6_000);
    above.unmount();
    render(notice(true));
    expect(said()).toBe(true);
});

test('it neither comes nor goes while a pointer is pressed', () => {
    const page = render(notice(true));
    later(4_900);
    fireEvent.pointerDown(document.body, { pointerId: 1 });
    later(3_000);
    expect(said()).toBe(false);
    fireEvent.pointerUp(document.body, { pointerId: 1 });
    // The click the release makes still finds the row where it was.
    expect(said()).toBe(false);
    later(0);
    expect(said()).toBe(true);
    fireEvent.pointerDown(document.body, { pointerId: 1 });
    page.rerender(notice(false, { rotation: null }));
    later(1_000);
    expect(said()).toBe(true);
    fireEvent.pointerCancel(document.body, { pointerId: 1 });
    later(0);
    expect(said()).toBe(false);
});

test('a change over before the press ends isn’t said after it, nor the next one early', () => {
    const page = render(notice(true));
    fireEvent.pointerDown(document.body, { pointerId: 1 });
    later(6_000);
    page.rerender(notice(false, { rotation: null }));
    page.rerender(notice(true, { rotation: { targetEpoch: 3 } }));
    fireEvent.pointerUp(document.body, { pointerId: 1 });
    later(1_000);
    expect(said()).toBe(false);
    later(4_100);
    expect(said()).toBe(true);
});

test.each([
    ['read-only', 'You can’t change this folder now'],
    ['keys-changed', 'This folder needs checking again'],
] as const)('a folder that is %s says so at once, pressed or not', (write, words) => {
    fireEvent.pointerDown(document.body, { pointerId: 1 });
    render(notice(true, { write }));
    expect(screen.getByText(words)).toBeDefined();
    fireEvent.pointerUp(document.body, { pointerId: 1 });
    later(0);
});
