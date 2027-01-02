import {
    DriveApiError,
    type PurgeBatchItem,
    type PurgeRefusal,
    type TrashBatchItem,
} from '@hushos/drive/api';
import { MAX_TRASH_BATCH } from '@hushos/drive/protocol';
import { describe, expect, test } from 'vitest';
import { cleanUpSends, type CleanUpClient } from '@/lib/drive/runs/save-run-sends';

/* A clean-up nobody asked for never sends the plain delete. */
const neverAsked = () => Promise.reject(new Error('A plain delete forever was sent.'));
const what = { trashedAt: 'then', key: 'cd', count: 2, digest: 'ab' };
const made = { 'node-a': what };

/*
 * A save run's clean-up after a sign-out: nothing more is sent for that session, between two
 * batches, two deletes forever, or two tries of one request.
 */
function session() {
    const state = { on: true };
    const sent: string[] = [];
    const client: CleanUpClient = {
        awaitFeed: async () => {},
        trashMany: async (_ws, ids) => {
            sent.push(`trash ${ids.length}`);
            state.on = false;
            return {
                results: ids.map((id): TrashBatchItem => ({
                    id,
                    status: 'trashed',
                    trashedAt: 'now',
                    changeSeq: 1,
                })),
            };
        },
        purgeMany: neverAsked,
        purgeMade: async (_ws, ids) => {
            sent.push(`purge ${ids.length}`);
            state.on = false;
            // The workspace too busy: the Trash page's rule sends it again after a pause.
            throw new DriveApiError('Busy.', 'conflict', 409);
        },
    };
    const sends = cleanUpSends(
        () => state.on,
        () => client,
        async () => {
            sent.push('abort');
            state.on = false;
            throw new DriveApiError('Still finishing.', 'conflict', 409, { upload: 'completing' });
        },
        async () => null,
        { pause: async () => {} },
    );
    return { state, sent, sends };
}

describe('a sign-out during a clean-up', () => {
    test(`during the first of two trash batches (${MAX_TRASH_BATCH + 1} ids): no second is sent`, async () => {
        const { sent, sends } = session();
        const ids = Array.from({ length: MAX_TRASH_BATCH + 1 }, (_, i) => `node-${i}`);
        const fates = await sends.trash('ws', ids, () => {});
        expect(sent).toEqual([`trash ${MAX_TRASH_BATCH}`]);
        expect(fates.get(ids[MAX_TRASH_BATCH]!)).toBe('refused');
    });

    test('during a delete forever the workspace was too busy for: it is not sent again', async () => {
        const { sent, sends } = session();
        const fates = await sends.purge('ws', ['node-a'], made);
        expect(sent).toEqual(['purge 1']);
        expect(fates.get('node-a')).toBe('refused');
    });

    test('during an abort still finishing: no next try', async () => {
        const { sent, sends } = session();
        expect(await sends.abortUpload('ws', 'up')).toBe('unknown');
        expect(sent).toEqual(['abort']);
    });

    test('while signed in, a busy delete forever is sent again', async () => {
        const sent: string[] = [];
        let tries = 0;
        const sends = cleanUpSends(
            () => true,
            () => ({
                awaitFeed: async () => {},
                trashMany: async () => ({ results: [] }),
                purgeMany: neverAsked,
                purgeMade: async (_ws, ids) => {
                    sent.push(`purge ${ids.length}`);
                    if (++tries === 1) throw new DriveApiError('Busy.', 'conflict', 409);
                    return {
                        results: ids.map(({ id }): PurgeBatchItem => ({
                            id,
                            status: 'purged',
                            changeSeq: 2,
                        })),
                    };
                },
            }),
            async () => {},
            async () => null,
            { pause: async () => {} },
        );
        expect((await sends.purge('ws', ['node-a'], made)).get('node-a')).toBe('done');
        expect(sent).toEqual(['purge 1', 'purge 1']);
    });
});

