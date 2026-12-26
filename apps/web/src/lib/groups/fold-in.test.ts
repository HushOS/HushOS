import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { GroupContext } from './context';
import type * as Outbox from './outbox';
import type { AreaState } from './sync';

const staged: string[][] = [];
type Answer = 'landed' | 'kept' | 'blocked';
let answer: Answer = 'landed';
/* What the first calls get instead, in order. */
let first: Answer[] = [];

const identities = new Map(
    Array.from({ length: 10 }, (_, at) => [
        `user-${at}`,
        { identity: { userId: `user-${at}` }, links: [] },
    ]),
);
vi.mock('./outbox', async (original) => ({
    ...(await original<typeof Outbox>()),
    stageChange: async (
        _ctx: unknown,
        _groupId: string,
        build: (view: null, served: unknown) => Promise<{ members: { userId: string }[] }>,
    ) => {
        const { members } = await build(null, identities);
        staged.push(members.map((member) => member.userId));
        const said = first.shift() ?? answer;
        // Whoever is last in the call has no link to their keys.
        const needsCheck = members.slice(-1).map((member) => member.userId);
        if (said === 'blocked') return { status: 'nothing', needsCheck, view: null, blocked: true };
        return said === 'landed'
            ? { status: 'sent', needsCheck: [], outcome: { status: 'landed', sync: null } }
            : { status: 'sent', needsCheck: [], outcome: { status: 'pending' } };
    },
}));

const { foldIn, runDue } = await import('./removal');
const { FOLD_IN_PER_CALL, foldInCalls } = await import('./outbox');
const store = { removals: async () => [] };
const ctx = { userId: 'someone-else', store } as unknown as GroupContext;

/*
 * A fold-in owes each person every live folder's key under their new identity, and route 3 never
 * names those grants again, so they must all fit in one call's 256 beside the sender's own: at
 * most four people a call (50 folders each). Fails if six people go in one call (their grants
 * would be cut and lost), or if a second call is staged over one that didn't land.
 */
