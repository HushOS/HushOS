import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { describe, expect, test, vi } from 'vitest';
import { createCryptoSession } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { createIdentity } from '@hushos/crypto/identity';
import { createWorkspaceGrant } from '../../crypto/src/drive/workspace';
import { DriveApiError, type ChangeFeed, type DriveApi, type NodeView } from './api';
import { createDriveClient, type DriveClientOptions, type DriveNode, type Rpc } from './client';
import { createIndexedDbMirror, createMemoryMirror, type TreeMirror } from './mirror';
import { emptyRegistry } from './tags';
import { createWriteGate, NOT_CAUGHT_UP, ROW_UNSETTLED } from './write-gate';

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
async function setup(
    saved = 'saved',
    extra: {
        api?: Record<string, unknown>;
        signers?: () => Promise<never>;
        trustGranters?: DriveClientOptions['trustGranters'];
        ledger?: DriveClientOptions['ledger'];
        trustGrantee?: DriveClientOptions['trustGrantee'];
        /* Runs while a share is sealed in the worker. */
        sealing?: () => Promise<void>;
        openIdentity?: () => Promise<unknown>;
        mirror?: TreeMirror;
        /* Requests through a write gate (write-gate.ts), the wait for the feed at most this long. */
        graceMs?: number;
        familyShares?: DriveClientOptions['familyShares'];
    } = {},
) {
    const mirror = extra.mirror ?? createMemoryMirror();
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
        ...extra.api,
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
            case 'driveRotateNodes':
                return {
                    nodes: (input.nodes as unknown[]).map(() => ({
                        keyEnvelope: 'k',
                        rewrap: false,
                        metadataEnvelope: 'm',
                        metadataSignature: 'msig',
                        versions: [],
                        shares: [],
                        links: [],
                    })),
                };
            case 'driveSealShare':
                await extra.sealing?.();
                return { shareEnvelope: 'env' };
            case 'driveRotateCommit':
                return { committed: (input.nodeIds as unknown[]).length };
            case 'driveRotateDrop':
                return { dropped: (input.nodeIds as unknown[]).length };
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    const gate = extra.graceMs === undefined ? null : createWriteGate();
    const client = createDriveClient(worker, gate ? gate.wrap(api) : api, {
        ...(gate ? { writeGate: gate, writeGraceMs: extra.graceMs } : {}),
        familyShares: extra.familyShares,
        mirror,
        signers: extra.signers ?? (async () => ({})),
        trustGranters: extra.trustGranters,
        ledger: extra.ledger,
        trustGrantee: extra.trustGrantee,
        openIdentity: extra.openIdentity ?? (() => identity.promise),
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

    test('an answer that lands after the device was wiped from another tab is not kept', async () => {
        const name = `mirror-${Math.random()}`;
        const h = await setup('saved', { mirror: createIndexedDbMirror(name) });
        await h.client.open(USER);
        h.identity.resolve();
        // Signed out in another tab, which this one never hears of; then the server's answer comes.
        await deleteDB(name);
        h.server.resolve(view('server', 2));
        await h.client.saveTags(emptyRegistry());
        expect(h.opened('server')).toBeGreaterThan(0);
        expect(await createIndexedDbMirror(name).savedWorkspace!(USER)).toBeNull();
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

    test('another drive from the server is a reset: all drawn is withdrawn, and the drive opens from the server', async () => {
        const h = await setup();
        const told: { error?: unknown }[] = [];
        h.client.subscribeWorkspace((news) => void told.push(news as { error?: unknown }));
        await h.client.open(USER);
        h.identity.resolve();
        void h.client.buildCatalogue(WS);
        await vi.waitFor(() => expect(h.client.localListing('root')).not.toBeNull());
        const other = { ...view('other'), workspaceId: 'ws-2', root: { ...root, id: 'root-2' } };
        h.server.resolve(other as never);
        await vi.waitFor(() => expect(told).toHaveLength(1));
        expect(told[0]!.error).toBeInstanceOf(Error);
        // Nothing of the copy is drawn or kept, and nothing waiting went through to the other drive.
        expect(h.client.localListing('root')).toBeNull();
        expect(await h.mirror.savedWorkspace!(USER)).toBeNull();
        await expect(h.client.saveTags(emptyRegistry())).rejects.toThrow();
        expect(h.index('driveSealDocument')).toBe(-1);
        // Opened again as after an unlock: from the server, with nothing kept to draw from.
        const again = await h.client.open(USER);
        expect(again.workspaceId).toBe('ws-2');
        expect(h.client.workspace?.workspaceId).toBe('ws-2');
        expect((await h.mirror.savedWorkspace!(USER))?.workspaceId).toBe('ws-2');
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

    test('a 403 or 404 without the server’s own code leaves the kept copy', async () => {
        for (const status of [403, 404]) {
            const h = await setup();
            await h.client.open(USER);
            h.identity.resolve();
            h.server.reject(new DriveApiError('Please try again.', 'unavailable', status));
            await expect(h.client.ready()).rejects.toThrow('Please try again.');
            expect((await h.mirror.savedWorkspace!(USER))?.grant).toEqual(grant('saved'));
        }
    });
});

/* The answer given without waiting (openedHere): a page draws a folder by it in its first frame. */
describe('what stands open here', () => {
    const refusal = new DriveApiError('Not found.', 'not-found', 404);
    const answer = { workspaceId: WS, root, changeSeq: 1 };

    test('is the drive as it opened, and nothing once the account locks', async () => {
        const h = await setup();
        expect(h.client.openedHere()).toBeUndefined();
        await h.client.open(USER);
        expect(h.client.openedHere()).toEqual(answer);
        h.client.close();
        expect(h.client.openedHere()).toBeUndefined();
    });

    test('is nothing from the moment the server refuses the workspace', async () => {
        const mirror = createMemoryMirror();
        const clearing = deferred();
        const forgetting = vi.fn(() => clearing.promise);
        const h = await setup('saved', { mirror: { ...mirror, forgetWorkspace: forgetting } });
        await h.client.open(USER);
        h.server.reject(refusal);
        // The copy is still being cleared: it answers for nothing already.
        await vi.waitFor(() => expect(forgetting).toHaveBeenCalled());
        expect(h.client.openedHere()).toBeUndefined();
        clearing.resolve();
        await vi.waitFor(() => expect(h.client.localListing('root')).toBeNull());
        expect(h.client.openedHere()).toBeUndefined();
    });

    test('is nothing of a family folder whose feed is refused', async () => {
        const client = createDriveClient(
            (async () => ({})) as unknown as Rpc,
            {
                changes: async () => {
                    throw refusal;
                },
            } as unknown as DriveApi,
            {
                view: async () => view('family'),
                signers: async () => ({}),
                mirror: createMemoryMirror(),
            },
        );
        await client.open(USER);
        expect(client.openedHere()).toEqual(answer);
        await client.buildCatalogue(WS).catch(() => {});
        await vi.waitFor(() => expect(client.withdrawn).toBe(true));
        expect(client.openedHere()).toBeUndefined();
    });

    test('is the server’s drive once it differs from the copy drawn from', async () => {
        const h = await setup();
        const told: unknown[] = [];
        h.client.subscribeWorkspace((news) => told.push(news));
        await h.client.open(USER);
        h.identity.resolve();
        h.server.resolve({ ...view('server', 2), changeSeq: 7 });
        await vi.waitFor(() => expect(told).toHaveLength(1));
        expect(h.client.openedHere()).toEqual({ ...answer, changeSeq: 7 });
    });
});

/*
 * A second step falls due while the drive is open: every Drive request answers 403 `forbidden`, which is about the session.
 * What is drawn stays, and so does the copy the next load draws from. The server's 404 for the drive, and a session that
 * ended, still take both. Fails if a second step that is due empties the app, or if a refusal no longer does.
 */
describe('a second step that falls due while the drive is open', () => {
    const child: NodeView = { ...root, id: 'notes', parentId: 'root', kind: 'file', changeSeq: 2 };
    const due = new DriveApiError('This needs your second step.', 'forbidden', 403);
    const page: ChangeFeed = {
        changes: [root, child].map((node) => ({ kind: 'node', changeSeq: node.changeSeq!, node })),
        nextCursor: 2,
        hasMore: false,
        resync: false,
        head: 2,
        droppedThrough: 0,
    };
    const endings = [
        ['the drive is gone', new DriveApiError('Not found.', 'not-found', 404)],
        ['the session ended', new DriveApiError('Sign in again.', 'forbidden', 401)],
    ] as const;

    async function drawnFrom(mirror: TreeMirror, answer: () => Error | null) {
        const asked = async <T>(value: T) => {
            const error = answer();
            if (error) throw error;
            return value;
        };
        const h = await setup('saved', {
            mirror,
            api: { workspace: () => asked(view('saved')), changes: () => asked(page) },
        });
        h.identity.resolve();
        const told: unknown[] = [];
        h.client.subscribeWorkspace((news) => told.push(news));
        await h.client.open(USER);
        await h.client.buildCatalogue(WS);
        const drawn = () => h.client.localListing('root')?.children.map((node) => node.id) ?? null;
        return { ...h, told, drawn };
    }
    const onDevice = async (mirror: TreeMirror) => ({
        workspace: (await mirror.savedWorkspace!(USER))?.workspaceId ?? null,
        rows: (await mirror.rows(WS)).length,
    });

    test.each(endings)('heard by the feed: nothing goes, until %s', async (_, ending) => {
        let error: Error | null = null;
        const mirror = createMemoryMirror();
        const h = await drawnFrom(mirror, () => error);
        await h.client.ready();
        expect(h.drawn()).toEqual(['notes']);

        error = due;
        await expect(h.client.changesSince(WS, 2)).rejects.toBe(due);
        await expect(h.client.catchUp()).rejects.toBe(due);
        expect(h.drawn()).toEqual(['notes']);
        expect(h.client.workspace?.workspaceId).toBe(WS);
        expect(h.told).toEqual([]);
        expect(await onDevice(mirror)).toEqual({ workspace: WS, rows: 2 });

        error = ending;
        await expect(h.client.changesSince(WS, 2)).rejects.toBe(ending);
        expect(h.drawn()).toBeNull();
        expect(h.told).toEqual([{ error: ending }]);
        expect(await onDevice(mirror)).toEqual({ workspace: null, rows: 0 });
    });

    test.each(endings)('heard as the next load opens: it draws, until %s', async (_, ending) => {
        const mirror = createMemoryMirror();
        await drawnFrom(mirror, () => null);

        const load = await drawnFrom(mirror, () => due);
        await expect(load.client.ready()).rejects.toBe(due);
        expect(load.drawn()).toEqual(['notes']);
        expect(load.told).toEqual([]);
        expect(await onDevice(mirror)).toEqual({ workspace: WS, rows: 2 });

        const next = await drawnFrom(mirror, () => ending);
        await vi.waitFor(async () =>
            expect(await onDevice(mirror)).toEqual({ workspace: null, rows: 0 }),
        );
        expect(next.drawn()).toBeNull();
    });
});

describe('a server that refuses what was drawn', () => {
    test('before the identity opens: writes stay shut, though the identity opens after', async () => {
        const h = await setup();
        await h.client.open(USER);
        h.server.reject(new DriveApiError('Not found.', 'not-found' as never, 404));
        await vi.waitFor(async () => expect(await h.mirror.savedWorkspace!(USER)).toBeNull());
        h.identity.resolve();
        await expect(h.client.ready()).rejects.toThrow('Not found.');
        await expect(
            h.client.rename({ ...root, name: 'Drive' } as DriveNode, 'Mine'),
        ).rejects.toThrow();
        expect(h.index('driveSealMetadata')).toBe(-1);
        expect(h.index('driveVerify')).toBe(-1);
    });
});

/*
 * The grant kept on the device opens first, and the server's arrives at the same key version. The
 * real worker opens it all the same: a grant that opens to another key at that version is
 * refused, never taken for the one the copy opened, and nothing is sealed under either.
 */
describe('the server’s grant at the version the kept one opened', () => {
    const REAL_USER = '11111111-1111-4111-8111-111111111111';
    const REAL_WS = '22222222-2222-4222-8222-222222222222';

    async function realDevice() {
        const account = crypto.getRandomValues(new Uint8Array(32));
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(account, deviceKey, {
            userId: REAL_USER,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: 'device',
        });
        const session = createCryptoSession();
        let id = 0;
        const operations: string[] = [];
        const call = ((operation: string, input: unknown) => {
            operations.push(operation);
            return session.handle({ id: ++id, operation, input } as Parameters<
                typeof session.handle
            >[0]);
        }) as unknown as Rpc;
        await call('restore', { deviceKey, bundle });
        const identity = await createIdentity(account, REAL_USER);
        return { account, call, operations, identity };
    }

    async function drawnWith(served: (account: Uint8Array<ArrayBuffer>, kept: unknown) => unknown) {
        const d = await realDevice();
        const kept = await createWorkspaceGrant(d.account, REAL_USER, REAL_WS, 1);
        const view = (grant: unknown) => ({
            workspaceId: REAL_WS,
            changeSeq: 1,
            grant,
            root: { ...root, workspaceId: REAL_WS },
            rotation: null,
        });
        const mirror = createMemoryMirror();
        await mirror.keepWorkspace!(REAL_USER, view(kept) as never);
        const answer = view(await served(d.account, kept));
        const api = {
            workspace: async () => answer,
            document: async () => ({ document: null }),
            putDocument: async () => ({ document: { version: 1 } }),
        } as unknown as DriveApi;
        const told: unknown[] = [];
        const client = createDriveClient(d.call, api, {
            mirror,
            openIdentity: () => d.call('identityOpen', { userId: REAL_USER, identity: d.identity }),
        });
        client.subscribeWorkspace((news) => told.push(news));
        await client.open(REAL_USER);
        return { ...d, client, mirror, told };
    }

    test('another key at that version is refused: the copy goes, and nothing is sealed', async () => {
        const d = await drawnWith((account) =>
            createWorkspaceGrant(account, REAL_USER, REAL_WS, 1),
        );
        await expect(d.client.saveTags(emptyRegistry())).rejects.toThrow(
            /isn’t the one this browser opened/,
        );
        expect(d.operations).not.toContain('driveSealDocument');
        expect(d.told).toHaveLength(1);
        expect(await d.mirror.savedWorkspace!(REAL_USER)).toBeNull();
        expect(d.client.workspace).toBeUndefined();
    });

    test('a grant sealed for another drive, served as this one, is refused', async () => {
        const OTHER_WS = '33333333-3333-4333-8333-333333333333';
        const d = await drawnWith((account) =>
            createWorkspaceGrant(account, REAL_USER, OTHER_WS, 1),
        );
        await expect(d.client.saveTags(emptyRegistry())).rejects.toThrow(/belongs to another/);
        expect(d.operations).not.toContain('driveSealDocument');
        expect(d.told).toHaveLength(1);
        expect(await d.mirror.savedWorkspace!(REAL_USER)).toBeNull();
    });

    test('the same grant is confirmed, and a write goes', async () => {
        const d = await drawnWith((_account, kept) => kept);
        await d.client.saveTags(emptyRegistry());
        expect(d.operations).toContain('driveSealDocument');
        expect(d.told).toEqual([]);
        expect(d.client.workspace?.workspaceId).toBe(REAL_WS);
    });
});

/*
 * What is asked of the server, not the worker, waits for the server's workspace too: a check that
 * failed (Couldn't check) settles a row as surely as one that passed, and a settled row offers
 * Trash. A refusal heard on the feed while the workspace is asked for stands over that answer.
 */
describe('a check that waits for the drive', () => {
    test('goes by whom this person trusts once it runs, not as it was asked for', async () => {
        let trusted: Record<string, { current: string; retired: string[] }> = {
            sam: { current: 'sams-key', retired: [] },
        };
        const h = await setup('saved', { signers: (async () => trusted) as never });
        await h.client.open(USER);
        h.server.resolve(view('saved'));
        const checking = h.client.checkNow([root]);
        await new Promise((done) => setTimeout(done, 20));
        expect(h.index('driveVerify')).toBe(-1);
        // Sam is removed while the identity is still opening.
        trusted = {};
        h.identity.resolve();
        await checking;
        const checks = h.calls.filter((call) => call.operation === 'driveVerify');
        expect(checks.map((call) => call.input.signers)).toEqual([{}]);
    });
});

describe('changes asked of the server', () => {
    const child: NodeView = { ...root, id: 'notes', parentId: 'root', kind: 'file', changeSeq: 2 };
    const feed = (changes: NodeView[]): ChangeFeed => ({
        changes: changes.map((node) => ({ kind: 'node', changeSeq: node.changeSeq!, node })),
        nextCursor: 2,
        hasMore: false,
        resync: false,
        head: 2,
        droppedThrough: 0,
    });

    test('a trash of a row the feed settled waits for the server’s workspace', async () => {
        const trashed: string[][] = [];
        const h = await setup('saved', {
            api: {
                changes: async () => feed([root, child]),
                trashBatch: async (_ws: string, ids: string[]) => {
                    trashed.push(ids);
                    return { results: [] };
                },
            },
            // The people she trusts don't load: every row reads Couldn't check, and settles.
            signers: async () => {
                throw new Error('HushOS couldn’t load the people you trust.');
            },
        });
        await h.client.open(USER);
        h.identity.resolve();
        void h.client.buildCatalogue(WS);
        await vi.waitFor(() => expect(h.client.rowSettled('notes')).toBe(true));
        const trashing = h.client.trashMany(WS, ['notes']);
        await new Promise((done) => setTimeout(done, 20));
        expect(trashed).toEqual([]);
        h.server.resolve(view('saved'));
        await trashing;
        expect(trashed).toEqual([['notes']]);
    });

    test('a refusal on the feed while the workspace is asked for stands over its late answer', async () => {
        let asked = 0;
        const later = deferred<ReturnType<typeof view>>();
        const refusal = new DriveApiError('Not found.', 'not-found', 404);
        const h = await setup('saved', {
            api: {
                workspace: () => (++asked === 1 ? later.promise : Promise.reject(refusal)),
                changes: async () => {
                    throw refusal;
                },
            },
        });
        await h.client.open(USER);
        h.identity.resolve();
        await h.client.buildCatalogue(WS);
        await vi.waitFor(async () => expect(await h.mirror.savedWorkspace!(USER)).toBeNull());
        // The workspace asked for before the refusal answers now, as if all were well.
        later.resolve(view('saved'));
        await new Promise((done) => setTimeout(done, 20));
        expect(h.client.workspace).toBeUndefined();
        expect(await h.mirror.savedWorkspace!(USER)).toBeNull();
        // Writes ask afresh, and are refused with it.
        await expect(h.client.ready()).rejects.toBe(refusal);
        expect(asked).toBe(2);
    });

    test('shares sent to this account are not opened, nor their senders pinned, before it', async () => {
        const pinned: string[] = [];
        let asked = 0;
        const h = await setup('saved', {
            api: {
                sharedWithMe: async () => {
                    asked++;
                    return {
                        shares: [
                            {
                                id: 's1',
                                workspaceId: 'theirs',
                                node: { ...child, workspaceId: 'theirs' },
                                granter: { id: 'maya' },
                            },
                        ],
                    };
                },
            },
            trustGranters: async (asked) => {
                pinned.push(...asked.map(({ granter }) => granter.id));
                throw new Error('Not pinned in this test.');
            },
        });
        await h.client.open(USER);
        h.identity.resolve();
        const mounting = h.client.mountShares();
        await new Promise((done) => setTimeout(done, 20));
        // The list is on its way already, beside the drive's own confirmation.
        expect(asked).toBe(1);
        expect(pinned).toEqual([]);
        h.server.resolve(view('saved'));
        await mounting;
        expect(pinned).toEqual(['maya']);
        expect(asked).toBe(1);
    });

    test('a list asked for before a lock is judged by nobody after it', async () => {
        const pinned: string[] = [];
        const h = await setup('saved', {
            api: {
                sharedWithMe: async () => ({
                    shares: [
                        {
                            id: 's1',
                            workspaceId: 'theirs',
                            node: { ...child, workspaceId: 'theirs' },
                            granter: { id: 'maya' },
                        },
                    ],
                }),
            },
            trustGranters: async (asked) => {
                pinned.push(...asked.map(({ granter }) => granter.id));
                throw new Error('Not pinned in this test.');
            },
        });
        await h.client.open(USER);
        h.identity.resolve();
        const mounting = h.client.mountShares();
        const refused = expect(mounting).rejects.toThrow();
        h.client.close();
        h.server.resolve(view('saved'));
        await refused;
        expect(pinned).toEqual([]);
    });
});

/*
 * An operation on this account's own drive starts once the server has confirmed that very drive,
 * and changes nothing before (docs/fast-open-design.md, rule 9); cleaning up after one already
 * under way never waits for that.
 */
describe('an open the lock overtook, another account’s unlock after it', () => {
    const OTHER = 'other-account';
    const theirs = { ...view('theirs'), workspaceId: 'ws-2', root: { ...root, id: 'root-2' } };
    const ofTheirs = { workspaceId: 'ws-2', root: theirs.root, changeSeq: 1 };
    /* A device that kept both accounts' drives, with one of the mirror's calls held for the first. */
    async function shared(call: 'savedWorkspace' | 'forgetWorkspace') {
        const mirror = createMemoryMirror();
        const through = mirror[call]!.bind(mirror) as (userId: string) => Promise<unknown>;
        const held = deferred();
        mirror[call] = (async (userId: string) => {
            if (userId === USER) await held.promise;
            return through(userId);
        }) as never;
        const answers = [deferred<unknown>(), deferred<unknown>()];
        let asked = 0;
        const h = await setup('saved', {
            mirror,
            api: { workspace: () => answers[asked++]!.promise },
        });
        await mirror.keepWorkspace!(OTHER, theirs as never);
        return { ...h, held, answers };
    }

    test('answers with neither drive, and leaves the one open now alone', async () => {
        const h = await shared('savedWorkspace');
        const late = h.client.open(USER);
        late.catch(() => {});
        h.client.close();
        expect(await h.client.open(OTHER)).toEqual(ofTheirs);
        h.held.resolve();
        await expect(late).rejects.toThrow('Unlock your account first.');
        expect(h.opened('saved')).toBe(-1);
        expect(h.client.drawnWorkspace?.workspaceId).toBe('ws-2');
        // Still the open it was: nothing has the second account's drive opened over again.
        const opens = h.calls.length;
        expect(await h.client.open(OTHER)).toEqual(ofTheirs);
        expect(h.calls.length).toBe(opens);
    });

    test('a family folder’s open leaves its client shut', async () => {
        const folder = deferred<ReturnType<typeof view>>();
        const worker = (async () => ({})) as unknown as Rpc;
        const client = createDriveClient(worker, {} as DriveApi, { view: () => folder.promise });
        const late = client.open(USER);
        client.close();
        folder.resolve(view('family'));
        await expect(late).rejects.toThrow('Unlock your account first.');
        expect(client.workspace).toBeUndefined();
    });

    test('its refusal, still clearing the first account’s copy, isn’t said of the second’s drive', async () => {
        const h = await shared('forgetWorkspace');
        const told: unknown[] = [];
        h.client.subscribeWorkspace((news) => told.push(news));
        await h.client.open(USER);
        const refusal = new DriveApiError('Not found.', 'not-found' as never, 404);
        const refused = h.client.ready();
        h.identity.resolve();
        h.answers[0]!.reject(refusal);
        await vi.waitFor(() => expect(h.client.drawnWorkspace).toBeUndefined());
        h.client.close();
        await h.client.open(OTHER);
        void h.client.buildCatalogue('ws-2');
        h.answers[1]!.resolve(theirs);
        await vi.waitFor(() => expect(h.client.catalogueState.phase).toBe('ready'));
        h.held.resolve();
        await expect(refused).rejects.toBe(refusal);
        expect(told).toEqual([]);
        expect(h.client.catalogueState).toMatchObject({ phase: 'ready', error: null });
        expect(await h.client.open(OTHER)).toEqual(ofTheirs);
    });
});

describe('an own-drive operation and the drive it was asked of', () => {
    const child: NodeView = { ...root, id: 'notes', parentId: 'root', kind: 'file', changeSeq: 2 };
    const refusal = new DriveApiError('Not found.', 'not-found', 404);
    const ledger = () => {
        const removed: string[] = [];
        return {
            removed,
            ledger: {
                read: async () => ({ shares: { notes: ['sam'] }, links: { l1: 'notes' } }),
                addShare: async () => {},
                removeShare: async (_node: string, person: string) => void removed.push(person),
                addLink: async () => {},
                removeLink: async (id: string) => void removed.push(id),
            },
        };
    };

    test('a write asked of the drawn drive is refused when the server answers with another', async () => {
        const trashed: string[][] = [];
        const h = await setup('saved', {
            api: {
                trashBatch: async (_ws: string, ids: string[]) => {
                    trashed.push(ids);
                    return { results: [] };
                },
            },
        });
        await h.client.open(USER);
        h.identity.resolve();
        const trashing = h.client.trashMany(WS, ['notes']);
        h.server.resolve({ ...view('other'), workspaceId: 'ws-2', root: { ...root, id: 'r2' } });
        await expect(trashing).rejects.toThrow();
        expect(trashed).toEqual([]);
    });

    test('a stop that can’t reach the server leaves the sharing ledger as it was', async () => {
        const l = ledger();
        const h = await setup('saved', { ledger: l.ledger });
        await h.client.open(USER);
        h.identity.resolve();
        h.server.reject(refusal);
        const node = { ...child, name: 'notes' } as DriveNode;
        await expect(
            h.client.revokeShare(node, { id: 's1', grantee: { id: 'sam' } } as never),
        ).rejects.toBe(refusal);
        await expect(h.client.revokeLink(node, { id: 'l1' } as never)).rejects.toBe(refusal);
        expect(l.removed).toEqual([]);
    });

    test('a write asked for before a lock is never sent after it', async () => {
        const trashed: string[][] = [];
        const h = await setup('saved', {
            api: {
                trashBatch: async (_ws: string, ids: string[]) => {
                    trashed.push(ids);
                    return { results: [] };
                },
            },
        });
        await h.client.open(USER);
        const trashing = h.client.trashMany(WS, ['notes']);
        // Locked, and unlocked again: the same drive opens and is confirmed in the next session.
        h.client.close();
        await h.client.open(USER);
        h.identity.resolve();
        h.server.resolve(view('saved'));
        await h.client.ready();
        await expect(trashing).rejects.toThrow(/Unlock/);
        expect(trashed).toEqual([]);
    });

    test('sealing shares again after replacing keys waits for the drive, and says when it can’t', async () => {
        const l = ledger();
        const h = await setup('saved', {
            ledger: l.ledger,
            trustGrantee: async () => ({
                keyVersion: 1,
                encryptionPublicKey: 'x',
                kemPublicKey: 'k',
            }),
        });
        await h.client.open(USER);
        h.identity.resolve();
        const upgrading = h.client.upgradeShares({ all: true });
        h.server.reject(refusal);
        await expect(upgrading).rejects.toBe(refusal);
    });

    test('a walk’s batch commits and drops its keys though the drive is refused meanwhile', async () => {
        let asked = 0;
        let client!: ReturnType<typeof createDriveClient>;
        let batches = 0;
        const h = await setup('saved', {
            api: {
                // Confirmed once; refused from the moment the feed is.
                workspace: async () => {
                    if (++asked > 1) throw refusal;
                    return view('saved');
                },
                changes: async () => {
                    throw refusal;
                },
                children: async () => ({
                    folder: root,
                    ancestors: [],
                    children: [],
                    nextCursor: null,
                }),
                startRotation: async () => ({ rotation: { nodeId: 'root', targetEpoch: 9 } }),
                rotationWork: async () =>
                    batches++ === 0
                        ? {
                              done: false,
                              nextCursor: null,
                              nodes: [{ ...root, depth: 0, versions: [], shares: [], links: [] }],
                          }
                        : { done: true, nextCursor: null, nodes: [] },
                rotateNodes: async () => {
                    // The feed refuses the drive while the batch is on its way.
                    await client.buildCatalogue(WS);
                    return { results: [{ id: 'root', status: 'ok' }] };
                },
            },
        });
        client = h.client;
        h.identity.resolve();
        await h.client.open(USER);
        await h.client.ready();
        await h.client.rotate({ ...root, name: 'Drive' } as never).catch(() => {});
        expect(h.index('driveRotateNodes')).toBeGreaterThan(-1);
        expect(h.index('driveRotateCommit')).toBeGreaterThan(h.index('driveRotateNodes'));
        expect(h.index('driveRotateDrop')).toBeGreaterThan(h.index('driveRotateNodes'));
        expect(h.client.workspace).toBeUndefined();
    });
});

/*
 * Another drive in place of the one drawn is a reset (another account's copy, or a misbehaving
 * server): nothing asked of the drawn one is retargeted at it, and a check that waited on it is
 * refused with it, never read as Couldn't check and acted on.
 */
test('how many files wait from links is asked at once, with one’s own drive not confirmed', async () => {
    const links = [{ linkId: 'link', files: 2 }];
    const h = await setup('saved', { api: { waitingCounts: async () => ({ links }) } });
    await h.client.open(USER);
    // The server never says which drive is theirs: a family's folder is deletable all the same.
    expect(await h.client.waitingCounts()).toEqual(links);
});

describe('what was asked of a drive the server replaced', () => {
    const other = () =>
        ({ ...view('other'), workspaceId: 'ws-2', root: { ...root, id: 'root-2' } }) as never;

    test('emptying the Trash goes nowhere, least of all to the other drive', async () => {
        const emptied: string[] = [];
        const h = await setup('saved', {
            api: {
                emptyTrash: async (ws: string) => {
                    emptied.push(ws);
                    return { remaining: 0 };
                },
            },
        });
        await h.client.open(USER);
        h.identity.resolve();
        const emptying = h.client.emptyTrash();
        h.server.resolve(other());
        await expect(emptying).rejects.toThrow();
        expect(emptied).toEqual([]);
    });

    test('a rename of a row of it is refused, not checked as someone else’s and sent', async () => {
        const renamed: string[] = [];
        const h = await setup('saved', {
            api: {
                rename: async (ws: string) => {
                    renamed.push(ws);
                    return { node: { ...root, metadataVersion: 2 } };
                },
            },
        });
        await h.client.open(USER);
        h.identity.resolve();
        const renaming = h.client.rename({ ...root, name: 'Drive' } as DriveNode, 'Mine');
        h.server.resolve(other());
        await expect(renaming).rejects.toThrow();
        // Open again: the other drive is confirmed now, and still nothing of the old one goes.
        await h.client.open(USER);
        await expect(
            h.client.rename({ ...root, name: 'Drive' } as DriveNode, 'Mine'),
        ).rejects.toThrow(/drive changed/);
        expect(h.index('driveSealMetadata')).toBe(-1);
        expect(renamed).toEqual([]);
    });

    test('a share stopped while it waits for the drive is never sent', async () => {
        let asked = 0;
        const later = deferred<ReturnType<typeof view>>();
        const sent: string[] = [];
        let told = 0;
        const refusal = new DriveApiError('Not found.', 'not-found', 404);
        let client!: ReturnType<typeof createDriveClient>;
        const stop = new AbortController();
        const h = await setup('saved', {
            api: {
                workspace: () => (++asked === 1 ? Promise.resolve(view('saved')) : later.promise),
                changes: async () => {
                    throw refusal;
                },
                share: async () => {
                    sent.push('share');
                    return { share: { id: 's1' } };
                },
            },
            // The feed refuses the drive while the share is sealed: it waits for the drive again.
            sealing: () => client.buildCatalogue(WS),
        });
        client = h.client;
        h.identity.resolve();
        await client.open(USER);
        await client.ready();
        const sharing = client.share(
            { ...root, name: 'Drive' } as DriveNode,
            { userId: 'sam', keyVersion: 1, encryptionPublicKey: 'x', kemPublicKey: 'k' },
            'viewer',
            {
                signal: stop.signal,
                onSend: () => {
                    told++;
                },
            },
        );
        await vi.waitFor(() => expect(asked).toBe(2));
        stop.abort();
        later.resolve(view('saved'));
        await expect(sharing).rejects.toThrow();
        expect(sent).toEqual([]);
        expect(told).toBe(0);
    });
});

/*
 * What a confirmation that failed for a while leaves behind: rows whose checks waited on it are
 * checked once it stands, a stop that couldn't be sent leaves the sharing ledger as it was, and a
 * late refusal of an attempt voided since never undoes the one that stood.
 */
describe('after a confirmation that failed', () => {
    const child: NodeView = { ...root, id: 'notes', parentId: 'root', kind: 'file', changeSeq: 2 };
    const feed = (): ChangeFeed => ({
        changes: [root, child].map((node) => ({ kind: 'node', changeSeq: node.changeSeq!, node })),
        nextCursor: 2,
        hasMore: false,
        resync: false,
        head: 2,
        droppedThrough: 0,
    });
    const refusal = new DriveApiError('Not found.', 'not-found', 404);

    test('rows whose checks waited on it are checked once it stands, and are found', async () => {
        let reachable = false;
        const h = await setup('saved', {
            api: {
                // Out of reach while the tree opens, there once it is back.
                workspace: async () => {
                    if (!reachable) throw new TypeError('Failed to fetch');
                    return view('saved');
                },
                changes: async () => feed(),
            },
        });
        h.identity.resolve();
        await h.client.open(USER);
        await h.client.buildCatalogue(WS);
        expect(h.client.catalogueState.phase).toBe('ready');
        expect(h.client.rowSettled('notes')).toBe(false);
        // The app asks again (DriveRuntime's retry): the drive is confirmed.
        reachable = true;
        await h.client.ready();
        await vi.waitFor(() => expect(h.client.rowSettled('notes')).toBe(true));
        expect(h.client.search('Drive').map((hit) => hit.node.id)).toContain('notes');
    });

    test('a stop refused right before it is sent puts the ledger back, and sends nothing', async () => {
        let asked = 0;
        let client!: ReturnType<typeof createDriveClient>;
        const sent: string[] = [];
        const shares: Record<string, string[]> = { notes: ['sam'] };
        const links: Record<string, string> = { l1: 'notes' };
        const h = await setup('saved', {
            api: {
                workspace: async () => {
                    if (++asked > 1) throw refusal;
                    return view('saved');
                },
                changes: async () => {
                    throw refusal;
                },
                revokeShare: async () => void sent.push('share'),
                revokeLink: async () => void sent.push('link'),
            },
            ledger: {
                read: async () => ({ shares, links }),
                addShare: async (node, person) => void (shares[node] = [person]),
                // The feed refuses the drive while the ledger is saved.
                removeShare: async (node) => {
                    delete shares[node];
                    await client.buildCatalogue(WS);
                },
                addLink: async (id, node) => void (links[id] = node),
                removeLink: async (id) => {
                    delete links[id];
                    await client.buildCatalogue(WS);
                },
            },
        });
        client = h.client;
        h.identity.resolve();
        await client.open(USER);
        await client.ready();
        const node = { ...child, name: 'notes' } as DriveNode;
        await expect(
            client.revokeShare(node, { id: 's1', grantee: { id: 'sam' } } as never),
        ).rejects.toBe(refusal);
        expect(shares).toEqual({ notes: ['sam'] });
        expect(sent).toEqual([]);
    });

    test('a late refusal of an attempt a withdrawal voided leaves the one that stood', async () => {
        let asked = 0;
        const first = deferred<ReturnType<typeof view>>();
        const h = await setup('saved', {
            api: {
                workspace: () => (++asked === 1 ? first.promise : Promise.resolve(view('saved'))),
                changes: async () => {
                    throw refusal;
                },
            },
        });
        h.identity.resolve();
        await h.client.open(USER);
        // The feed refuses while the first attempt is out; a fresh one then stands.
        await h.client.buildCatalogue(WS);
        await h.client.ready();
        expect(h.client.workspace?.workspaceId).toBe(WS);
        first.reject(refusal);
        await new Promise((done) => setTimeout(done, 20));
        expect(h.client.workspace?.workspaceId).toBe(WS);
        expect((await h.mirror.savedWorkspace!(USER))?.workspaceId).toBe(WS);
    });
});

describe('readiness coming back, and a refusal heard on the feed', () => {
    const child: NodeView = { ...root, id: 'notes', parentId: 'root', kind: 'file', changeSeq: 2 };
    const feed = (): ChangeFeed => ({
        changes: [root, child].map((node) => ({ kind: 'node', changeSeq: node.changeSeq!, node })),
        nextCursor: 2,
        hasMore: false,
        resync: false,
        head: 2,
        droppedThrough: 0,
    });
    const refusal = new DriveApiError('Not found.', 'not-found', 404);

    test('rows checked again once the identity, failing after the drive confirmed, opens', async () => {
        let opens = false;
        const h = await setup('saved', {
            api: { workspace: async () => view('saved'), changes: async () => feed() },
            openIdentity: async () => {
                if (!opens) throw new Error('The identity didn’t open.');
            },
        });
        await h.client.open(USER);
        await vi.waitFor(() => expect(h.client.workspace?.workspaceId).toBe(WS));
        await h.client.buildCatalogue(WS);
        expect(h.client.rowSettled('notes')).toBe(false);
        // The app asks again: the identity opens this time, and the drive was confirmed already.
        opens = true;
        await h.client.ready();
        await vi.waitFor(() => expect(h.client.rowSettled('notes')).toBe(true));
        expect(h.client.search('Drive').map((hit) => hit.node.id)).toContain('notes');
    });

    test('a refusal on the feed is said to the app, and the next open asks the server', async () => {
        let asked = 0;
        const told: unknown[] = [];
        const h = await setup('saved', {
            api: {
                workspace: async () => {
                    if (++asked > 1) throw refusal;
                    return view('saved');
                },
                changes: async () => {
                    throw refusal;
                },
            },
        });
        h.client.subscribeWorkspace((news) => told.push(news));
        h.identity.resolve();
        await h.client.open(USER);
        await h.client.ready();
        await h.client.buildCatalogue(WS);
        expect(told).toEqual([{ error: refusal }]);
        await expect(h.client.open(USER)).rejects.toBe(refusal);
        expect(asked).toBe(2);
    });

    test('search says it is still getting ready while rows wait for their checks', async () => {
        let opens = false;
        const h = await setup('saved', {
            api: { workspace: async () => view('saved'), changes: async () => feed() },
            openIdentity: async () => {
                if (!opens) throw new Error('The identity didn’t open.');
            },
        });
        await h.client.open(USER);
        await vi.waitFor(() => expect(h.client.workspace?.workspaceId).toBe(WS));
        await h.client.buildCatalogue(WS);
        expect(h.client.catalogueState.phase).toBe('ready');
        expect(h.client.rowSettled('notes')).toBe(false);
        // An empty answer now is "not yet", never "no matches".
        expect(h.client.settling()).toBe(true);
        opens = true;
        await h.client.ready();
        await vi.waitFor(() => expect(h.client.rowSettled('notes')).toBe(true));
        expect(h.client.settling()).toBe(false);
    });

    test('checks refused while the drive wasn’t confirmed run again by themselves, at the next poll it can be', async () => {
        let opens = false;
        const h = await setup('saved', {
            api: { workspace: async () => view('saved'), changes: async () => feed() },
            openIdentity: async () => {
                if (!opens) throw new Error('The identity didn’t open.');
            },
        });
        await h.client.open(USER);
        await h.client.buildCatalogue(WS);
        // Still refused: the poll that asks is no worse for it, and the next asks again.
        await h.client.changesSince(WS, 2);
        await new Promise((resolve) => setImmediate(resolve));
        expect(h.client.rowSettled('notes')).toBe(false);
        opens = true;
        // Nobody presses anything: the tab only polls, with nothing new on the feed.
        await h.client.changesSince(WS, 2);
        await vi.waitFor(() => expect(h.client.rowSettled('notes')).toBe(true));
        expect(h.client.settling()).toBe(false);
    });

    test('a catalogue not begun, or that couldn’t be built, has no last word on search or tags', async () => {
        let offline = true;
        const h = await setup('saved', {
            api: {
                workspace: async () => view('saved'),
                changes: async () => {
                    if (offline) throw new Error('Failed to fetch');
                    return feed();
                },
            },
            openIdentity: async () => {},
        });
        await h.client.open(USER);
        expect(h.client.catalogueState.phase).toBe('idle');
        expect(h.client.settling()).toBe(true);
        await h.client.buildCatalogue(WS).catch(() => {});
        expect(h.client.catalogueState.phase).toBe('failed');
        expect(h.client.settling()).toBe(true);
        offline = false;
        await h.client.buildCatalogue(WS);
        await vi.waitFor(() => expect(h.client.settling()).toBe(false));
    });
});

/*
 * Rule 9's write gate (write-gate.ts) in front of the sharing ledger and a grant's stop: a write
 * it keeps back was never sent, and a stop is checked where the request really leaves.
 */
describe('sharing through the write gate', () => {
    const child: NodeView = { ...root, id: 'notes', parentId: 'root', kind: 'file', changeSeq: 2 };
    const feed = (): ChangeFeed => ({
        changes: [root, child].map((node) => ({ kind: 'node', changeSeq: node.changeSeq!, node })),
        nextCursor: 2,
        hasMore: false,
        resync: false,
        head: 2,
        droppedThrough: 0,
    });
    /* A drive built and confirmed, whose polls fail while `offline` and whose pulls wait while `held`. */
    async function behindable(extra: Parameters<typeof setup>[1] = {}) {
        const net = {
            offline: false,
            held: null as ReturnType<typeof deferred<void>> | null,
            /* Where the server's feed stands: past 2, it has news this catalogue hasn't filed. */
            head: 2,
        };
        const sent: string[] = [];
        const h = await setup('saved', {
            graceMs: 0,
            ...extra,
            api: {
                workspace: async () => view('saved'),
                changes: async (_ws: string, _since: number, limit?: number) => {
                    if (net.offline && limit === undefined) throw new TypeError('Failed to fetch');
                    if (net.held && limit !== undefined) await net.held.promise;
                    return { ...feed(), nextCursor: net.head, head: net.head };
                },
                revokeShare: async () => void sent.push('revokeShare'),
                revokeLink: async () => void sent.push('revokeLink'),
                share: async () => (sent.push('share'), { share: { id: 's2' } }),
                ...extra.api,
            },
        });
        h.identity.resolve();
        await h.client.open(USER);
        await h.client.ready();
        await h.client.buildCatalogue(WS);
        expect(h.client.writeRefusal(WS, null)).toBeNull();
        return { ...h, net, sent };
    }
    const notes = { ...child, name: 'notes' } as DriveNode;

    test('a stop the gate keeps back leaves the ledger as it was, and sends nothing', async () => {
        const shares: Record<string, string[]> = { notes: ['sam'] };
        const links: Record<string, string> = { l1: 'notes' };
        const h = await behindable({
            ledger: {
                read: async () => ({ shares, links }),
                addShare: async (node, person) => void (shares[node] = [person]),
                removeShare: async (node) => {
                    delete shares[node];
                },
                addLink: async (id, node) => void (links[id] = node),
                removeLink: async (id) => {
                    delete links[id];
                },
            },
        });
        h.net.offline = true;
        await expect(h.client.changesSince(WS, 2)).rejects.toThrow('Failed to fetch');

        await expect(
            h.client.revokeShare(notes, { id: 's1', grantee: { id: 'sam' } } as never),
        ).rejects.toThrow(NOT_CAUGHT_UP);
        await expect(h.client.revokeLink(notes, { id: 'l1' } as never)).rejects.toThrow(
            NOT_CAUGHT_UP,
        );
        expect(shares).toEqual({ notes: ['sam'] });
        expect(links).toEqual({ l1: 'notes' });
        expect(h.sent).toEqual([]);
    });

    test('a stop refused while behind touches nothing: the ledger is left as it was', async () => {
        const shares: Record<string, string[]> = { notes: ['sam'] };
        let removals = 0;
        const h = await behindable({
            ledger: {
                read: async () => ({ shares, links: {} }),
                addShare: async (node, person) => void (shares[node] = [person]),
                removeShare: async (node) => {
                    removals++;
                    delete shares[node];
                },
                addLink: async () => {},
                removeLink: async () => {},
            },
        });
        // News the catch-up hasn't filed: behind.
        h.net.held = deferred();
        h.net.head = 3;
        await h.client.changesSince(WS, 2);
        await expect(
            h.client.revokeShare(notes, { id: 's1', grantee: { id: 'sam' } } as never),
        ).rejects.toThrow(ROW_UNSETTLED);
        expect(removals).toBe(0);
        expect(shares).toEqual({ notes: ['sam'] });
        expect(h.sent).toEqual([]);
        h.net.held.resolve();
    });

    test('a stop whose ledger write landed is sent, though news came meanwhile', async () => {
        const shares: Record<string, string[]> = { notes: ['sam'] };
        let h!: Awaited<ReturnType<typeof behindable>>;
        h = await behindable({
            ledger: {
                read: async () => ({ shares, links: {} }),
                addShare: async (node, person) => void (shares[node] = [person]),
                // While the ledger is saved, a poll hears of a change from another device.
                removeShare: async (node) => {
                    delete shares[node];
                    h.net.held = deferred();
                    h.net.head = 3;
                    await h.client.changesSince(WS, 2);
                },
                addLink: async () => {},
                removeLink: async () => {},
            },
        });
        await h.client.revokeShare(notes, { id: 's1', grantee: { id: 'sam' } } as never);
        // The person asked for it, and the ledger already says so: it went.
        expect(h.sent).toEqual(['revokeShare']);
        expect(shares).toEqual({});
        h.net.held!.resolve();
    });

    test('a family grant’s end the gate keeps back owes no removal from the folder’s list', async () => {
        let pending: unknown[] = [];
        const h = await behindable({
            familyShares: {
                rosters: async () => [],
                readMark: () => null,
                readPending: () => pending,
                writePending: (_ws: string, next: unknown[]) => void (pending = next),
            } as never,
        });
        h.net.offline = true;
        await expect(h.client.changesSince(WS, 2)).rejects.toThrow('Failed to fetch');

        await expect(
            h.client.endFamilyGrant(WS, {
                kind: 'share',
                id: 's1',
                nodeId: 'notes',
                granteeUserId: 'sam',
                record: null,
            }),
        ).rejects.toThrow(NOT_CAUGHT_UP);
        expect(pending).toEqual([]);
        expect(h.sent).toEqual([]);
    });

    test('a share met by news while it is sealed is refused at once, never said to be going', async () => {
        let h!: Awaited<ReturnType<typeof behindable>>;
        let told = 0;
        h = await behindable({
            // News comes while the share is sealed: it doesn't wait for the catch-up to file it.
            sealing: async () => {
                h.net.held = deferred();
                h.net.head = 3;
                await h.client.changesSince(WS, 2);
            },
        });
        await expect(
            h.client.share(
                notes,
                { userId: 'sam', keyVersion: 1, encryptionPublicKey: 'x', kemPublicKey: 'k' },
                'viewer',
                {
                    onSend: () => {
                        told++;
                    },
                },
            ),
        ).rejects.toThrow(ROW_UNSETTLED);
        expect(h.sent).toEqual([]);
        expect(told).toBe(0);
        h.net.held!.resolve();
    });

    test('a confirmed workspace past what the catalogue filed holds writes until a pull reaches it', async () => {
        let head = 2;
        const h = await setup('saved', {
            graceMs: 0,
            api: {
                // The server's feed stands at 5 as it confirms the drive; this device filed 2.
                workspace: async () => ({ ...view('saved'), changeSeq: 5 }),
                changes: async () => ({ ...feed(), nextCursor: head, head }),
            },
        });
        h.identity.resolve();
        await h.client.buildCatalogue(WS);
        await h.client.open(USER);
        await h.client.ready();
        expect(h.client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        head = 5;
        await h.client.changesSince(WS, 2);
        await vi.waitFor(() => expect(h.client.writeRefusal(WS, null)).toBeNull());
    });

    test('a share’s own change of its item is this session’s: a poll reporting it, not filed yet, holds nothing back', async () => {
        let h!: Awaited<ReturnType<typeof behindable>>;
        h = await behindable({
            api: {
                // Granting changes the item on the server, as sealedOnNode does.
                share: async () => {
                    h.net.head = 3;
                    return { share: { id: 's2' }, changeSeq: 3 };
                },
            },
        });
        // Its news can't be pulled.
        h.net.held = deferred();
        await h.client.share(
            notes,
            { userId: 'sam', keyVersion: 1, encryptionPublicKey: 'x', kemPublicKey: 'k' },
            'viewer',
        );
        await h.client.changesSince(WS, 2);
        expect(h.client.writeRefusal(WS, null)).toBeNull();
    });
});

/*
 * A page left open asks the server for its drive once more before it takes up a key change that had
 * stopped (`resumeRotationOf`). What that answer says of the drive counts as it does when it opens.
 */
describe('the drive asked for again, to take up a key change', () => {
    const child: NodeView = { ...root, id: 'notes', parentId: 'root', kind: 'file', changeSeq: 2 };
    const rotation = { id: 'r1', nodeId: 'notes', targetEpoch: 3 };
    // Read afresh from each answer, as it is off the wire.
    const running = () => ({ ...view('saved'), rotation: { ...rotation } as never });
    async function built(more: Record<string, unknown> = {}) {
        const at = { head: 2, answer: async () => view('saved') };
        const h = await setup('saved', {
            api: {
                ...more,
                workspace: () => at.answer(),
                changes: async (): Promise<ChangeFeed> => ({
                    changes: [root, child].map((node) => ({
                        kind: 'node',
                        changeSeq: node.changeSeq!,
                        node,
                    })),
                    nextCursor: at.head,
                    hasMore: false,
                    resync: false,
                    head: at.head,
                    droppedThrough: 0,
                }),
            },
        });
        h.identity.resolve();
        await h.client.open(USER);
        await h.client.buildCatalogue(WS);
        await h.client.ready();
        await vi.waitFor(() => expect(h.client.writeRefusal(WS, null)).toBeNull());
        return { ...h, at };
    }

    /* Else a move or a delete goes out over changes this page has just been told of and hasn't read. */
    test('holds writes until the changes it names are read, though the key change is over', async () => {
        const { client, at } = await built();
        at.head = 5;
        at.answer = async () => ({ ...view('saved'), changeSeq: 5 });
        expect(await client.resumeRotationOf(WS, 'notes')).toBeNull();
        expect(client.writeRefusal(WS, null)).not.toBeNull();
        await client.changesSince(WS, 2);
        await vi.waitFor(() => expect(client.writeRefusal(WS, null)).toBeNull());
    });

    /* Else the change waits for yet another opening: this one was told that none is running. */
    test('an answer from before a lock says nothing to the session after it', async () => {
        const { client, at } = await built();
        const late = deferred<ReturnType<typeof view>>();
        at.answer = () => late.promise;
        const before = client.resumeRotationOf(WS, 'notes');
        const refused = expect(before).rejects.toThrow('Unlock your account first.');
        await new Promise((done) => setTimeout(done, 20));
        client.close();
        at.answer = async () => running();
        await client.open(USER);
        await client.ready();
        late.resolve(view('saved'));
        await refused;
        expect(client.pendingRotation()).toEqual(rotation);
    });

    /* The same for a walk that ends only once the next session has begun. */
    test('a walk that outlives a lock leaves what the session after it was told', async () => {
        const last = deferred<{ nodes: never[]; next: null; done: boolean }>();
        const { client, at } = await built({
            children: async () => ({ folder: root, ancestors: [], children: [], next: null }),
            rotationWork: () => last.promise,
        });
        at.answer = async () => running();
        const walk = client.resumeRotationOf(WS, 'notes').catch(() => {});
        await new Promise((done) => setTimeout(done, 50));
        client.close();
        await client.open(USER);
        await client.ready();
        last.resolve({ nodes: [], next: null, done: true });
        await walk;
        expect(client.pendingRotation()).toEqual(rotation);
        expect(client.workspace?.workspaceId).toBe(WS);
    });

    /* The client counts as never opened after a lock, and lets a request through as a link visitor's. */
    test('a stop starts no change once the account was locked while an earlier one was finished', async () => {
        const last = deferred<{ nodes: never[]; next: null; done: boolean }>();
        const startRotation = vi.fn();
        const { client, at } = await built({
            children: async () => ({ folder: root, ancestors: [], children: [], next: null }),
            rotationWork: () => last.promise,
            startRotation,
        });
        at.answer = async () => running();
        const item = { id: 'notes', workspaceId: WS, kind: 'file', parentId: 'root' } as const;
        const walk = client.rotateSince(item, { started: false });
        const refused = expect(walk).rejects.toThrow();
        await new Promise((done) => setTimeout(done, 50));
        client.close();
        last.resolve({ nodes: [], next: null, done: true });
        await refused;
        expect(startRotation).not.toHaveBeenCalled();
    });

    /* The server's answer names changes this page hasn't read, which hold every write back. */
    test('a stop reads what the server names before it starts its change', async () => {
        const held: (string | null)[] = [];
        const { client, at } = await built({
            startRotation: async () => {
                held.push(client.writeRefusal(WS, null));
                throw new Error('Asked, and enough.');
            },
        });
        at.head = 5;
        at.answer = async () => ({ ...view('saved'), changeSeq: 5 });
        const item = { id: 'notes', workspaceId: WS, kind: 'file', parentId: 'root' } as const;
        await expect(client.rotateSince(item, { started: false })).rejects.toThrow('enough');
        expect(held).toEqual([null]);
    });

    test('a new grant has the drive drawn again under it', async () => {
        const { client, at, opened } = await built();
        const told: unknown[] = [];
        client.subscribeWorkspace((news) => told.push(news));
        at.answer = async () => view('server', 2);
        await client.resumeRotationOf(WS, 'notes');
        expect(opened('server')).toBeGreaterThan(0);
        expect(told).toEqual([{ opened: { workspaceId: WS, root, changeSeq: 1 } }]);
    });

    test('another drive served in its place is refused, and what was drawn goes', async () => {
        const { client, at } = await built();
        at.answer = async () => ({ ...view('saved'), workspaceId: 'another' });
        await expect(client.resumeRotationOf(WS, 'notes')).rejects.toThrow('isn’t the drive');
        expect(client.workspace).toBeUndefined();
        expect(client.localListing('root')).toBeNull();
    });

    /* A refusal of one's own drive would take the family's folder off the screen. */
    test('nothing is asked for a family folder’s item', async () => {
        const asked = vi.fn();
        const client = createDriveClient(
            (async () => ({})) as unknown as Rpc,
            { workspace: asked } as unknown as DriveApi,
            { view: async () => view('family'), signers: async () => ({}) },
        );
        await client.open(USER);
        await expect(client.resumeRotationOf(WS, 'notes')).rejects.toThrow('Open Drive first.');
        expect(asked).not.toHaveBeenCalled();
    });

    test.each([
        ['the drive is gone', new DriveApiError('Not found.', 'not-found', 404)],
        ['the session ended', new DriveApiError('Sign in again.', 'forbidden', 401)],
    ])('a refusal first heard there takes the drive from this device: %s', async (_, refusal) => {
        const { client, at, mirror } = await built();
        const told: unknown[] = [];
        client.subscribeWorkspace((news) => told.push(news));
        at.answer = async () => {
            throw refusal;
        };
        await expect(client.resumeRotationOf(WS, 'notes')).rejects.toBe(refusal);
        expect(client.workspace).toBeUndefined();
        expect(client.localListing('root')).toBeNull();
        expect(told).toEqual([{ error: refusal }]);
        expect(await mirror.savedWorkspace!(USER)).toBeNull();
        expect(await mirror.rows(WS)).toEqual([]);
    });
});
