import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { createIdentity } from '@hushos/crypto/identity';
import { createWorkspaceGrant } from '../../crypto/src/drive/workspace';
import { metadataStatement } from '../../db/src/signatures';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
    signerFor,
} from '../../db/test/helpers';
import { minted, share, type Account } from '../test/fixtures';
import type { DriveApi, NodeView } from './api';
import { DriveApiError } from './api';
import { createDriveClient, RotationUnopenedError, type Rpc } from './client';
import { MAX_FOLDER_BATCH } from './protocol';
import * as server from './server';

/*
 * A key change among items that don't open. An editor can leave any number of them in a shared
 * folder, under keys that are noise; the server can't tell. Stopping that editor's share must
 * still give new keys to everything the owner can open, however deep below those items it is, or
 * the editor's old keys go on opening it. The owner's client, worker and the server's own
 * functions are the real ones, on Postgres: the work is paged 200 items at a time, as it is live.
 */

vi.mock('./storage', () => ({ objectKey: () => '', primaryStore: () => ({}) }));

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;
type Placed = { id: string; keyEpoch: number };

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const bytes = (text: string) => Buffer.from(text, 'base64url');

let owner: Account;
let editor: Account;
let root: Uint8Array<ArrayBuffer>;
let identity: Awaited<ReturnType<typeof createIdentity>>;
let grant: Awaited<ReturnType<typeof createWorkspaceGrant>>;
/* The owner's worker, which made the tree. */
let mine: Call;
/* My files, and the folder shared with the editor, whose keys change. */
let top: NodeView;
let shared: NodeView;

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    root = crypto.getRandomValues(new Uint8Array(32));
    identity = await createIdentity(root, owner.userId);
    await createTestIdentity(owner.userId, {
        signingPublicKey: bytes(identity.signingPublicKey),
    });
    await holdOwnWorkspace(owner);
    grant = await createWorkspaceGrant(root, owner.userId, owner.workspaceId, 1);
    editor = await createTestAccount();
    await createTestIdentity(editor.userId);
    mine = await unlocked();
    const { id, seed } = minted('node', owner.workspaceId);
    const sealed = await seal(id, 'My files', { id: owner.workspaceId, keyEpoch: 1 });
    top = (await server.createRoot(owner.userId, owner.workspaceId, { ...sealed, idSeed: seed }))
        .root as NodeView;
    shared = await folder(top, 'Project');
    await share(owner, shared, editor, 'editor');
});
afterAll(closeDatabase);

/* A device of the owner's, unlocked: a worker of its own that holds no key of the tree yet. */
async function unlocked(): Promise<Call> {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: owner.userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: crypto.randomUUID(),
    });
    const session = createCryptoSession();
    let id = 0;
    const call = ((operation: string, input: unknown) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0])) as unknown as Call;
    await call('restore', { deviceKey, bundle });
    await call('identityOpen', { userId: owner.userId, identity });
    await call('driveOpenWorkspace', {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
        grant,
    });
    return call;
}
async function seal(id: string, name: string, parent: Placed) {
    const { nodes } = await mine('driveCreateNodes', {
        workspaceId: owner.workspaceId,
        nodes: [
            {
                id,
                kind: 'folder',
                parentId: parent.id,
                parentKeyEpoch: parent.keyEpoch,
                keyEpoch: 1,
                metadata: { name, mime: null, size: null, modified: null },
            },
        ],
    });
    const { keyEnvelope, metadataEnvelope, metadataSignature } = nodes[0]!;
    const parentKeyEpoch = parent.keyEpoch;
    return {
        id,
        keyEpoch: 1,
        parentKeyEpoch,
        keyEnvelope,
        metadataEnvelope,
        metadataSignature: metadataSignature!,
    };
}
/* A folder of the owner's that opens. */
async function folder(parent: Placed, name: string) {
    const { id, seed } = minted('node', owner.workspaceId);
    const sealed = await seal(id, name, parent);
    const { nodes } = await server.createFolders(owner.userId, owner.workspaceId, [
        { ...sealed, idSeed: seed, parentId: parent.id },
    ]);
    return nodes[0] as NodeView;
}
/* Noise for a name, signed by the editor as the server asks. */
function garbageName(nodeId: string, metadataVersion: number) {
    const metadataEnvelope = randomBytes(24 + 256 + 16);
    return {
        metadataEnvelope: b64(metadataEnvelope),
        metadataSignature: b64(
            signerFor(editor.userId).sign(
                metadataStatement({
                    workspaceId: owner.workspaceId,
                    nodeId,
                    kind: 'folder',
                    metadataVersion,
                    metadataEnvelope,
                }),
            ),
        ),
    };
}
/* `count` folders the editor leaves in `parent` that open for nobody. */
async function plant(parent: Placed, count: number) {
    const ids: string[] = [];
    while (ids.length < count) {
        const batch = Array.from({ length: Math.min(MAX_FOLDER_BATCH, count - ids.length) }, () => {
            const { id, seed } = minted('node', owner.workspaceId);
            ids.push(id);
            return {
                id,
                idSeed: seed,
                parentId: parent.id,
                keyEpoch: 1,
                parentKeyEpoch: parent.keyEpoch,
                keyEnvelope: b64(randomBytes(72)),
                ...garbageName(id, 1),
            };
        });
        await server.createFolders(editor.userId, owner.workspaceId, batch);
    }
    return ids;
}