describe('folding in many people', () => {
    beforeEach(() => {
        staged.length = 0;
        answer = 'landed';
        first = [];
    });

    test('six people go in calls of at most five, each once the one before landed', async () => {
        const ids = Array.from({ length: 6 }, (_, at) => `user-${at}`);
        const told = vi.fn(() => staged.length);
        expect(await foldIn(ctx, 'group', ids, told)).toEqual({ needsCheck: [], landed: true });
        expect(staged).toEqual([ids.slice(0, 5), ids.slice(5)]);
        // Each told as it lands, not at the end.
        expect(told.mock.results.map(({ value }) => value)).toEqual([1, 2]);
    });

    /* Fails if what the list took in is only told once everything after it could be read as well. */
    test('what a due pass took in is told though the next look fails', async () => {
        const group = vi
            .fn()
            .mockResolvedValueOnce({ due: { grants: [], foldIn: ['user-0'] } })
            .mockRejectedValue(new Error('No answer.'));
        const told = vi.fn();
        const due = runDue({ ...ctx, api: { group } } as unknown as GroupContext, 'group', {
            manager: true,
            areas: [],
            onLanded: told,
        });
        await expect(due).rejects.toThrow('No answer.');
        expect(staged).toEqual([['user-0']]);
        expect(told).toHaveBeenCalledTimes(1);
    });

    /* Fails if a folder's previous key is still put right, on what the answer before said. */
    test('an answer that says nothing of what is due ends the pass', async () => {
        const group = vi
            .fn()
            .mockResolvedValueOnce({ due: { grants: [], foldIn: ['user-0'] } })
            .mockResolvedValue({});
        const rpc = vi.fn(async () => ({ status: 'fine' }));
        const area = {
            workspaceId: 'w',
            view: { rotation: { id: 'r' }, root: { prevKeyEnvelope: 'k' } },
        };
        const report = await runDue(
            { ...ctx, api: { group }, rpc } as unknown as GroupContext,
            'group',
            {
                manager: true,
                areas: [area as unknown as AreaState],
            },
        );
        expect(report.done).toEqual(['fold-in']);
        expect(rpc).not.toHaveBeenCalled();
    });

    test('a call that did not land stages nothing more over it', async () => {
        answer = 'kept';
        const ids = Array.from({ length: 6 }, (_, at) => `user-${at}`);
        expect(await foldIn(ctx, 'group', ids)).toEqual({ needsCheck: [], landed: false });
        expect(staged).toEqual([ids.slice(0, 5)]);
    });

    /* Fails if another is staged over one that went out meanwhile and has no answer. */
    test('nothing is looked at after a call that was sent after all', async () => {
        first = ['blocked', 'kept'];
        const ids = Array.from({ length: 10 }, (_, at) => `user-${at}`);
        await foldIn(ctx, 'group', ids);
        expect(staged).toEqual([ids.slice(0, 5), ids.slice(5, 9)]);
    });

    /* Fails if the family is synced once more, for a family key that nothing here changed. */
    test('somebody else’s new keys alone ask nothing about the family’s key', async () => {
        const group = vi
            .fn()
            .mockResolvedValueOnce({ due: { grants: [], foldIn: ['user-0'] } })
            .mockResolvedValue({ due: { grants: [], foldIn: [], rotations: [] } });
        const lock = vi.fn().mockRejectedValue(new Error('Synced again.'));
        const asking = { ...ctx, api: { group }, lock } as unknown as GroupContext;
        const options = { manager: true, areas: [], largerKeyWaits: false };
        expect((await runDue(asking, 'group', options)).done).toEqual(['fold-in']);
    });

    /* Fails if a later call goes without this account's own keys, which sign it and aren't on the list yet. */
    test('after a call that waits for Continue, the rest are looked at beside the signer', async () => {
        answer = 'blocked';
        const ids = Array.from({ length: 6 }, (_, at) => `user-${at}`);
        const signer = {
            userId: 'user-5',
            store,
            identities: async () => ({ history: [] }),
            openIdentity: async () => ({}),
        } as unknown as GroupContext;
        const found = await foldIn(signer, 'group', ids);
        expect(found).toEqual({ needsCheck: ['user-3', 'user-4'], landed: false });
        expect(staged).toEqual([
            ['user-5', ...ids.slice(0, 4)],
            ['user-5', 'user-4'],
        ]);
    });

    /*
     * The manager signing goes in the first call, wherever route 3 lists them: a later call is
     * signed with the keys their own fold-in names. Fails if their fold-in waits behind others
     * (every retry would start with the same people, and none could be signed).
     */
    test('the manager signing is folded in first', async () => {
        const ids = Array.from({ length: 6 }, (_, at) => `user-${at}`);
        const signer = {
            userId: 'user-5',
            store,
            identities: async () => ({ history: [] }),
            openIdentity: async () => ({}),
        } as unknown as GroupContext;
        await foldIn(signer, 'group', ids);
        expect(staged[0]![0]).toBe('user-5');
        expect(staged.flat().sort()).toEqual([...ids].sort());
    });

    /* Fails if somebody owed a key waits for a later call: the server refuses the first without them. */
    test('whoever is owed a folder’s key goes in the first call, however many', () => {
        const ids = Array.from({ length: 7 }, (_, at) => `user-${at}`);
        const signer = { ...ctx, userId: 'user-5' };
        const calls = (...owed: string[]) =>
            foldInCalls(signer, ids, (userId) => userId, new Set(owed));
        expect(calls('user-6')).toEqual([
            ['user-5', 'user-6', 'user-0', 'user-1', 'user-2'],
            ['user-3', 'user-4'],
        ]);
        expect(calls(...ids)).toEqual([['user-5', ...ids.filter((id) => id !== 'user-5')]]);
    });

    /*
     * Each person folded in is owed every live folder's key, at most 50 folders a family: the
     * people a call carries never owe more than 256 grants, nor need more than route 9's 100
     * seals, whatever the folder count was when the pass began. Fails if a call can owe more.
     */
    test('a call never owes more than fits at the most folders a family may have', () => {
        expect(FOLD_IN_PER_CALL * 50).toBeLessThanOrEqual(256);
        expect((FOLD_IN_PER_CALL + 1) * 50).toBeGreaterThan(256);
    });
});
