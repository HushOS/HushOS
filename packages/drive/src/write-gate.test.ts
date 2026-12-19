import { describe, expect, test } from 'vitest';
import type { DriveApi } from './api';
import { createWriteGate, ROW_UNSETTLED } from './write-gate';

describe('the dispatch boundary', () => {
    /* A gate over one place whose head the test moves, and the requests that reached the server. */
    function place() {
        const sent: string[] = [];
        const state = { behind: false, filed: 0 };
        const gate = createWriteGate();
        gate.register({
            writeRefusal: () => (state.behind ? ROW_UNSETTLED : null),
            noteMade: () => {},
            fileOwn: async () => {
                state.filed++;
            },
        });
        const api = gate.wrap({
            trash: async (_ws: string, id: string) => (sent.push(`trash ${id}`), { node: null }),
            revokeShare: async (_ws: string, id: string) => (
                sent.push(`revoke ${id}`),
                { revoked: true }
            ),
            updateLink: async () => ({ link: {} }),
            resealShare: async () => ({ resealed: true }),
            createFolders: async (_ws: string, folders: { id: string }[]) => (
                sent.push('createFolders'),
                {
                    nodes: [{ id: 'not-asked-for' }, ...folders.map(({ id }) => ({ id }))],
                    changeSeq: null,
                }
            ),
        } as unknown as DriveApi);
        return { gate, api, sent, state };
    }

    test('news met while the caller’s last checks ran refuses the request, unsent', async () => {
        const { gate, api, sent, state } = place();
        const sending = gate.dispatch(
            async () => {
                state.behind = true;
            },
            () => api.trash('w', 'x'),
        );
        await expect(sending).rejects.toThrow(ROW_UNSETTLED);
        expect(sent).toEqual([]);
    });

    test('the caller’s final check runs after its hook, with the send: a cancel queued meanwhile stops it', async () => {
        const { gate, api, sent } = place();
        let cancelled = false;
        const sending = gate.dispatch(
            async () => {
                // Something already queued runs once the hook is done (a run's stop).
                queueMicrotask(() => (cancelled = true));
            },
            () => api.trash('w', 'x'),
            {
                check: () => {
                    if (cancelled) throw new Error('Cancelled.');
                },
            },
        );
        await expect(sending).rejects.toThrow('Cancelled.');
        expect(sent).toEqual([]);
    });

    test('a stop whose ledger write landed is sent all the same', async () => {
        const { gate, api, sent, state } = place();
        await gate.dispatch(
            async () => {
                state.behind = true;
            },
            () => api.revokeShare('w', 's'),
            { commits: true },
        );
        expect(sent).toEqual(['revoke s']);
    });

    test('the news of a write that changes nodes is brought in before it resolves; a stopped share has none', async () => {
        const { api, state } = place();
        await api.trash('w', 'x');
        expect(state.filed).toBe(1);
        await api.revokeShare('w', 's');
        expect(state.filed).toBe(1);
        // A link's new settings and a share sealed again change their item, which the reply doesn't say.
        await api.updateLink('w', 'l', {} as never);
        await api.resealShare('w', 's', {} as never);
        expect(state.filed).toBe(3);
    });
});

test('a reply naming an item the request didn’t mint makes nothing this session’s own', async () => {
    const noted: string[] = [];
    const gate = createWriteGate();
    gate.register({
        writeRefusal: () => null,
        noteMade: (_ws, { items }) => void noted.push(...items),
    });
    const api = gate.wrap({
        createFolders: async (_ws: string, folders: { id: string }[]) => ({
            nodes: [{ id: 'someone-elses' }, ...folders.map(({ id }) => ({ id }))],
            changeSeq: null,
        }),
    } as unknown as DriveApi);
    await api.createFolders('w', [{ id: 'mine', parentId: 'p' }] as never);
    expect(noted).toEqual(['mine']);
});