/*
 * The owner's browser: the real client over the server's functions, each request and operation noted.
 * `look`: it may look at what fails (the owner's own may). Without, it walks as one that can't does: a
 * family member's, or one against a server from before.
 */
async function browser(call: Call = mine, { look = false } = {}) {
    const ws = owner.workspaceId;
    const requests: { what: string; of: string }[] = [];
    const tried: string[] = [];
    /* Run as each batch goes out, before the server takes it. */
    const hooks = { beforeBatch: async (_ids: string[]): Promise<void> => {} };
    const asked = <T>(what: string, of: string, answer: Promise<unknown>) => {
        requests.push({ what, of });
        return answer.catch((error: unknown) => {
            if (error instanceof server.DriveError)
                throw new DriveApiError(error.message, error.code, error.status);
            throw error;
        }) as Promise<T>;
    };
    const api = {
        workspace: async () => ({ ...(await server.getWorkspace(owner.userId)), grant }),
        children: (_ws: string, id: string, after?: string) =>
            asked('children', id, server.listChildren(owner.userId, ws, id, after)),
        startRotation: (_ws: string, id: string) =>
            asked('start', id, server.startRotation(owner.userId, ws, id)),
        rotationWork: (_ws: string, id: string, after?: string | null) =>
            asked('work', after ?? 'top', server.rotationWork(owner.userId, ws, id, after)),
        kept: (_ws: string, ask: { after?: string }) =>
            asked('kept', ws, server.kept(owner.userId, ws, ask)),
        rename: (_ws: string, id: string, input: Parameters<typeof server.renameNode>[3]) =>
            asked('rename', id, server.renameNode(owner.userId, ws, id, input)),
        lookAt: (_ws: string, ask: { items: string[]; had: server.HadPathWire[] }) =>
            look
                ? asked('look', ws, server.lookAt(owner.userId, ws, ask))
                : Promise.reject(new DriveApiError('Not found.', 'not-found', 404)),
        freezeNodes: (_ws: string, id: string, nodes: { id: string; changeSeq: number }[]) =>
            asked('freeze', id, server.freezeNodes(owner.userId, ws, id, nodes)),
        rotationItems: (_ws: string, id: string, items: string[]) =>
            asked('items', id, server.rotationItems(owner.userId, ws, id, items)),
        allocateEpochs: (_ws: string, count: number) =>
            asked('epochs', ws, server.allocateEpochs(owner.userId, ws, count)),
        rotateNodes: async (_ws: string, id: string, nodes: server.RotatedNodeWire[]) => {
            await hooks.beforeBatch(nodes.map((node) => node.id));
            return asked('rotate', id, server.rotateNodes(owner.userId, ws, id, nodes));
        },
    } as unknown as DriveApi;
    const worker = { answer: call as (operation: string, input: unknown) => Promise<unknown> };
    const rpc = (async (operation: string, input: unknown) => {
        if (operation === 'driveRotateNodes')
            tried.push(...(input as { nodes: { id: string }[] }).nodes.map((node) => node.id));
        return worker.answer(operation, input);
    }) as Rpc;
    const client = createDriveClient(rpc, api, { signers: async () => ({}) });
    await client.open(owner.userId);
    return { client, api, requests, tried, hooks, worker };
}

