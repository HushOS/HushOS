import { describe, expect, test } from 'vitest';
import type { DriveApi, MoveOf } from './api';
import { createWriteGate, ROW_UNSETTLED } from './write-gate';

/*
 * The write gate on its own (write-gate.ts): which places a request is asked about. A move across
 * places deletes its source when it publishes (server.ts settleMove), so completing or attaching it
 * asks the place it leaves too, not only the one it lands in.
 */

const source: MoveOf = { workspaceId: 'mine', nodeId: 'moved', versionId: 'v', changeSeq: 7 };

function gated() {
    const sent: string[] = [];
    const gate = createWriteGate();
    // Only the source's place is behind.
    gate.register({
        writeRefusal: (workspaceId) => (workspaceId === 'mine' ? ROW_UNSETTLED : null),
        noteCreated: () => {},
    });
    const api = gate.wrap({
        completeUpload: async () => (sent.push('complete'), { status: 'completed', node: null }),
        attachUpload: async () => (sent.push('attach'), { status: 'completed', node: null }),
    } as unknown as DriveApi);
    return { api, sent };
}

describe('a move across places', () => {
    test('is completed only while the place it leaves is at the head', async () => {
        const { api, sent } = gated();
        await expect(api.completeUpload('family', 'u', [], source)).rejects.toThrow(ROW_UNSETTLED);
        await api.completeUpload('family', 'u', []);
        expect(sent).toEqual(['complete']);
    });

    test('is attached only while the place it leaves is at the head', async () => {
        const { api, sent } = gated();
        const input = { mode: 'same-node' } as never;
        await expect(api.attachUpload('family', 'u', input, source)).rejects.toThrow(ROW_UNSETTLED);
        await api.attachUpload('family', 'u', input);
        expect(sent).toEqual(['attach']);
    });
});

describe('the dispatch boundary', () => {
    /* A gate over one place whose head the test moves, and the requests that reached the server. */
    function place() {
        const sent: string[] = [];
        const state = { behind: false, filed: 0 };
        const gate = createWriteGate();
        gate.register({
            writeRefusal: () => (state.behind ? ROW_UNSETTLED : null),
            noteCreated: () => {},
            answersFor: () => true,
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

    test('a write that changes nodes is filed before it resolves; a share is not', async () => {
        const { api, state } = place();
        await api.trash('w', 'x');
        expect(state.filed).toBe(1);
        await api.revokeShare('w', 's');
        expect(state.filed).toBe(1);
    });
});

test('a reply naming an item the request didn’t mint makes nothing this session’s own', async () => {
    const noted: string[] = [];
    const gate = createWriteGate();
    gate.register({ writeRefusal: () => null, noteCreated: (_ws, ids) => void noted.push(...ids) });
    const api = gate.wrap({
        createFolders: async (_ws: string, folders: { id: string }[]) => ({
            nodes: [{ id: 'someone-elses' }, ...folders.map(({ id }) => ({ id }))],
            changeSeq: null,
        }),
    } as unknown as DriveApi);
    await api.createFolders('w', [{ id: 'mine', parentId: 'p' }] as never);
    expect(noted).toEqual(['mine']);
});
