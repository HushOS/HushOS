import { beforeEach, expect, test, vi } from 'vitest';

/*
 * Every member's device reads each folder's list of shares at every check of the family
 * (docs/family-sharing-design.md 3, "The removal window"): what someone shared is carried after
 * they leave only if the device walking the key change, which any member's may be, saw it listed
 * while they were in the family. What counts as seen is see-shares.ts's.
 */

const runDue = vi.fn();
const continueRemovals = vi.fn(async (..._args: unknown[]) => false);
const seeFamilyShares = vi.fn(async () => 'seen');
vi.mock('@/lib/groups/removal', () => ({
    runDue: (...args: unknown[]) => runDue(...args),
    replaceKeys: vi.fn(),
    continueRemovals: (...args: unknown[]) => continueRemovals(...args),
}));
vi.mock('@/lib/families/families', () => ({ familyContext: () => ({}) }));
const item = vi.hoisted(() => ({ runs: false, left: false, walk: vi.fn() }));
vi.mock('@/lib/families/spaces', () => ({
    openArea: vi.fn(),
    walkArea: item.walk,
    walkLeftForUpdate: () => item.left,
    walkPending: vi.fn(),
    seeFamilyShares: (...args: unknown[]) => seeFamilyShares(...(args as [])),
}));
vi.mock('@/lib/groups/walks', () => ({ itemRunToWalk: () => item.runs }));
vi.mock('@/lib/families/family-sharing', () => ({ readPending: () => [] }));
const work = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock('@/lib/families/family-work-state', () => ({
    setFamilyWork: work.set,
    useFamilyWork: vi.fn(),
}));
const { startFamilyWork } = await import('./family-work');

const areas: { workspaceId: string; write: string; view: object }[] = [
    { workspaceId: 'w1', write: 'read-only', view: {} },
];
const view = { members: [] };
async function check(manager: boolean, onChanged = () => {}) {
    startFamilyWork('maya', 'g1', { status: 'accepted', areas, view } as never, {
        manager,
        family: 'Berg',
        onChanged,
    });
    await vi.waitFor(() => expect(work.set).toHaveBeenLastCalledWith('g1', { running: false }));
}

beforeEach(() => {
    work.set.mockClear();
    seeFamilyShares.mockClear();
    runDue.mockReset().mockResolvedValue({ needsCheck: [], done: [] });
});

test('every check sees every folder’s list, a manager’s and a member’s', async () => {
    for (const manager of [true, false]) {
        seeFamilyShares.mockClear();
        await check(manager);
        expect(seeFamilyShares).toHaveBeenCalledWith('maya', 'g1', view);
    }
});

test('a manager’s check finishes an item’s key change, but for one left for an update', async () => {
    const running = { workspaceId: 'w1', write: 'writable', view: { rotation: { id: 'run' } } };
    const start = async (left: boolean) => {
        Object.assign(item, { runs: true, left });
        areas.splice(0, 1, running);
        await check(true);
        return item.walk.mock.calls.length;
    };
    try {
        expect(await start(true)).toBe(0);
        expect(await start(false)).toBe(1);
    } finally {
        areas.splice(0, 1, { workspaceId: 'w1', write: 'read-only', view: {} });
        Object.assign(item, { runs: false, left: false });
    }
});

test('a removal that stopped part way goes on before what is due, and the page reads the family again; a former manager’s device is asked too, to let go of its own', async () => {
    continueRemovals.mockImplementationOnce(async () => {
        expect(runDue).not.toHaveBeenCalled();
        return true;
    });
    const onChanged = vi.fn();
    await check(true, onChanged);
    expect(continueRemovals).toHaveBeenCalledWith({}, 'g1', 'Berg');
    expect(onChanged).toHaveBeenCalledTimes(1);
    continueRemovals.mockClear();
    await check(false, onChanged);
    expect(continueRemovals).toHaveBeenCalledTimes(1);
});

test('a removal that ended shows at once, whatever becomes of what is due after it', async () => {
    continueRemovals.mockResolvedValueOnce(true);
    const onChanged = vi.fn();
    runDue.mockImplementationOnce(async () => {
        expect(onChanged).toHaveBeenCalledTimes(1);
        throw new Error('Unavailable.');
    });
    await check(true, onChanged);
    expect(onChanged).toHaveBeenCalledTimes(1);
});

test('what was due and landed shows at once, whatever becomes of the step after it, and once', async () => {
    const onChanged = vi.fn();
    runDue.mockImplementationOnce(async (_ctx, _groupId, { onLanded }) => {
        onLanded();
        onLanded();
        throw new Error('Unavailable.');
    });
    await check(true, onChanged);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(work.set).toHaveBeenCalledWith('g1', { error: 'Unavailable.' });
    // Nothing landed: nothing is read again, or a check that keeps failing would never end.
    runDue.mockRejectedValueOnce(new Error('Unavailable.'));
    await check(true, onChanged);
    expect(onChanged).toHaveBeenCalledTimes(1);
    // One the pages were told of already isn't told again when the lists of shares can't be read.
    runDue.mockImplementationOnce(async (_ctx, _groupId, { onLanded }) => {
        onLanded();
        return { needsCheck: [], done: ['mark-left'] };
    });
    seeFamilyShares.mockRejectedValueOnce(new Error('Unavailable.'));
    await check(true, onChanged);
    expect(onChanged).toHaveBeenCalledTimes(2);
});

test('a check that comes while a list is still being read is not dropped: its own work runs next, once, from the latest', async () => {
    let finish: () => void = () => {};
    seeFamilyShares.mockImplementationOnce(
        () =>
            new Promise<string>((resolve) => {
                finish = () => resolve('seen');
            }),
    );
    const start = (of: unknown) =>
        startFamilyWork('maya', 'g1', { status: 'accepted', areas, view: of } as never, {
            manager: true,
            family: 'Berg',
            onChanged: () => {},
        });
    start(view);
    await vi.waitFor(() => expect(seeFamilyShares).toHaveBeenCalledTimes(1));
    // Two more checks land meanwhile, a change in each.
    const latest = { members: [{ userId: 'sam', status: 'active' }] };
    start(view);
    start(latest);
    expect(runDue).toHaveBeenCalledTimes(1);
    finish();
    await vi.waitFor(() => expect(seeFamilyShares).toHaveBeenCalledTimes(2));
    expect(runDue).toHaveBeenCalledTimes(2);
    expect(seeFamilyShares).toHaveBeenLastCalledWith('maya', 'g1', latest);
});