const changeKeys = (client: Awaited<ReturnType<typeof browser>>['client']) =>
    client.rotate(shared as never).catch((error: unknown) => error);

/* How many items the walk stopped at, by what of them doesn't open. */
function whatDoesNotOpen(stopped: unknown) {
    expect(stopped).toBeInstanceOf(RotationUnopenedError);
    const counts: Record<string, number> = {};
    for (const { what } of (stopped as RotationUnopenedError).items)
        counts[what] = (counts[what] ?? 0) + 1;
    return counts;
}

/* Which of `nodes` have the running change's keys, and open with them on a device that never saw any of it. */
async function rekeyed(...nodes: NodeView[]) {
    const { rotation } = await server.getWorkspace(owner.userId);
    const fresh = createDriveClient((await unlocked()) as Rpc, (await browser()).api, {
        signers: async () => ({}),
    });
    await fresh.open(owner.userId);
    const names: string[] = [];
    for (const node of nodes) {
        const { folder: row } = await fresh.listFolder(node.id);
        if (row.keyEpoch === rotation!.targetEpoch && !row.openError) names.push(row.name);
    }
    return names;
}

describe('a key change among items that don’t open', () => {
    test('re-keys everything that opens below a page and more of them, then says how many don’t', async () => {
        await plant(shared, 250);
        const plans = await folder(shared, 'Plans');
        const drafts = await folder(plans, 'Drafts');
        const old = await folder(drafts, 'Old');

        const { client, requests } = await browser();
        const stopped = await changeKeys(client);

        // The editor held every one of these keys.
        expect(await rekeyed(shared, plans, drafts, old)).toEqual([
            'Project',
            'Plans',
            'Drafts',
            'Old',
        ]);
        expect(stopped).toBeInstanceOf(RotationUnopenedError);
        expect(whatDoesNotOpen(stopped)).toEqual({ key: 250 });
        // Still the server's to finish: another device, or a later one, takes it up.
        expect((await server.getWorkspace(owner.userId)).rotation?.nodeId).toBe(shared.id);
        // Passed on the way down and once more at the end, never started over at each folder.
        expect(requests.filter(({ what }) => what === 'work').length).toBeLessThanOrEqual(12);
    });

    test('asks nothing for what is inside one, page after page', async () => {
        const [broken] = await plant(shared, 1);
        const inside = await plant({ id: broken!, keyEpoch: 1 }, 650);
        const deep = await folder(await folder(shared, 'Plans'), 'Drafts');

        const { client, requests, tried } = await browser();
        const stopped = await changeKeys(client);

        expect(await rekeyed(deep)).toEqual(['Drafts']);
        // One item doesn't open; the 650 in it are part of it.
        expect(whatDoesNotOpen(stopped)).toEqual({ key: 1 });
        expect(tried.filter((id) => inside.includes(id))).toEqual([]);
        expect(requests.filter(({ of }) => of === broken)).toEqual([]);
        // Each page of them read once while there was something to do, and once more at the end.
        const pages = requests.filter(({ what, of }) => what === 'work' && of !== 'top');
        expect(pages.length).toBeLessThanOrEqual(8);
    });

    test('goes past an item renamed to noise, and what is in it, without counting what is only late', async () => {
        await plant(shared, 210);
        const renamed = await folder(shared, 'Renamed');
        await server.renameNode(editor.userId, owner.workspaceId, renamed.id, {
            metadataVersion: 1,
            keyEpoch: 1,
            ...garbageName(renamed.id, 2),
        });
        const inRenamed = await folder(renamed, 'In it');
        const moving = await folder(shared, 'Moving');
        const inMoving = await folder(moving, 'In that');

        const { client, hooks } = await browser();
        // Another device changes it just before its turn, twice: refused as stale both times.
        let refusals = 0;
        hooks.beforeBatch = async (ids) => {
            if (!ids.includes(moving.id) || refusals === 2) return;
            refusals++;
            await server.trashNode(owner.userId, owner.workspaceId, moving.id);
            await server.restoreNode(owner.userId, owner.workspaceId, moving.id);
        };
        const stopped = await changeKeys(client);

        expect(refusals).toBe(2);
        expect(await rekeyed(moving, inMoving)).toEqual(['Moving', 'In that']);
        expect(whatDoesNotOpen(stopped)).toEqual({ key: 210, name: 1 });
        expect(await rekeyed(inRenamed)).toEqual([]);
    });

    test('tries again what failed for any other reason, and never counts it', async () => {
        await plant(shared, 210);
        const plans = await folder(shared, 'Plans');
        const drafts = await folder(plans, 'Drafts');

        const { client, worker } = await browser();
        const answer = worker.answer;
        let failures = 0;
        worker.answer = async (operation, input) => {
            const result = (await answer(operation, input)) as {
                nodes: { id: string; error?: string }[];
            };
            if (operation !== 'driveRotateNodes' || failures === 2) return result;
            return {
                ...result,
                nodes: result.nodes.map((node) => {
                    if (node.id !== plans.id) return node;
                    failures++;
                    // As the worker answers what isn't the envelope's doing.
                    return { id: node.id, error: 'This item could not be rotated.' };
                }),
            };
        };
        const stopped = await changeKeys(client);

        expect(failures).toBe(2);
        expect(await rekeyed(plans, drafts)).toEqual(['Plans', 'Drafts']);
        expect(whatDoesNotOpen(stopped)).toEqual({ key: 210 });
    });

    test('never takes an item in a newer format for one that doesn’t open', async () => {
        await plant(shared, 1);
        const newer = await folder(shared, 'Newer');
        const { client, api, tried } = await browser();
        const work = api.rotationWork.bind(api);
        api.rotationWork = async (...args) => {
            const page = await work(...args);
            return {
                ...page,
                nodes: page.nodes.map((n) => (n.id === newer.id ? { ...n, envelopeSuite: 2 } : n)),
            };
        };
        const stopped = await changeKeys(client);
        // Another version of the app opens it: worth trying again, so never said to be beyond it.
        expect(stopped).toBeInstanceOf(Error);
        expect(stopped).not.toBeInstanceOf(RotationUnopenedError);
        expect(tried).not.toContain(newer.id);
    });

    test('says so at once when the item itself doesn’t open', async () => {
        const [planted] = await plant(shared, 1);
        const broken = { id: planted!, workspaceId: owner.workspaceId, parentId: shared.id };
        await plant({ id: planted!, keyEpoch: 1 }, 450);
        const { client, requests } = await browser(await unlocked());
        const stopped = await client
            .rotate({ ...broken, kind: 'folder' })
            .catch((error: unknown) => error);
        expect((stopped as RotationUnopenedError).items).toEqual([
            { id: planted, parentId: shared.id, what: 'key' },
        ]);
        expect(requests.filter(({ what }) => what === 'work')).toHaveLength(1);
    });
});

