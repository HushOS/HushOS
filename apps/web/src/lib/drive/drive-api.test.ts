import type { DriveApi } from '@hushos/drive/api';
import { DRIVE_ROUTES, ROW_UNSETTLED } from '@hushos/drive/write-gate';
import { afterEach, describe, expect, test, vi } from 'vitest';

/*
 * Rule 9's write gate classes every Drive request by its route (@hushos/drive/write-gate
 * DRIVE_ROUTES). This sends each one as this app does, through a stand-in for the Eden client
 * that records the HTTP method each is sent with: a route that changes anything must be classed a
 * write, and every write is refused while a client is behind, with nothing sent.
 */

const sent = vi.hoisted(() => ({ methods: [] as string[], results: [] as object[] }));
vi.mock('@/lib/platform/api-client', () => {
    const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete']);
    // Answers whatever any route answers with, enough for the gate and the lists to read.
    const answer = {
        data: {
            nodes: [],
            node: { id: 'n' },
            upload: { id: 'u' },
            shares: [],
            links: [],
            people: [],
            results: sent.results,
            url: 'https://store.test/a',
            urls: [],
            files: [],
        },
        error: null,
        status: 200,
    };
    const route = (): unknown =>
        new Proxy(() => {}, {
            get: (_target, key) =>
                typeof key === 'string' && VERBS.has(key)
                    ? async () => {
                          sent.methods.push(key);
                          return answer;
                      }
                    : route(),
            apply: () => route(),
        });
    return {
        apiClient: () => ({ drive: route() }),
        anonymousApiClient: () => ({ drive: route() }),
    };
});

const { driveApi, onStaleIdentity, writeGate } = await import('@/lib/drive/drive-api');

/* Arguments for each request, shaped as callers send them. Typed over DriveApi: a new one needs its own. */
const node = { id: 'n', idSeed: 's', parentId: 'p' };
const ARGS: { [K in keyof DriveApi]: Parameters<DriveApi[K]> } = {
    beginUpload: ['w', { node: { existing: false, ...node }, versionId: 'v' } as never],
    uploadState: ['w', 'u'],
    uploadPartUrls: ['w', 'u', 1],
    uploadParts: ['w', 'u', { parts: [] }],
    completeUpload: ['w', 'u', []],
    attachUpload: ['w', 'u', { mode: 'same-node' } as never],
    abortUpload: ['w', 'u'],
    beginUploads: ['w', { parentId: 'f', audience: 'a', files: [] }],
    completeUploads: ['w', []],
    attachUploads: ['w', []],
    downloadUrl: ['w', 'v'],
    downloadUrls: ['w', ['v']],
    thumbnailUrls: ['w', ['v']],
    capabilities: [],
    workspace: [],
    allocateEpochs: ['w', 1],
    createRoot: ['w', node as never],
    children: ['w', 'p'],
    createFolders: ['w', [node as never]],
    rename: ['w', 'n', {} as never],
    move: ['w', 'n', { parentId: 'p' } as never],
    trash: ['w', 'n'],
    restore: ['w', 'n'],
    trashBatch: ['w', ['n']],
    restoreBatch: ['w', ['n']],
    purgeBatch: ['w', ['n']],
    purgeMade: ['w', []],
    purgeFrozen: ['w', { id: 'n', changeSeq: 1 }],
    trashListing: ['w'],
    purge: ['w', 'n'],
    emptyTrash: ['w', {}],
    storageBreakdown: ['w'],
    versionTime: ['w'],
    shorterVersionTime: ['w', '30 days'],
    chooseVersionTime: ['w', '30 days'],
    discardSupersededVersions: ['w'],
    copy: ['w', 'n', { node } as never],
    versions: ['w', 'n'],
    restoreVersion: ['w', 'v'],
    history: ['w', 'n'],
    discardHistory: ['w', 'n', 'v', { versionChanges: 1 }],
    restoreVersions: ['w', []],
    removeUnsharedCopy: ['w', 'n', 'v', { parentId: 'p', metadataVersion: 1 }],
    discardVersion: ['w', 'v'],
    share: ['w', 'n', {} as never],
    shareVersion: ['w', 'n', 'v', {} as never],
    nodeShares: ['w', 'n'],
    resealShare: ['w', 's', {} as never],
    revokeShare: ['w', 's'],
    sharedWithMe: [],
    createLink: ['w', 'n', {} as never],
    createVersionLink: ['w', 'n', 'v', {} as never],
    updateLink: ['w', 'l', {} as never],
    changes: ['w', 0],
    kept: ['w', {}],
    checkCopies: ['w', { items: [] }],
    checkMoveOut: ['w', []],
    confirmKept: ['w', []],
    replaced: ['w', { items: ['n'] }],
    confirmReplaced: ['w', []],
    lookAt: ['w', { items: ['n'], had: [] }],
    document: ['w', 'tags'],
    putDocument: ['w', 'tags', {} as never],
    shareChanges: ['s'],
    startRotation: ['w', 'n'],
    signatureHalves: ['w', ['h']],
    writers: ['w', { nodeIds: ['n'], versionIds: [] }],
    rekeysDue: ['w'],
    workspaceGrants: ['w'],
    rotationWork: ['w', 'n'],
    rotateNodes: ['w', 'n', []],
    freezeNodes: ['w', 'n', []],
    rotationItems: ['w', 'n', ['i']],
    nodeLinks: ['w', 'n'],
    revokeLink: ['w', 'l'],
    createAddLink: ['w', 'n', {} as never],
    addLinks: ['w', 'n'],
    driveAddLinks: ['w'],
    keepAddLink: ['w', 'l', 's'],
    loseAddLink: ['w', 'l', 1],
    updateAddLink: ['w', 'l', { generation: 1 }],
    stopAddLink: ['w', 'l', null],
    undoAddLink: ['w', 'l', null, null],
    myAddLinks: [],
    waitingFiles: [],
    waitingCounts: [],
    takeIn: ['w', false, []],
    closeTaken: ['w', []],
    deleteWaiting: ['w', 'l', 'f'],
    sharedByMe: [],
    reportOperators: [],
    report: [{ workspaceId: 'w', nodeId: 'n' } as never],
};
/* Reads sent by POST for the length of their lists: they store nothing. */
const READS_BY_POST = new Set<keyof DriveApi>([
    'checkCopies',
    'checkMoveOut',
    'downloadUrls',
    'lookAt',
    'replaced',
    'rotationItems',
    'signatureHalves',
    'writers',
]);

