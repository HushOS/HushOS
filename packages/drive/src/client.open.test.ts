import { describe, expect, test, vi } from 'vitest';
import { DriveApiError, type ChangeFeed, type DriveApi, type NodeView } from './api';
import { createDriveClient, type DriveNode, type Rpc } from './client';
import { createMemoryMirror } from './mirror';
import { emptyRegistry } from './tags';

/*
 * A reload draws from the workspace this device kept, before the server answers
 * (docs/fast-open-design.md, rules 1 and 3), and nothing but the draw uses it (rule 9): a write
 * waits for the server's workspace, opened in the worker, and for the identity that signs it. A
 * server that answers with another grant has the drive drawn again under it; one that refuses the
 * workspace has the kept copy deleted.
 */

const WS = 'ws';
const USER = 'owner';

const root: NodeView = {
    id: 'root',
    workspaceId: WS,
    parentId: null,
    kind: 'folder',
    keyEpoch: 2,
    parentKeyEpoch: 1,
    keyEnvelope: 'ke',
    prevKeyEnvelope: null,
    prevKeyEpoch: null,
    prevParentKeyEpoch: null,
    metadataVersion: 1,
    metadataEnvelope: 'me',
    currentVersion: null,
    trashedAt: null,
    changeSeq: 1,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    envelopeSuite: 1,
    metadataSigner: null,
    metadataSignature: null,
};
const grant = (tag: string, workspaceKeyVersion = 1) =>
    ({ workspaceId: WS, workspaceKeyVersion, nonce: tag, ciphertext: tag }) as never;
const view = (tag: string, workspaceKeyVersion = 1) => ({
    workspaceId: WS,
    changeSeq: 1,
    grant: grant(tag, workspaceKeyVersion),
    root,
    rotation: null,
});

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