describe('an item that fails otherwise', () => {
    test('for good is tried a few rounds and no more, and what it holds back is not said to be broken', async () => {
        const plans = await folder(shared, 'Plans');
        const other = await folder(shared, 'Other');
        const { client, worker, tried, requests } = await browser();
        const answer = worker.answer;
        worker.answer = async (operation, input) => {
            const result = (await answer(operation, input)) as { nodes: { id: string }[] };
            if (operation !== 'driveRotateNodes') return result;
            const failed = { id: plans.id, error: 'This item could not be rotated.' };
            return {
                ...result,
                nodes: result.nodes.map((node) => (node.id === plans.id ? failed : node)),
            };
        };
        const stopped = await changeKeys(client);
        expect(stopped).toBeInstanceOf(Error);
        expect(stopped).not.toBeInstanceOf(RotationUnopenedError);
        expect(await rekeyed(other)).toEqual(['Other']);
        // Once with Other, then four rounds in a row in which nothing else moved.
        expect(tried.filter((id) => id === plans.id).length).toBeLessThanOrEqual(5);
        expect(requests.filter(({ what }) => what === 'work').length).toBeLessThanOrEqual(8);
    });

    test('a file stops at the version that doesn’t open, said apart from the one it has now', async () => {
        const report = await folder(shared, 'Report');
        for (const [current, what] of [
            [true, 'version'],
            [false, 'earlier-version'],
        ] as const) {
            const { client, api } = await browser();
            const work = api.rotationWork.bind(api);
            const version = {
                id: crypto.randomUUID(),
                objectId: crypto.randomUUID(),
                contentKeyEnvelope: b64(randomBytes(84)),
                contentSuite: 3,
                plaintextSize: '5',
                signer: null,
                signature: null,
            };
            // Served as a file with one version of noise beside a name that opens.
            api.rotationWork = async (...args) => {
                const page = await work(...args);
                const served = { versions: [version], currentVersion: current ? version : null };
                return {
                    ...page,
                    nodes: page.nodes.map((n) =>
                        n.id === report.id ? ({ ...n, ...served } as typeof n) : n,
                    ),
                };
            };
            expect((await changeKeys(client)) as RotationUnopenedError).toMatchObject({
                items: [{ id: report.id, parentId: shared.id, what }],
            });
        }
    });
});

