import type { KeptOptions, KeptPass, ReplacedOptions, ReplacedPass } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * When this browser looks at what others' moves and renames replaced. Looked at too often, an editor
 * at work costs the owner a request for each move, and an item nothing can be done about costs them one
 * at every opening for ever; too seldom, a broken folder stays broken.
 */
const world = vi.hoisted(() => ({
    said: null as
        | ((ws: string, kept: { waiting: boolean; replaced: boolean; head: number }) => void)
        | null,
    forgotten: null as ((ws: string) => void) | null,
    family: null as string | null,
    marksOf: [] as string[],
    open: true,
    phase: 'ready',
    user: 'maya',
    passes: [] as KeptOptions[],
    walk: (async () => 'rekeyed') as () => Promise<string>,
    /* Whether each was said to have waited, so what another tab gave new keys isn't given them again. */
    waited: [] as unknown[],
    /* What was said to have been walked here (lib/drive/rotation.ts), which a test waits on. */
    counted: 0,
    /* What this tab walks of its own drive: the queue of lib/drive/rotation.ts. */
    turn: Promise.resolve() as Promise<unknown>,
    answer: (async () => ({})) as (options: KeptOptions) => Promise<Partial<KeptPass>>,
    comparisons: [] as ReplacedOptions[],
    reach: '1.1',
    compares: (async () => ({})) as (options: ReplacedOptions) => Promise<Partial<ReplacedPass>>,
}));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: { onSignedOut: () => {}, open: () => world.open },
    sessionNow: () => () => world.open,
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: world.user }) } },
}));
vi.mock('@/lib/auth/auth-view', () => ({ isLeaving: () => false }));
vi.mock('@/lib/drive/restored', () => ({
    noteRestored: () => {},
    forgetRestoredIn: (ws: string) => void world.marksOf.push(ws),
}));
vi.mock('@/lib/drive/rotation', () => ({
    changeKeysInTurn: (work: () => Promise<unknown>) => (world.turn = world.turn.then(work, work)),
    countFinishedRotation: () => {
        world.counted++;
    },
}));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'] },
    onKeptSaid: (listener: typeof world.said) => {
        world.said = listener;
        return () => (world.said = null);
    },
    onSpaceForgotten: (listener: typeof world.forgotten) => {
        world.forgotten = listener;
        return () => {};
    },
    groupOfSpace: () => world.family,
    clientFor: () => ({
        changeKeptKeys: (_node: unknown, waited: unknown) => {
            world.waited.push(waited);
            return world.walk();
        },
        tryAgain: () => world.walk(),
        get catalogueState() {
            return { phase: world.phase };
        },
        settleKept: async (_: string, options: KeptOptions) => {
            world.passes.push(options);
            const none = { confirmed: 0, rekeyed: 0, restored: 0, left: 0 };
            const leftAt = new Map<string, number>();
            const ends = { retry: false, more: false, next: undefined };
            return { ...none, leftAt, ...ends, ...(await world.answer(options)) };
        },
        replacedReach: async () => world.reach,
        settleReplaced: async (_: string, options: ReplacedOptions) => {
            // As it was asked: what the looks leave goes into the same map.
            const known = options.known && {
                ...options.known,
                items: new Map(options.known.items),
            };
            world.comparisons.push({ ...options, known });
            const none = { confirmed: 0, restored: 0, left: 0, leftAt: new Map<string, number>() };
            const ends = { retry: false, more: false, next: undefined, reach: world.reach };
            return { ...none, ...ends, ...(await world.compares(options)) };
        },
    }),
}));

const invalidated = vi.fn();
let held: Set<string>;
let queues: Map<string, Promise<unknown>>;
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
const say = (head: number, waiting = true, replaced = false) =>
    world.said!(ws, { waiting, replaced, head });
