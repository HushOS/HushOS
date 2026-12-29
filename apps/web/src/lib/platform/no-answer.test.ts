import { DriveApiError } from '@hushos/drive/api';
import { onlineManager } from '@tanstack/react-query';
import { describe, expect, test } from 'vitest';
import { appQueryClient } from './query-client';
import {
    capabilitiesQueryOptions,
    familiesQueryOptions,
    familyQueryOptions,
} from '@/lib/families/families-shell';
import { familyBillingQueryOptions } from '@/lib/families/family-billing';
import { GroupApiError } from '@/lib/groups/api';
import {
    goesWhenRefused,
    neverAnswered,
    noAnswer,
    onThisDevice,
    saysNothing,
    unreadable,
} from './no-answer';

/*
 * What leaves a page open and what closes it hangs on this: an answer taken for none keeps a family on
 * screen after its end, and none taken for an answer closes an editor over a dropped connection.
 */
const group = (status: number, code: string | null = null) =>
    new GroupApiError('x', status, code as never, null);
const account = (status: number, marks: object = {}) =>
    Object.assign(new Error('x'), { status }, marks);

test.each<[string, unknown]>([
    ['no connection', group(0)],
    ['a server in trouble', group(503, 'unavailable')],
    ['a gateway’s own page', group(502)],
    ['a server asking for a rest', group(429, 'rate-limited')],
    ['a proxy’s refusal, without a code', group(403)],
    [
        'Drive’s request cut off',
        new DriveApiError('x', 'unavailable', 502, undefined, { unanswered: true }),
    ],
    ['a network that wants signing in to', new DriveApiError('x', 'unavailable', 511)],
    ['the account’s request thrown', account(503, { unanswered: true })],
    ['a proxy’s page in place of the account’s answer', account(403)],
    ['the same, not found', account(404)],
    [
        'a request given up on',
        Object.assign(new Error('signal timed out'), { name: 'TimeoutError' }),
    ],
    ['the browser’s own words', new Error('Failed to fetch')],
])('%s is no answer', (_, error) => {
    expect(noAnswer(error)).toBe(true);
    expect(saysNothing(new Error('While checking.', { cause: error }))).toBe(true);
});

test.each<[string, unknown]>([
    ['not a member', group(404, 'not-member')],
    ['signed out', group(401, 'signed-out')],
    ['signed out, by whoever says it', group(401)],
    ['no families on this server', group(501)],
    ['the account’s own refusal', account(403, { answered: true })],
    ['one with a code', account(409, { code: 'current' })],
    ['the account signed out, by whoever says it', account(401)],
    ['Drive’s refusal', new DriveApiError('x', 'not-found', 404)],
    ['a refused member list', new Error('This member list is not signed.')],
])('%s is an answer', (_, error) => {
    expect(noAnswer(error)).toBe(false);
    expect(saysNothing(error)).toBe(false);
});

/*
 * This browser's own storage failing says nothing of what was asked. Taken for an answer, a family
 * closes over a full disk; an answer taken for it, and a family that ended stays open.
 */
describe('this browser’s storage', () => {
    const full = () => {
        throw new Error('The disk is full.');
    };
    const caught = async (work: () => unknown) => {
        try {
            await work();
        } catch (error) {
            return error;
        }
        throw new Error('It didn’t fail.');
    };
    const storage = onThisDevice({
        name: 'store',
        throws: full,
        rejects: async () => full(),
        change: async (work: () => unknown) => work(),
        reads: async () => 'kept',
    });

    test('says nothing, thrown or rejected, and as another failure’s cause', async () => {
        for (const work of [storage.throws, storage.rejects]) {
            const error = await caught(work);
            expect(saysNothing(error)).toBe(true);
            expect(saysNothing(new Error('Not saved.', { cause: error }))).toBe(true);
            // It is no missing answer of a server either.
            expect(noAnswer(error)).toBe(false);
        }
        expect(await storage.reads()).toBe('kept');
        expect(storage.name).toBe('store');
    });

    test('but what it was given to do speaks for itself', async () => {
        for (const work of [full, async () => full()])
            expect(saysNothing(await caught(() => storage.change(work)))).toBe(false);
    });
});