describe('the way out of an item that doesn’t open', () => {
    const resumed = async () => {
        const { client } = await browser(await unlocked());
        return client.resumeRotation().catch((error: unknown) => error);
    };
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;

    test('a new name for one whose name is noise: the change finishes, with everything in it', async () => {
        const named = await folder(shared, 'Named');
        const inside = await folder(named, 'Inside');
        const garbled = await server.renameNode(editor.userId, owner.workspaceId, named.id, {
            metadataVersion: 1,
            keyEpoch: 1,
            ...garbageName(named.id, 2),
        });
        expect(garbled.node.metadataVersion).toBe(2);
        const { client } = await browser();
        expect(whatDoesNotOpen(await changeKeys(client))).toEqual({ name: 1 });
        const target = (await running())!.targetEpoch;

        // Given its name back from the folder it is listed in, as the Rename dialog does.
        const row = (await client.listFolder(shared.id)).children.find((n) => n.id === named.id)!;
        expect(row.openError).not.toBeNull();
        await client.rename(row, 'Named again');
        expect(await resumed()).toMatchObject({ rotated: 2 });
        expect(await running()).toBeNull();
        const { client: later } = await browser(await unlocked());
        const { folder: again, children } = await later.listFolder(named.id);
        expect([again.name, again.keyEpoch]).toEqual(['Named again', target]);
        expect(children.map((n) => [n.id, n.name, n.keyEpoch])).toEqual([
            [inside.id, 'Inside', target],
        ]);
    });

    test('deleted forever, not only moved to the Trash, for one whose key is noise', async () => {
        const [broken] = await plant(shared, 1);
        await plant({ id: broken!, keyEpoch: 1 }, 3);
        const { client } = await browser();
        expect(whatDoesNotOpen(await changeKeys(client))).toEqual({ key: 1 });
        await server.trashNode(owner.userId, owner.workspaceId, broken!);
        expect(whatDoesNotOpen(await resumed())).toEqual({ key: 1 });
        await server.purgeNode(owner.userId, owner.workspaceId, broken!);
        expect(await resumed()).toMatchObject({ rotated: 0 });
        expect(await running()).toBeNull();
    });

    test('an item put right while the walk runs gets its new keys from the same walk', async () => {
        const named = await folder(shared, 'Named');
        await server.renameNode(editor.userId, owner.workspaceId, named.id, {
            metadataVersion: 1,
            keyEpoch: 1,
            ...garbageName(named.id, 2),
        });
        const deep = await folder(await folder(shared, 'Plans'), 'Drafts');
        const { client, hooks } = await browser();
        const { client: elsewhere } = await browser(await unlocked());
        hooks.beforeBatch = async (ids) => {
            // Passed over with Plans, in the batch before this one.
            if (!ids.includes(deep.id)) return;
            const { children } = await elsewhere.listFolder(shared.id);
            await elsewhere.rename(
                children.find((n) => n.id === named.id)!,
                'Named again',
            );
        };
        expect(await changeKeys(client)).toMatchObject({ rotated: 4 });
        expect(await running()).toBeNull();
    });
});