/* A device that kept the workspace with grant `saved`, a server whose answer the test holds, and a worker that records each call. */
async function setup(saved = 'saved') {
    const mirror = createMemoryMirror();
    await mirror.keepWorkspace!(USER, view(saved));
    const server = deferred<ReturnType<typeof view>>();
    const identity = deferred();
    const calls: { operation: string; input: Record<string, unknown> }[] = [];
    const feed: ChangeFeed = {
        changes: [{ kind: 'node', changeSeq: 1, node: root }],
        nextCursor: 1,
        hasMore: false,
        resync: false,
        head: 1,
        droppedThrough: 0,
    };
    const api = {
        workspace: () => server.promise,
        changes: async () => feed,
        document: async () => ({ document: null }),
        putDocument: async () => ({ document: { version: 1 } }),
        rename: async () => ({ node: { ...root, metadataVersion: 2 } }),
    } as unknown as DriveApi;
    const worker = (async (operation: string, input: Record<string, unknown>) => {
        calls.push({ operation, input });
        switch (operation) {
            case 'driveOpenWorkspace':
                return {};
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as unknown[]).map(() => ({
                        metadata: { name: 'Drive', mime: null, size: null, modified: null },
                    })),
                };
            case 'driveVerify':
                return {
                    nodes: (input.nodes as { id: string }[]).map((n) => ({
                        id: n.id,
                        metadata: 'verified',
                        versions: [],
                    })),
                };
            case 'driveSealDocument':
                return { envelope: 'sealed', workspaceKeyVersion: 2 };
            case 'driveSealMetadata':
                return { metadataEnvelope: 'renamed', metadataSignature: 'sig' };
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    const client = createDriveClient(worker, api, {
        mirror,
        signers: async () => ({}),
        openIdentity: () => identity.promise,
    });
    const opened = (tag: string) =>
        calls.findIndex(
            (call) =>
                call.operation === 'driveOpenWorkspace' &&
                (call.input.grant as { nonce: string }).nonce === tag,
        );
    const index = (operation: string) => calls.findIndex((call) => call.operation === operation);
    return { mirror, server, identity, calls, client, opened, index };
}

/* Settles within a few turns, or the test says it waited. */
function soon<T>(work: Promise<T>) {
    return Promise.race([
        work,
        new Promise<never>((_, fail) =>
            setTimeout(() => fail(new Error('still waiting on the network')), 200),
        ),
    ]);
}

describe('a reload with the workspace kept on the device', () => {
    test('draws with the kept grant while the server and the identity are held', async () => {
        const h = await setup();
        const drawn = await soon(h.client.open(USER));
        expect(drawn).toEqual({ workspaceId: WS, root, changeSeq: 1 });
        expect(h.calls.map((call) => call.operation)).toEqual(['driveOpenWorkspace']);
        expect(h.opened('saved')).toBe(0);
        // The rows draw too, their checks still to run: nothing waits for the identity or the server.
        void h.client.buildCatalogue(WS);
        await vi.waitFor(() => expect(h.client.localListing('root')).not.toBeNull());
        expect(h.index('driveVerify')).toBe(-1);
    });

    test('a write waits for the server’s workspace, and never seals under the kept one', async () => {
        const h = await setup();
        await h.client.open(USER);
        h.identity.resolve();
        const tagged = h.client.saveTags(emptyRegistry());
        const renamed = h.client.rename({ ...root, name: 'Drive' } as DriveNode, 'Mine');
        await new Promise((done) => setTimeout(done, 20));
        // Held: nothing beyond the kept grant reached the worker.
        expect(h.calls.map((call) => call.operation)).toEqual(['driveOpenWorkspace']);
        h.server.resolve(view('server', 2));
        await tagged;
        await renamed;
        expect(h.opened('server')).toBeGreaterThan(0);
        // Every seal after the server's grant opened.
        expect(h.index('driveSealDocument')).toBeGreaterThan(h.opened('server'));
        expect(h.index('driveSealMetadata')).toBeGreaterThan(h.opened('server'));
        expect(h.index('driveVerify')).toBeGreaterThan(h.opened('server'));
    });

    test('a write waits for the identity too, though the server answered', async () => {
        const h = await setup();
        await h.client.open(USER);
        h.server.resolve(view('saved'));
        const renamed = h.client.rename({ ...root, name: 'Drive' } as DriveNode, 'Mine');
        await new Promise((done) => setTimeout(done, 20));
        expect(h.index('driveSealMetadata')).toBe(-1);
        h.identity.resolve();
        await renamed;
        expect(h.index('driveSealMetadata')).toBeGreaterThan(-1);
    });

    test('a server that answers with another grant has the drive opened under it and drawn again', async () => {
        const h = await setup();
        const told: unknown[] = [];
        h.client.subscribeWorkspace((news) => told.push(news));
        await h.client.open(USER);
        h.identity.resolve();
        // Drawn from the device; its checks wait for the server's workspace.
        void h.client.buildCatalogue(WS);
        await vi.waitFor(() => expect(h.client.localListing('root')).not.toBeNull());
        const before = h.calls.filter((call) => call.operation === 'driveOpenNodes').length;
        h.server.resolve(view('server', 2));
        await vi.waitFor(() => expect(told).toHaveLength(1));
        expect(told[0]).toEqual({ opened: { workspaceId: WS, root, changeSeq: 1 } });
        expect(h.opened('server')).toBeGreaterThan(0);
        // The tree is opened again under the server's grant.
        await vi.waitFor(() =>
            expect(h.calls.filter((call) => call.operation === 'driveOpenNodes').length).toBe(
                before + 1,
            ),
        );
        expect(h.calls.map((call) => call.operation).lastIndexOf('driveOpenNodes')).toBeGreaterThan(
            h.opened('server'),
        );
        // The next load draws with the server's grant.
        expect((await h.mirror.savedWorkspace!(USER))?.grant).toEqual(grant('server', 2));
    });

    test('the same grant from the server draws nothing again', async () => {
        const h = await setup();
        const told: unknown[] = [];
        h.client.subscribeWorkspace((news) => told.push(news));
        await h.client.open(USER);
        h.identity.resolve();
        h.server.resolve(view('saved'));
        await h.client.ready();
        expect(told).toEqual([]);
    });

    test('a server that refuses the workspace has the kept copy deleted, and the next open asks it', async () => {
        const h = await setup();
        const told: unknown[] = [];
        h.client.subscribeWorkspace((news) => told.push(news));
        await h.client.open(USER);
        const refusal = new DriveApiError('Not found.', 'not-found' as never, 404);
        h.server.reject(refusal);
        await vi.waitFor(() => expect(told).toEqual([{ error: refusal }]));
        expect(await h.mirror.savedWorkspace!(USER)).toBeNull();
        await expect(h.client.open(USER)).rejects.toBe(refusal);
    });

    test('a server out of reach leaves the kept copy, and writes wait for its answer', async () => {
        const h = await setup();
        await h.client.open(USER);
        h.identity.resolve();
        h.server.reject(new TypeError('Failed to fetch'));
        await expect(h.client.ready()).rejects.toThrow('Failed to fetch');
        expect((await h.mirror.savedWorkspace!(USER))?.grant).toEqual(grant('saved'));
    });
});