const methods = Object.keys(ARGS) as (keyof DriveApi)[];
const send = (method: keyof DriveApi) =>
    (driveApi[method] as (...args: unknown[]) => Promise<unknown>)(...ARGS[method]);

let unregister: (() => void) | null = null;
afterEach(() => {
    unregister?.();
    unregister = null;
    sent.methods.length = 0;
});

describe('every Drive request', () => {
    test('is classed, and each route that changes anything is a write or a named exemption', async () => {
        expect(Object.keys(DRIVE_ROUTES).sort()).toEqual([...methods].sort());
        const unclassed: string[] = [];
        for (const method of methods) {
            sent.methods.length = 0;
            await send(method);
            expect(sent.methods, method).toHaveLength(1);
            const verb = sent.methods[0]!;
            const kind = DRIVE_ROUTES[method].kind;
            if (verb !== 'get' && kind === 'read' && !READS_BY_POST.has(method))
                unclassed.push(`${method} (${verb})`);
        }
        expect(unclassed).toEqual([]);
    });

    test('that writes is refused while a client is behind, and nothing is sent', async () => {
        unregister = writeGate.register({
            writeRefusal: () => ROW_UNSETTLED,
            noteMade: () => {},
        });
        const went: string[] = [];
        for (const method of methods) {
            sent.methods.length = 0;
            const kind = DRIVE_ROUTES[method].kind;
            if (kind === 'write') {
                await expect(send(method), method).rejects.toThrow(ROW_UNSETTLED);
                if (sent.methods.length) went.push(method);
            } else {
                await send(method);
                expect(sent.methods, method).toHaveLength(1);
            }
        }
        expect(went).toEqual([]);
        // Every route that changes anything is among them, the exemptions aside.
        expect(methods.filter((method) => DRIVE_ROUTES[method].kind === 'exempt').sort()).toEqual([
            'abortUpload',
            'allocateEpochs',
            'confirmKept',
            'confirmReplaced',
        ]);
    });

    test('a rotation’s next batch, which finishes the rotation when none is left, is a write', async () => {
        // A GET, but its first empty page finishes the rotation on the server (finishRotation),
        // which the HTTP method alone can't tell.
        unregister = writeGate.register({
            writeRefusal: () => ROW_UNSETTLED,
            noteMade: () => {},
        });
        await expect(driveApi.rotationWork('w', 'n')).rejects.toThrow(ROW_UNSETTLED);
        expect(sent.methods).toEqual([]);
    });
});

test.each(['takeIn', 'restoreVersions'] as const)(
    'one file refused for its signature has the account’s keys opened again, though the request went through: %s',
    async (method) => {
        const ask = () =>
            method === 'takeIn' ? driveApi.takeIn('w', true, []) : driveApi[method]('w', []);
        const stale = vi.fn();
        onStaleIdentity(stale);
        sent.results.length = 0;
        sent.results.push({ id: 'a', status: 'refused', code: 'stale' });
        await ask();
        expect(stale).not.toHaveBeenCalled();
        sent.results.push({ id: 'b', status: 'refused', code: 'bad-signature' });
        expect((await ask()).results).toHaveLength(2);
        expect(stale).toHaveBeenCalledOnce();
    },
);