describe('a key change resumed among items that don’t open', () => {
    /* Broken off once `until` has its new keys: the next batch is lost on its way. */
    async function brokenOffAfter(until: NodeView) {
        const { client, hooks } = await browser();
        let reached = false;
        hooks.beforeBatch = async (ids) => {
            if (reached) throw new TypeError('Failed to fetch');
            reached = ids.includes(until.id);
        };
        // Out of reach: not a word on what opens.
        expect(await changeKeys(client)).toMatchObject({ message: 'Failed to fetch' });
    }

    test('by another device ends as the first would have, and is still there to resume', async () => {
        await plant(shared, 250);
        const plans = await folder(shared, 'Plans');
        const drafts = await folder(plans, 'Drafts');
        await brokenOffAfter(plans);
        expect(await rekeyed(drafts)).toEqual([]);

        const { client } = await browser(await unlocked());
        expect(client.pendingRotation()).toMatchObject({ nodeId: shared.id });
        const stopped = await client.resumeRotation().catch((error: unknown) => error);
        expect(whatDoesNotOpen(stopped)).toEqual({ key: 250 });
        expect(await rekeyed(plans, drafts)).toEqual(['Plans', 'Drafts']);
        expect(client.pendingRotation()).toMatchObject({ nodeId: shared.id });
        // Nothing left to do: once through the work, and no more.
        const { client: later, requests } = await browser(await unlocked());
        await expect(later.resumeRotation()).rejects.toBeInstanceOf(RotationUnopenedError);
        expect(requests.filter(({ what }) => what === 'work')).toHaveLength(2);
    });

    /* Neither folder is work itself, so only its own row says what became of it. */
    test.each([
        [
            'made since that doesn’t open',
            { name: 'RotationUnopenedError', items: [{ what: 'key' }] },
        ],
        ['in the Trash', { name: 'Error' }],
    ])('goes past what is in a folder %s, and re-keys the rest', async (what, stops) => {
        const ws = owner.workspaceId;
        const plans = await folder(shared, 'Plans');
        const inPlans = await folder(plans, 'In Plans');
        const other = await folder(shared, 'Other');
        const deep = await folder(await folder(other, 'In Other'), 'Deep');
        await brokenOffAfter(plans);
        if (what === 'in the Trash') await server.trashNode(owner.userId, ws, plans.id);
        else {
            // Made under a folder the change has reached, at an epoch past its target, and an old item moved in.
            const { children } = await server.listChildren(owner.userId, ws, shared.id);
            const parentKeyEpoch = children.find((node) => node.id === other.id)!.keyEpoch;
            const { id, seed } = minted('node', ws);
            const made = {
                ...(await seal(id, 'Noise', { id: other.id, keyEpoch: 1 })),
                idSeed: seed,
            };
            const keyEpoch = parentKeyEpoch + 1;
            const noise = { keyEpoch, parentKeyEpoch, keyEnvelope: b64(randomBytes(72)) };
            await server.createFolders(owner.userId, ws, [
                { ...made, ...noise, parentId: other.id },
            ]);
            await server.moveNode(owner.userId, ws, inPlans.id, {
                parentId: id,
                parentKeyEpoch: keyEpoch,
                keyEnvelope: b64(randomBytes(72)),
            });
        }

        const { client, tried } = await browser(await unlocked());
        expect(await client.resumeRotation().catch((error: unknown) => error)).toMatchObject(stops);
        expect(await rekeyed(deep)).toEqual(['Deep']);
        if (what !== 'in the Trash') expect(tried).not.toContain(inPlans.id);
    });
});