/*
 * A family folder that may not be changed now (read-only here, its keys changed since the run
 * began): its clean-up removes nothing, before any batch or resend, and every item stays refused,
 * so the run's row is kept for when it may.
 */
describe('a family folder that may not be changed', () => {
    function family(refusals: (string | null)[]) {
        const sent: string[] = [];
        let tries = 0;
        let asked = 0;
        const sends = cleanUpSends(
            () => true,
            () => ({
                awaitFeed: async () => {},
                trashMany: async (_ws, ids) => {
                    sent.push(`trash ${ids.length}`);
                    return {
                        results: ids.map((id): TrashBatchItem => ({
                            id,
                            status: 'trashed',
                            trashedAt: 'now',
                            changeSeq: 1,
                        })),
                    };
                },
                purgeMany: neverAsked,
                purgeMade: async (_ws, ids) => {
                    sent.push(`purge ${ids.length}`);
                    if (++tries === 1) throw new DriveApiError('Busy.', 'conflict', 409);
                    return {
                        results: ids.map(({ id }): PurgeBatchItem => ({
                            id,
                            status: 'purged',
                            changeSeq: 2,
                        })),
                    };
                },
            }),
            async () => {},
            // Asked before each send: its answers in turn, the last one standing.
            async () => refusals[Math.min(asked++, refusals.length - 1)] ?? null,
            { pause: async () => {} },
        );
        return { sent, sends };
    }
    const changed = 'Use Check again on the folder, then try again.';

    test('read-only or re-keyed from the start: nothing is trashed or deleted forever', async () => {
        const { sent, sends } = family([changed]);
        const ids = Array.from({ length: MAX_TRASH_BATCH + 1 }, (_, i) => `node-${i}`);
        const trashed = await sends.trash('ws-family', ids, () => {});
        expect([...trashed.values()].every((fate) => fate === 'refused')).toBe(true);
        const purged = await sends.purge('ws-family', ['node-a'], made);
        expect(purged.get('node-a')).toBe('refused');
        expect(sent).toEqual([]);
    });

    test('its keys changing between two batches, or before a resend: nothing more is sent', async () => {
        const between = family([null, changed]);
        const ids = Array.from({ length: MAX_TRASH_BATCH + 1 }, (_, i) => `node-${i}`);
        const trashed = await between.sends.trash('ws-family', ids, () => {});
        expect(between.sent).toEqual([`trash ${MAX_TRASH_BATCH}`]);
        expect(trashed.get(ids[MAX_TRASH_BATCH]!)).toBe('refused');
        // A delete forever the workspace was too busy for is not sent again once it may not be.
        const resend = family([null, changed]);
        expect((await resend.sends.purge('ws-family', ['node-a'], made)).get('node-a')).toBe(
            'refused',
        );
        expect(resend.sent).toEqual(['purge 1']);
    });
});

describe('the clean-up where each request leaves', () => {
    test.each([
        ['a sign-out', { on: false, refused: null }],
        ['the family folder turning read-only', { on: true, refused: 'Read-only now.' }],
    ])('%s while the drive is confirmed for it: nothing is sent', async (_what, then) => {
        const sent: string[] = [];
        const now = { on: true, refused: null as string | null };
        // As DriveClient sendAdmitted: the drive confirmed, then the check and the send together.
        const request = async (what: string, check?: () => void) => {
            await Promise.resolve();
            Object.assign(now, then);
            check?.();
            sent.push(what);
            return { results: [] };
        };
        const sends = cleanUpSends(
            () => now.on,
            () => ({
                awaitFeed: async () => {},
                trashMany: (_ws, _ids, check) => request('trash', check),
                purgeMany: neverAsked,
                purgeMade: (_ws, _made, check) => request('purge', check),
            }),
            async () => {},
            async () => null,
            { pause: async () => {}, refuseNow: () => now.refused },
        );
        expect((await sends.trash('ws', ['node-a'], () => {})).get('node-a')).toBe('refused');
        Object.assign(now, { on: true, refused: null });
        expect((await sends.purge('ws', ['node-a'], made)).get('node-a')).toBe('refused');
        expect(sent).toEqual([]);
    });
});