const settle = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    ws = `drive-${++nth}`;
    held = new Set();
    queues = new Map();
    Object.assign(world, { open: true, phase: 'ready', passes: [], marksOf: [], family: null });
    Object.assign(world, {
        comparisons: [],
        reach: '1.1',
        waited: [],
        turn: Promise.resolve(),
        counted: 0,
    });
    world.answer = async () => ({});
    world.compares = async () => ({});
    invalidated.mockClear();
    vi.stubGlobal('navigator', {
        locks: {
            request: async (name: string, ...rest: unknown[]) => {
                const work = rest.at(-1) as (lock: object | null) => Promise<unknown>;
                if (rest.length > 1 && held.has(name)) return work(null);
                const before = queues.get(name);
                const turn = (async () => {
                    await before?.catch(() => {});
                    held.add(name);
                    return work({}).finally(() => held.delete(name));
                })();
                queues.set(name, turn);
                return turn;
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

test('what failed for a passing reason is looked at again with nothing changed, after a longer rest each time', async () => {
    world.answer = async () => ({ left: 1, retry: true });
    const looksIn = async (minutes: number) => {
        const before = world.passes.length;
        for (let at = 0; at < minutes * 60_000; at += 8_000) {
            say(7);
            await settle(8_000);
        }
        return world.passes.length - before;
    };
    expect(await looksIn(5)).toBeGreaterThanOrEqual(2);
    expect(await looksIn(60)).toBeLessThanOrEqual(8);
    // Nor does a reload keep it from being looked at.
    await tab();
    expect(await looksIn(1)).toBe(1);
});

test('looks that come to nothing are further and further apart, and close together again once one does', async () => {
    world.answer = async () => ({ left: 1 });
    let head = 0;
    /* One change every eight seconds, as in a busy drive: how many looks in so many minutes. */
    const looksIn = async (minutes: number) => {
        const before = world.passes.length;
        for (let at = 0; at < minutes * 60_000; at += 8_000) {
            say(++head);
            await settle(8_000);
        }
        return world.passes.length - before;
    };
    expect(await looksIn(60)).toBeLessThanOrEqual(12);
    // Never given up on, either.
    expect(await looksIn(30)).toBeGreaterThanOrEqual(2);
    world.answer = async () => ({ confirmed: 1 });
    await looksIn(11);
    expect(await looksIn(10)).toBeGreaterThanOrEqual(10);
});

test('what was left is handed to the next look with the number it stood at, and dropped once it is gone', async () => {
    const known = () => Object.fromEntries(world.passes.at(-1)!.known!);
    const numbers = [
        { a: 4, b: 5 },
        { b: 9, c: 2 },
    ];
    let nthPass = 0;
    world.answer = async () => {
        const at = numbers[nthPass++];
        if (!at) return {};
        return { left: 2, leftAt: new Map(Object.entries(at)), more: nthPass === 1, next: 'p' };
    };
    say(1);
    await settle(5_000);
    // The second pass of that look was told what the first one found.
    expect(known()).toEqual({ a: 4, b: 9, c: 2 });
    await settle(120_000);
    await tab();
    say(2);
    await settle();
    expect(known()).toEqual({ a: 4, b: 9, c: 2 });
    // That look found none of them: they are settled.
    await settle(120_000);
    say(3);
    await settle();
    expect(known()).toEqual({});
});

test('a family folder that is gone takes with it all that was remembered of it', async () => {
    world.answer = async () => ({ left: 1, leftAt: new Map([['a', 4]]) });
    say(1);
    await settle();
    expect(localStorage.length).toBe(1);
    world.forgotten!(ws);
    expect([localStorage.length, world.marksOf]).toEqual([0, [ws]]);
});

test('in a family folder, waits for the walk this browser has running there', async () => {
    world.family = 'holm';
    const order: string[] = [];
    world.walk = async () => {
        order.push('item');
        return 'rekeyed';
    };
    const { folderWalkLock } = await import('./folder-walk-lock');
    let walked!: () => void;
    const walking = folderWalkLock(ws, async () => {
        await new Promise<void>((resolve) => (walked = resolve));
        order.push('folder');
    });
    world.answer = async ({ changeKeys }) => {
        await changeKeys({ id: 'a', workspaceId: ws } as never);
        return { rekeyed: 1 };
    };
    say(1);
    await settle(5_000);
    expect(order).toEqual([]);
    walked();
    await walking;
    await settle();
    expect(order).toEqual(['folder', 'item']);
});

test.each([
    ['one’s own drive', null],
    ['a family folder', 'holm'],
])(
    'in %s, an item gets its new keys after another tab’s walk, and none once locked',
    async (_where, family) => {
        world.family = family;
        const walk = vi.fn(async () => 'rekeyed');
        world.walk = walk;
        const said: string[] = [];
        world.answer = async ({ changeKeys }) => {
            const answer = changeKeys({ id: 'a', workspaceId: ws } as never);
            said.push(await answer.catch((error: Error) => error.message));
            return {};
        };
        const { folderWalkLock } = await import('./folder-walk-lock');
        for (const locked of [false, true]) {
            let walked!: () => void;
            const ahead = folderWalkLock(ws, () => new Promise<void>((done) => (walked = done)));
            say(locked ? 2 : 1);
            await settle(5 * 60_000);
            expect(walk).toHaveBeenCalledTimes(locked ? 1 : 0);
            world.open = !locked;
            walked();
            await ahead;
            // The rest between two looks.
            await settle(5 * 60_000);
        }
        expect(said).toEqual(['rekeyed', 'Unlock your account first.']);
        expect(walk).toHaveBeenCalledTimes(1);
        expect(world.waited).toEqual([true]);
    },
);

test('an item that has its new keys from elsewhere is over, and is no walk of this page', async () => {
    for (const [head, outcome] of [
        [1, 'already'],
        [2, 'rekeyed'],
    ] as const) {
        world.walk = async () => outcome;
        world.answer = async ({ changeKeys }) => {
            expect(await changeKeys({ id: 'a', workspaceId: ws } as never)).toBe(outcome);
            return {};
        };
        say(head);
        await settle(5 * 60_000);
        expect(world.counted).toBe(head - 1);
    }
});

/* None of it is kept once the change that replaced it is over: asked for, all of it would look done. */
test('what a key change replaced is put back without asking whether anything is kept of it', async () => {
    world.family = 'holm';
    world.compares = async ({ changeKeys }) => {
        await changeKeys({ id: 'a', workspaceId: ws } as never);
        return {};
    };
    say(1, true, true);
    await settle(5_000);
    expect(world.waited).toEqual([false]);
});

/* Two walks at once each stop at what the other has begun. */
test.each([
    ['one’s own drive', null],
    ['a family folder', 'holm'],
])(
    'in %s, Try again by hand waits for another tab’s walk too, and asks nothing once locked',
    async (_where, family) => {
        world.family = family;
        const walk = vi.fn(async () => 'opened');
        world.walk = walk;
        const { folderWalkLock } = await import('./folder-walk-lock');
        const { tryAgain } = await import('./kept-items');
        const outcomes: string[] = [];
        for (const locked of [false, true]) {
            let walked!: () => void;
            const ahead = folderWalkLock(ws, () => new Promise<void>((done) => (walked = done)));
            const tried = tryAgain({ id: 'a', workspaceId: ws } as never).then(
                (outcome) => outcomes.push(outcome),
                (error: Error) => outcomes.push(error.message),
            );
            await settle(60_000);
            expect(walk).toHaveBeenCalledTimes(locked ? 1 : 0);
            world.open = !locked;
            walked();
            await ahead;
            await tried;
        }
        expect(outcomes).toEqual(['opened', 'Unlock your account first.']);
        expect(walk).toHaveBeenCalledTimes(1);
    },
);
test('Try again by hand waits for what this tab itself walks in one’s own drive', async () => {
    let through!: () => void;
    world.turn = new Promise<void>((done) => (through = done));
    const walk = vi.fn(async () => 'opened');
    world.walk = walk;
    const { tryAgain } = await import('./kept-items');
    const tried = tryAgain({ id: 'a', workspaceId: ws } as never);
    await settle(60_000);
    expect(walk).not.toHaveBeenCalled();
    through();
    expect(await tried).toBe('opened');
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

test('what a key change replaced is compared after the first look, in a family folder alone', async () => {
    say(1, true, true);
    await settle();
    expect([world.passes.length, world.comparisons.length]).toEqual([1, 0]);
    world.family = 'holm';
    await settle(60_000);
    say(2, true, false);
    await settle();
    expect([world.passes.length, world.comparisons.length]).toEqual([2, 0]);
    await settle(150_000);
    world.compares = async () => ({ restored: 1 });
    say(3, true, true);
    await settle();
    expect([world.passes.length, world.comparisons.length]).toEqual([3, 1]);
    expect(invalidated).toHaveBeenCalledTimes(1);
});

test('one it can do nothing about is left until it, or what this browser opens, has changed', async () => {
    world.family = 'holm';
    world.compares = async () => ({ left: 1, leftAt: new Map([['a', 4]]) });
    const again = async (head: number) => {
        await settle(120_000);
        await tab();
        say(head, true, true);
        await settle();
        return world.comparisons.length;
    };
    expect(await again(7)).toBe(1);
    expect(await again(7)).toBe(1);
    world.reach = '2.1';
    expect(await again(7)).toBe(2);
    expect(world.comparisons.at(-1)!.known).toMatchObject({ reach: '1.1' });
    expect(await again(7)).toBe(2);
    // And what was left goes along, with what could be opened when it was.
    expect(await again(8)).toBe(3);
    const { items, reach } = world.comparisons.at(-1)!.known!;
    expect([Object.fromEntries(items), reach]).toEqual([{ a: 4 }, '2.1']);
});

test('no stored file is read of a drive that is being left', async () => {
    world.family = 'holm';
    const rests: boolean[] = [];
    world.compares = async ({ rest }) => {
        rests.push(await rest!());
        world.open = false;
        rests.push(await rest!());
        return { left: 1 };
    };
    say(1, true, true);
    await settle(5_000);
    expect(rests).toEqual([true, false]);
    expect(localStorage.length).toBe(0);
});