/*
 * What a page reads of the server after its first answer. A refusal takes what a query held for good: a
 * server that refuses and is then in trouble must not bring the family back on screen. Read as the
 * screens read it, over the app's own cache.
 */
describe('a query that goes when refused', () => {
    const refusal = group(404, 'not-member');
    const trouble = group(503, 'unavailable');
    const list = [{ id: 'g1' }];
    const queryKey = ['families'];
    function reading(
        options: object = { queryKey, ...goesWhenRefused },
        client = appQueryClient(),
    ) {
        const { queryKey: key } = options as { queryKey: typeof queryKey };
        let answers: unknown[] = [];
        let asked = 0;
        const read = async (...next: unknown[]) => {
            answers = next;
            asked = 0;
            await client
                .fetchQuery({
                    ...options,
                    queryKey: key,
                    queryFn: async () => {
                        asked++;
                        const answer = answers.length > 1 ? answers.shift() : answers[0];
                        if (answer instanceof Error) throw answer;
                        return answer;
                    },
                    staleTime: 0,
                    retryDelay: 0,
                })
                .catch(() => {});
            const { status, data, dataUpdatedAt } = client.getQueryState(key)!;
            return {
                shows: data !== undefined,
                failed: unreadable({ isError: status === 'error', data }),
                device: neverAnswered({ dataUpdatedAt }),
                asked,
            };
        };
        return { client, read };
    }

    test('keeps what it read through no answer, which is asked for once more', async () => {
        const { client, read } = reading();
        // Until the first answer this device's own copy may be shown.
        expect(await read(trouble)).toEqual({ shows: false, failed: true, device: true, asked: 2 });
        const kept = { shows: true, failed: false, device: false };
        expect(await read(list)).toEqual({ ...kept, asked: 1 });
        expect(await read(trouble)).toEqual({ ...kept, asked: 2 });
        expect(await read(trouble, list)).toEqual({ ...kept, asked: 2 });
        client.clear();
    });

    test('drops it with a refusal, which isn’t asked again, and no answer after it brings it back', async () => {
        const { client, read } = reading();
        const gone = { shows: false, failed: true, device: false };
        await read(list);
        expect(await read(refusal, trouble)).toEqual({ ...gone, asked: 1 });
        expect(await read(trouble)).toEqual({ ...gone, asked: 2 });
        await read(list);
        // One that comes once the connection is back is a refusal like any other.
        expect(await read(trouble, refusal)).toEqual({ ...gone, asked: 2 });
        expect(await read(trouble)).toEqual({ ...gone, asked: 2 });
        expect((await read(list)).shows).toBe(true);
        client.clear();
    });

    /* Every one a family's pages stand on: what families there are, and what the server says of one. */
    test.each<[string, object]>([
        ['whether there are families', capabilitiesQueryOptions],
        ['the account’s families', familiesQueryOptions('u1')],
        ['who is in one', familyQueryOptions('u1', 'g1')],
        ['its plan', familyBillingQueryOptions('u1', 'g1')],
    ])('is %s', async (_, options) => {
        const { client, read } = reading(options);
        await read(list);
        expect((await read(trouble)).shows).toBe(true);
        expect(await read(group(501))).toMatchObject({ shows: false, asked: 1 });
        expect((await read(trouble)).shows).toBe(false);
        client.clear();
    });

    test('drops it also while the page that reads it asks again without a connection', async () => {
        const { client, read } = reading();
        await read(list);
        await read(refusal);
        onlineManager.setOnline(false);
        try {
            void client.refetchQueries({ queryKey });
            void client.prefetchQuery({ queryKey, queryFn: async () => list, staleTime: 0 });
            await Promise.resolve();
            expect(client.getQueryState(queryKey)).toMatchObject({ fetchStatus: 'paused' });
            expect(client.getQueryData(queryKey)).toBeUndefined();
        } finally {
            onlineManager.setOnline(true);
            client.clear();
        }
    });

    test('leaves every other query its data', async () => {
        const client = appQueryClient();
        const one = { queryKey: ['drive', 'folder'], staleTime: 0, retry: false } as const;
        await client.fetchQuery({ ...one, queryFn: async () => 'listed' });
        await client.prefetchQuery({ ...one, queryFn: () => Promise.reject(refusal) });
        expect(client.getQueryData(one.queryKey)).toBe('listed');
        client.clear();
    });
});