describe('a delete forever of what a run made', () => {
    /* A server answering each item as `reasons` says, in turn; the last one standing. */
    function answering(...reasons: Record<string, PurgeRefusal | null>[]) {
        const sent: unknown[] = [];
        const sends = cleanUpSends(
            () => true,
            () => ({
                awaitFeed: async () => {},
                trashMany: async (_ws, ids) => ({
                    results: ids.map((id): TrashBatchItem =>
                        id === 'node-a'
                            ? { id, status: 'trashed', trashedAt: 'then', changeSeq: 1 }
                            : { id, status: 'refused', reason: 'trashed', message: 'It is there.' },
                    ),
                }),
                purgeMany: neverAsked,
                purgeMade: async (_ws, items) => {
                    const answer = reasons[Math.min(sent.length, reasons.length - 1)]!;
                    sent.push(items);
                    return {
                        results: items.map(({ id }): PurgeBatchItem => {
                            const reason = answer[id] ?? null;
                            return reason
                                ? { id, status: 'refused', reason, message: 'No.' }
                                : { id, status: 'purged', changeSeq: 2 };
                        }),
                    };
                },
            }),
            async () => {},
            async () => null,
            { pause: async () => {} },
        );
        return { sent, sends };
    }

    test('says what was made and trashed, and tells one changed, one put back and one refused apart', async () => {
        const said = { ...made, 'node-b': { ...what, count: 1 }, 'node-c': { ...what, count: 3 } };
        const { sent, sends } = answering({
            'node-a': 'changed',
            'node-b': 'not-trashed',
            'node-c': 'root',
        });
        const fates = await sends.purge('ws', ['node-a', 'node-b', 'node-c'], said);
        expect(sent).toEqual([
            [
                { id: 'node-a', ...what },
                { id: 'node-b', ...what, count: 1 },
                { id: 'node-c', ...what, count: 3 },
            ],
        ]);
        expect(Object.fromEntries(fates)).toEqual({
            'node-a': 'changed',
            'node-b': 'put-back',
            'node-c': 'refused',
        });
    });

    test('one that isn’t theirs to delete stays in the Trash for good and is asked once, told of or not', async () => {
        const { sent, sends } = answering({ 'node-a': 'forbidden' });
        expect((await sends.purge('ws', ['node-a'], made)).get('node-a')).toBe('changed');
        expect(sent).toHaveLength(1);

        const plain = cleanUpSends(
            () => true,
            () => ({
                awaitFeed: async () => {},
                trashMany: neverAsked,
                purgeMade: neverAsked,
                purgeMany: async (_ws, ids) => ({
                    results: ids.map((id): PurgeBatchItem => ({
                        id,
                        status: 'refused',
                        reason: 'forbidden',
                        message: 'Only a family manager can delete this for good.',
                    })),
                }),
            }),
            async () => {},
            async () => null,
            { pause: async () => {} },
        );
        expect((await plain.purge('ws', ['node-a'], null)).get('node-a')).toBe('changed');
    });

    test('what one request had no share left for is sent again, though the rest of it stayed', async () => {
        const { sent, sends } = answering(
            { 'node-a': 'changed', 'node-b': 'busy', 'node-c': 'busy' },
            { 'node-b': 'changed', 'node-c': 'busy' },
            {},
        );
        const said = { ...made, 'node-b': what, 'node-c': what };
        const fates = await sends.purge('ws', ['node-a', 'node-b', 'node-c'], said);
        expect(sent).toHaveLength(3);
        expect(Object.fromEntries(fates)).toEqual({
            'node-a': 'changed',
            'node-b': 'changed',
            'node-c': 'done',
        });
    });

    test('only what this very trash moved is told, with its time', async () => {
        const told: [string, string][] = [];
        await answering({}).sends.trash('ws', ['node-a', 'node-b'], (...each) => told.push(each));
        expect(told).toEqual([['node-a', 'then']]);
    });
});