describe('a key change by the owner’s device, which looks at what fails', () => {
    const looking = () => browser(mine, { look: true });
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;
    const frozenIn = async (folderId: string) =>
        (await server.listChildren(owner.userId, owner.workspaceId, folderId)).children
            .filter((node) => node.frozen)
            .map(({ id }) => id);

    test('freezes 250 planted items, re-keys everything else, and finishes', async () => {
        const planted = await plant(shared, 250);
        const plans = await folder(shared, 'Plans');
        const drafts = await folder(plans, 'Drafts');
        const { client, requests } = await looking();
        expect(await changeKeys(client)).toMatchObject({ rotated: 3 });
        expect(await running()).toBeNull();
        expect(await rekeyed(shared, plans, drafts)).toEqual([]);
        expect((await frozenIn(shared.id)).sort()).toEqual([...planted].sort());
        // A look for each page of them, and one freeze each.
        expect(requests.filter(({ what }) => what === 'look').length).toBeLessThanOrEqual(4);
        // The next change in the drive is free to run, and passes them by.
        const next = await changeKeys((await looking()).client);
        expect(next).toMatchObject({ rotated: 3 });
    });

    test('puts a name back that an editor overwrote with junk, and carries one nothing opens', async () => {
        const junked = await folder(shared, 'Junked');
        const inner = await folder(junked, 'Inner');
        await server.renameNode(editor.userId, owner.workspaceId, junked.id, {
            metadataVersion: 1,
            keyEpoch: 1,
            ...garbageName(junked.id, 2),
        });
        // Made by the editor with a key that opens and a name that never did: none is kept to go back.
        const { id: noisy, seed } = minted('node', owner.workspaceId);
        const sealed = await seal(noisy, 'Noisy', shared);
        await server.createFolders(editor.userId, owner.workspaceId, [
            { ...sealed, ...garbageName(noisy, 1), idSeed: seed, parentId: shared.id },
        ]);
        const [planted] = await plant(shared, 1);
        const { client } = await looking();
        expect(await changeKeys(client)).toMatchObject({ rotated: 4 });
        expect(await running()).toBeNull();
        const { client: later } = await browser(await unlocked());
        const { folder: back, children } = await later.listFolder(junked.id);
        expect([back.name, back.metadataVersion]).toEqual(['Junked', 3]);
        expect(children.map((n) => n.name)).toEqual(['Inner']);
        expect(inner.id).toBe(children[0]!.id);
        expect(await frozenIn(shared.id)).toEqual([planted]);
        const { children: top } = await later.listFolder(shared.id);
        const carried = top.find((node) => node.id === noisy)!;
        expect([carried.metadataUnopened, carried.openError !== null]).toEqual([true, true]);
    });

    test('resumed under a folder re-keyed and then put in the Trash, it finishes', async () => {
        const plans = await folder(shared, 'Plans');
        const inPlans = await folder(plans, 'In Plans');
        const { client, hooks } = await looking();
        let reached = false;
        hooks.beforeBatch = async (ids) => {
            if (reached) throw new TypeError('Failed to fetch');
            reached = ids.includes(plans.id);
        };
        expect(await changeKeys(client)).toMatchObject({ message: 'Failed to fetch' });
        await server.trashNode(owner.userId, owner.workspaceId, plans.id);
        const { client: resumed } = await browser(await unlocked(), { look: true });
        expect(await resumed.resumeRotation()).toMatchObject({ rotated: 1 });
        expect(await running()).toBeNull();
        expect(await rekeyed(inPlans)).toEqual([]);
    });

    test('a walk that can’t look ends as before, and the owner’s next one finishes it', async () => {
        await plant(shared, 3);
        const { client } = await browser();
        expect(whatDoesNotOpen(await changeKeys(client))).toEqual({ key: 3 });
        const { client: owners } = await browser(await unlocked(), { look: true });
        expect(await owners.resumeRotation()).toMatchObject({ rotated: 0 });
        expect(await running()).toBeNull();
    });
});
