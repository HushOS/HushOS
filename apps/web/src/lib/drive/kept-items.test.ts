import type { KeptOptions, KeptPass } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * When this browser looks at what others' moves and renames replaced. Looked at too often, an editor
 * at work costs the owner a request for each move, and an item nothing can be done about costs them one
 * at every opening for ever; too seldom, a broken folder stays broken.
 */
const world = vi.hoisted(() => ({
    said: null as ((ws: string, kept: { waiting: boolean; head: number }) => void) | null,
    open: true,
    phase: 'ready',
    user: 'maya',
    passes: [] as KeptOptions[],
    answer: (async () => ({})) as (options: KeptOptions) => Promise<Partial<KeptPass>>,
}));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: { onSignedOut: () => {}, open: () => world.open },
    sessionNow: () => () => world.open,
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: world.user }) } },
}));
vi.mock('@/lib/auth/auth-view', () => ({ isLeaving: () => false }));
vi.mock('@/lib/drive/restored', () => ({ noteRestored: () => {} }));
vi.mock('@/lib/drive/rotation', () => ({ changeKeysInTurn: (work: () => unknown) => work() }));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'] },
    onKeptSaid: (listener: typeof world.said) => {
        world.said = listener;
        return () => (world.said = null);
    },
    clientFor: () => ({
        get catalogueState() {
            return { phase: world.phase };
        },
        settleKept: async (_: string, options: KeptOptions) => {
            world.passes.push(options);
            const none = { confirmed: 0, rekeyed: 0, restored: 0, left: 0, more: false };
            return { ...none, next: undefined, ...(await world.answer(options)) };
        },
    }),
}));

const invalidated = vi.fn();
let held: Set<string>;
/* The module as a tab has it: a reload forgets what it held, and not what the browser keeps. */
async function tab() {
    vi.resetModules();
    const kept = await import('./kept-items');
    kept.watchKept({ invalidateQueries: invalidated } as unknown as QueryClient);
    return kept;
}
/* Every drive has its own name, so nothing one test left running is another's. */
let nth = 0;
let ws: string;
const say = (head: number, waiting = true) => world.said!(ws, { waiting, head });
const settle = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    ws = `drive-${++nth}`;
    held = new Set();
    Object.assign(world, { open: true, phase: 'ready', passes: [], answer: async () => ({}) });
    invalidated.mockClear();
    vi.stubGlobal('navigator', {
        locks: {
            request: async (
                name: string,
                _: unknown,
                work: (lock: object | null) => Promise<void>,
            ) => {
                if (held.has(name)) return work(null);
                held.add(name);
                await work({}).finally(() => held.delete(name));
            },
        },
    });
    await tab();
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

test('looks once the drive is drawn, and never when nothing waits', async () => {
    say(5, false);
    await settle();
    world.phase = 'building';
    say(6);
    await settle(30_000);
    expect(world.passes).toHaveLength(0);
    world.phase = 'ready';
    await settle();
    expect(world.passes).toHaveLength(1);
});

test('an editor at work is looked at now and then, not at every word of the feed', async () => {
    world.answer = async () => ({ confirmed: 1 });
    for (let head = 1; head <= 12; head++) {
        say(head);
        await settle(8_000);
    }
    // A minute and a half of one change every eight seconds.
    expect(world.passes.length).toBeGreaterThanOrEqual(2);
    expect(world.passes.length).toBeLessThanOrEqual(4);
    // Nothing anyone sees changed.
    expect(invalidated).not.toHaveBeenCalled();
});

test('goes on from where a bounded pass stopped until nothing is left', async () => {
    const froms: unknown[] = [];
    world.answer = async ({ from }) => {
        froms.push(from);
        return froms.length < 3 ? { restored: 1, more: true, next: `p${froms.length}` } : {};
    };
    say(1);
    await settle(5_000);
    expect(froms).toEqual([undefined, 'p1', 'p2']);
    expect(invalidated).toHaveBeenCalledTimes(1);
});

test('what it can do nothing about is left until the drive changes, across reloads', async () => {
    world.answer = async () => ({ left: 1 });
    say(7);
    await settle();
    expect(world.passes).toHaveLength(1);
    await settle(60_000);
    say(7);
    await settle();
    await tab();
    say(7);
    await settle();
    expect(world.passes).toHaveLength(1);
    say(8);
    await settle();
    expect(world.passes).toHaveLength(2);
});

test('a pass that moved something is followed by another, whatever it left', async () => {
    world.answer = async () => ({ left: 1, confirmed: world.passes.length === 1 ? 3 : 0 });
    say(7);
    await settle(60_000);
    say(7);
    await settle(60_000);
    say(7);
    await settle();
    expect(world.passes).toHaveLength(2);
});

test('leaves a drive another tab is looking at to that one', async () => {
    held.add(`kept-items:${ws}`);
    say(1);
    await settle();
    expect(world.passes).toHaveLength(0);
    held.clear();
    say(1);
    await settle();
    expect(world.passes).toHaveLength(1);
});

test('one that fails is tried again later, and is never taken for nothing to do', async () => {
    world.answer = async () => Promise.reject(new TypeError('Failed to fetch'));
    say(3);
    await settle();
    say(3);
    await settle();
    expect(world.passes).toHaveLength(1);
    await settle(3 * 60_000);
    say(3);
    await settle();
    expect(world.passes).toHaveLength(2);
});

test('ends with the session it began in', async () => {
    world.answer = async () => {
        world.open = false;
        return { more: true, left: 1, next: 'p' };
    };
    say(1);
    await settle(5_000);
    expect(world.passes).toHaveLength(1);
    expect(localStorage.length).toBe(0);
});

test('a family’s keys are replaced after a look that is due, and not kept waiting by a slow one', async () => {
    const { keptFirst } = await tab();
    const order: string[] = [];
    world.phase = 'building';
    say(2);
    world.phase = 'ready';
    world.answer = async () => {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        order.push('looked');
        return {};
    };
    const replaced = keptFirst(ws).then(() => order.push('replaced'));
    await settle(5_000);
    await replaced;
    expect(order).toEqual(['looked', 'replaced']);

    await settle(60_000);
    world.answer = () => new Promise(() => {});
    say(3);
    let done = false;
    void keptFirst(ws).then(() => (done = true));
    await settle(10_000);
    expect(done).toBe(false);
    await settle(10_000);
    expect(done).toBe(true);
});
