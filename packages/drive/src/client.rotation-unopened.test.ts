import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import {
    createIdentity,
    openIdentityEncryptionKey,
    openIdentityKemKey,
} from '@hushos/crypto/identity';
import { openShareKey } from '@hushos/crypto/shares';
import { generateKey, openNodeKey, wrapNodeKey } from '../../crypto/src/drive/drive';
import { createWorkspaceGrant, openWorkspaceKey } from '../../crypto/src/drive/workspace';
import { db } from '../../db/src/client';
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
import {
    createDriveClient,
    restBetweenLooks,
    RotationOutdatedError,
    RotationUnopenedError,
    type DriveClientOptions,
    type Rpc,
    type SharingLedger,
} from './client';
import { createMemoryMirror } from './mirror';
import { MAX_FOLDER_BATCH } from './protocol';
import * as server from './server';
import { WriteRefused } from './write-gate';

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
async function browser(
    call: Call = mine,
    {
        look = false,
        client: more = {},
    }: { look?: boolean; client?: Partial<DriveClientOptions> } = {},
) {
    const ws = owner.workspaceId;
    const requests: { what: string; of: string }[] = [];
    const tried: string[] = [];
    /* Run as each batch or delete goes out, before the server takes it. */
    const hooks = {
        beforeBatch: async (_ids: string[]): Promise<void> => {},
        beforePurge: async (_id: string): Promise<void> => {},
    };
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
        startRotation: (_ws: string, id: string, options?: { frozen?: boolean }) =>
            asked('start', id, server.startRotation(owner.userId, ws, id, options)),
        rotationWork: (_ws: string, id: string, after?: string | null) =>
            asked('work', after ?? 'top', server.rotationWork(owner.userId, ws, id, after)),
        kept: (_ws: string, ask: { after?: string; item?: string }) =>
            asked('kept', ws, server.kept(owner.userId, ws, ask)),
        rename: (_ws: string, id: string, input: Parameters<typeof server.renameNode>[3]) =>
            asked('rename', id, server.renameNode(owner.userId, ws, id, input)),
        move: (_ws: string, id: string, input: Parameters<typeof server.moveNode>[3]) =>
            asked('move', id, server.moveNode(owner.userId, ws, id, input)),
        lookAt: (_ws: string, ask: { items: string[]; had: server.HadPathWire[] }) =>
            look
                ? asked('look', ws, server.lookAt(owner.userId, ws, ask))
                : Promise.reject(new DriveApiError('Not found.', 'not-found', 404)),
        freezeNodes: (_ws: string, id: string, nodes: { id: string; changeSeq: number }[]) =>
            asked('freeze', id, server.freezeNodes(owner.userId, ws, id, nodes)),
        rotationItems: (_ws: string, id: string, items: string[]) =>
            asked('items', id, server.rotationItems(owner.userId, ws, id, items)),
        trash: (_ws: string, id: string) =>
            asked('trash', id, server.trashNode(owner.userId, ws, id)),
        restore: (_ws: string, id: string) =>
            asked('restore', id, server.restoreNode(owner.userId, ws, id)),
        trashListing: (_ws: string, after?: string) =>
            asked('trash listing', ws, server.listTrash(owner.userId, ws, after)),
        purgeFrozen: async (_ws: string, { id, changeSeq }: { id: string; changeSeq: number }) => {
            await hooks.beforePurge(id);
            const purge = server.purgeNodes(owner.userId, ws, [id], { frozen: changeSeq });
            return asked('purge', id, purge);
        },
        allocateEpochs: (_ws: string, count: number) =>
            asked('epochs', ws, server.allocateEpochs(owner.userId, ws, count)),
        createLink: (_ws: string, id: string, input: Parameters<typeof server.createLink>[3]) =>
            asked('link', id, server.createLink(owner.userId, ws, id, input)),
        nodeLinks: (_ws: string, id: string) =>
            asked('links', id, server.listNodeLinks(owner.userId, ws, id)),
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
    const client = createDriveClient(rpc, api, { signers: async () => ({}), ...more });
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
/* The target of the drive's latest key change, finished or not. */
async function lastTarget() {
    const found = await db.$client.query<{ target_epoch: number }>(
        'select target_epoch from drive_rotations where workspace_id = $1 order by started_at desc limit 1',
        [owner.workspaceId],
    );
    return found.rows[0]!.target_epoch;
}
/* Which of `nodes` have the latest change's keys, and open with them on a device that never saw any of it. */
async function rekeyed(...nodes: NodeView[]) {
    const target = await lastTarget();
    const fresh = createDriveClient((await unlocked()) as Rpc, (await browser()).api, {
        signers: async () => ({}),
    });
    await fresh.open(owner.userId);
    const names: string[] = [];
    for (const node of nodes) {
        const { folder: row } = await fresh.listFolder(node.id);
        if (row.keyEpoch === target && !row.openError) names.push(row.name);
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

describe('an item the server doesn’t take from this version of the app', () => {
    /* `ids` go out in a form the server takes in no drive of one's own, the first `times` times. */
    function outdated(
        { api, hooks }: Awaited<ReturnType<typeof browser>>,
        ids: string[],
        times = Infinity,
    ) {
        const sent: string[] = [];
        const batches: string[][] = [];
        hooks.beforeBatch = async (batch) => void batches.push(batch);
        const rotate = api.rotateNodes.bind(api);
        api.rotateNodes = (ws, id, nodes) =>
            rotate(
                ws,
                id,
                nodes.map((node) => {
                    if (!ids.includes(node.id) || !node.rotated) return node;
                    sent.push(node.id);
                    if (sent.filter((each) => each === node.id).length > times) return node;
                    const { metadataSignature: signature, ...rotated } = node.rotated;
                    const metadataRekey = {
                        originKeyEnvelope: node.keyEnvelope,
                        signature: signature!,
                    };
                    return { ...node, rotated: { ...rotated, metadataRekey } } as typeof node;
                }),
            );
        return { batches };
    }

    test('is said to wait for an update, not to be shut, and holds up nothing beside it', async () => {
        const refused = await folder(shared, 'Refused');
        const inside = await folder(refused, 'Inside');
        const deep = await folder(inside, 'Deep');
        const others = await Promise.all(['A', 'B', 'C'].map((name) => folder(shared, name)));
        const here = await browser(await unlocked(), { look: true });
        const { batches } = outdated(here, [refused.id]);

        const stopped = await changeKeys(here.client);

        expect(stopped).toBeInstanceOf(RotationOutdatedError);
        // By what a page tells it again as Drive opens (apps/web lib/drive/rotation.ts).
        const { nodeId, targetEpoch } = (await server.getWorkspace(owner.userId)).rotation!;
        expect(stopped).toMatchObject({ nodeId, targetEpoch });
        expect(await rekeyed(shared, ...others)).toEqual(['Project', 'A', 'B', 'C']);
        // Nothing in it goes out before it does.
        expect(batches.flat()).not.toContain(inside.id);
        // Set aside by nobody: it opens.
        expect(here.requests.map(({ what }) => what)).not.toContain('freeze');
        // It is all still there to be opened, on a device that saw nothing of this.
        const fresh = await browser(await unlocked());
        for (const [at, child] of [
            [shared, refused],
            [refused, inside],
            [inside, deep],
        ] as const) {
            const { children } = await fresh.client.listFolder(at.id);
            const row = children.find(({ id }) => id === child.id);
            expect(row?.openError).toBeFalsy();
        }
    });

    test('taken at a later try, the change finishes with everything in it', async () => {
        const refused = await folder(shared, 'Refused');
        const inside = await folder(refused, 'Inside');
        const here = await browser(await unlocked(), { look: true });
        outdated(here, [refused.id], 1);
        expect(await changeKeys(here.client)).toMatchObject({ rotated: 3 });
        expect(await rekeyed(shared, refused, inside)).toEqual(['Project', 'Refused', 'Inside']);
    });

    test('changed after its last answer, it isn’t said to wait for an update', async () => {
        const refused = await folder(shared, 'Refused');
        const here = await browser(await unlocked(), { look: true });
        outdated(here, [refused.id]);
        const send = here.api.rotateNodes.bind(here.api);
        // It changes as each of its answers is on the way.
        here.api.rotateNodes = async (...args) => {
            const answer = await send(...args);
            await db.$client.query(
                `with next as (
                     update workspaces set change_seq = change_seq + 1
                     where id = (select workspace_id from drive_nodes where id = $1)
                     returning change_seq
                 )
                 update drive_nodes set change_seq = next.change_seq from next where id = $1`,
                [refused.id],
            );
            return answer;
        };
        const stopped = await changeKeys(here.client);
        expect(stopped).toBeInstanceOf(Error);
        expect(stopped).not.toBeInstanceOf(RotationOutdatedError);
    });

    test('beside one that doesn’t open, an update alone isn’t said to finish it', async () => {
        await plant(shared, 1);
        const refused = await folder(shared, 'Refused');
        const here = await browser();
        outdated(here, [refused.id]);
        const stopped = await changeKeys(here.client);
        expect(stopped).toBeInstanceOf(Error);
        expect(stopped).not.toBeInstanceOf(RotationOutdatedError);
    });

    test('beside one that nothing here can seal, the walk isn’t said to wait for an update', async () => {
        const refused = await folder(shared, 'Refused');
        const other = await folder(shared, 'Other');
        const here = await browser(await unlocked(), { look: true });
        outdated(here, [refused.id]);
        const { answer } = here.worker;
        here.worker.answer = async (operation, input) => {
            const result = (await answer(operation, input)) as { nodes: { id: string }[] };
            if (operation !== 'driveRotateNodes') return result;
            const failed = { id: other.id, error: 'This item could not be rotated.' };
            return {
                ...result,
                nodes: result.nodes.map((node) => (node.id === other.id ? failed : node)),
            };
        };
        const stopped = await changeKeys(here.client);
        expect(stopped).toBeInstanceOf(Error);
        expect(stopped).not.toBeInstanceOf(RotationOutdatedError);
        expect(stopped).not.toBeInstanceOf(RotationUnopenedError);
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
            // Made under a folder the change has reached, at the highest epoch a client may name (now
            // below every target), and an old item moved in, once the walk had stopped long enough
            // that writes beside it are let through.
            await db.$client.query(
                `update drive_rotations set walked_at = now() - interval '1 hour' where workspace_id = $1`,
                [ws],
            );
            const { children } = await server.listChildren(owner.userId, ws, shared.id);
            const parentKeyEpoch = children.find((node) => node.id === other.id)!.keyEpoch;
            const { id, seed } = minted('node', ws);
            const made = {
                ...(await seal(id, 'Noise', { id: other.id, keyEpoch: 1 })),
                idSeed: seed,
            };
            const keyEpoch = 10_000;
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
    const looking = (call = mine) => browser(call, { look: true });
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;
    const frozenIn = async (folderId: string) =>
        (await server.listChildren(owner.userId, owner.workspaceId, folderId)).children
            .filter((node) => node.frozen)
            .map(({ id }) => id);

    test('says one doesn’t open only of it as it was when this device looked', async () => {
        const [planted] = await plant(shared, 1);
        const { client } = await looking();
        expect(await changeKeys(client)).toMatchObject({ rotated: 1 });
        const row = async () =>
            (await client.listFolder(shared.id)).children.find((node) => node.id === planted)!;
        expect(client.opensNowhere(await row())).toBe(true);
        // Its envelope is as it was, but it has been moved about since: another look first.
        await server.trashNode(owner.userId, owner.workspaceId, planted!);
        await server.restoreNodes(owner.userId, owner.workspaceId, [planted!]);
        const back = await row();
        expect([back.frozen, client.opensNowhere(back)]).toEqual([true, false]);
        await expect(client.deleteShut(back)).rejects.toMatchObject({ code: 'stale' });
        expect((await row()).trashedAt).toBeNull();
    });

    test('more sent to one through links than was told: it is where it was, and can be answered', async () => {
        const [planted] = await plant(shared, 1);
        const { client, hooks } = await looking();
        expect(await changeKeys(client)).toMatchObject({ rotated: 1 });
        const row = async () =>
            (await client.listFolder(shared.id)).children.find((node) => node.id === planted)!;
        const waiting = [{ linkId: 'link', files: 1, until: '2026-12-30T09:00:00.000001Z' }];
        hooks.beforePurge = async () => {
            throw new DriveApiError('More files came in.', 'files-waiting', 409, { waiting });
        };
        let back: Parameters<typeof client.deleteShut>[0] | undefined;
        await expect(
            client.deleteShut(await row(), [], (node) => (back = node)),
        ).rejects.toMatchObject({
            code: 'files-waiting',
            data: { waiting },
        });
        expect((await row()).trashedAt).toBeNull();
        expect(client.opensNowhere(back!)).toBe(true);
        hooks.beforePurge = async () => {};
        expect(await client.deleteShut(back!, waiting)).toBe('deleted');
    });

    test('deletes one forever only as a look in the trash finds it', async () => {
        const planted = await plant(shared, 8);
        const [gone, moved, late, theirs, touched, unread, left, back] = planted as [
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            string,
        ];
        const { client, hooks } = await looking();
        expect(await changeKeys(client)).toMatchObject({ rotated: 1 });
        const listed = async () => (await client.listFolder(shared.id)).children;
        const rows = new Map((await listed()).map((node) => [node.id, node]));
        const inTrash = async () => (await client.listTrash()).map(({ node }) => node);
        const { workspaceId } = owner;
        const again = async (id: string) => {
            await server.restoreNodes(owner.userId, workspaceId, [id]);
            await server.trashNode(owner.userId, workspaceId, id);
        };
        /* Its key wrapped so that it opens, as whoever made it can. */
        const opening = async (id: string) => {
            const { key_epoch: keyEpoch } = await rowNow(id);
            const { key_epoch: parentKeyEpoch } = await rowNow(shared.id);
            const at = { parentId: shared.id, parentKeyEpoch, keyEpoch };
            const place = { workspaceId, nodeId: id, ...at };
            const parent = await keyNow(shared.id);
            return { ...at, keyEnvelope: b64(await wrapNodeKey(generateKey(), parent, place)) };
        };
        const set = (id: string, envelope: Buffer, parentKeyEpoch: number) =>
            db.$client.query(
                'update drive_nodes set key_envelope = $2, parent_key_epoch = $3 where id = $1',
                [id, envelope, parentKeyEpoch],
            );
        const opens = async (id: string) => {
            const { keyEnvelope, parentKeyEpoch } = await opening(id);
            await set(id, bytes(keyEnvelope), parentKeyEpoch);
        };
        const deleting = (id: string) => client.deleteShut(rows.get(id)!);

        expect(await deleting(gone)).toBe('deleted');
        // Moved by another device since it was listed: it opens, though the server has it frozen still.
        await server.moveNode(owner.userId, workspaceId, moved, await opening(moved));
        expect((await rowNow(moved)).key_epoch).toBe(1);
        expect(await deleting(moved)).toBe('opens');
        expect(await frozenIn(shared.id)).toContain(moved);
        // As late as between that look and the delete, and put back by someone else with it.
        hooks.beforePurge = async (id) => {
            await opens(id);
            await server.restoreNodes(owner.userId, workspaceId, [id]);
        };
        expect(await deleting(late)).toBe('opens');
        // And put in the trash by someone else by then, who meant it to be there.
        hooks.beforePurge = async (id) => {
            await opens(id);
            await again(id);
        };
        expect(await deleting(theirs)).toBe('in-trash');
        // Changed each time, and opening for nobody: neither deleted nor said to open.
        hooks.beforePurge = again;
        await expect(deleting(touched)).rejects.toMatchObject({ message: 'It’s in the Trash.' });
        hooks.beforePurge = async () => {};
        // Not this app's to read: no look says that nothing opens it.
        await db.$client.query('update drive_nodes set envelope_suite = 9 where id = $1', [unread]);
        await expect(deleting(unread)).rejects.toMatchObject({ message: 'It’s in the Trash.' });
        const stay = async () => new Set((await inTrash()).map(({ id }) => id));
        expect(await stay()).toEqual(new Set([theirs, touched, unread]));
        expect((await listed()).map(({ id }) => id).sort()).toEqual(
            [moved, late, left, back].sort(),
        );

        // Listed in the trash: put back by someone since, or opening there, and then opening no more.
        for (const id of [left, back]) await server.trashNode(owner.userId, workspaceId, id);
        const there = new Map((await inTrash()).map((node) => [node.id, node]));
        for (const id of [left, back]) expect(await client.tryAgain(there.get(id)!)).toBe('shut');
        await opens(back);
        await server.restoreNodes(owner.userId, workspaceId, [back]);
        expect(await client.deleteShut(there.get(back)!)).toBe('opens');
        await opens(left);
        expect(await client.deleteShut(there.get(left)!)).toBe('in-trash');
        await set(left, randomBytes(72), (await rowNow(left)).parent_key_epoch);
        expect(await client.deleteShut(there.get(left)!)).toBe('deleted');
        expect(await stay()).toEqual(new Set([theirs, touched, unread]));
    });

    test('freezes 250 planted items, re-keys everything else, and finishes', async () => {
        const planted = await plant(shared, 250);
        const plans = await folder(shared, 'Plans');
        const drafts = await folder(plans, 'Drafts');
        const { client, requests } = await looking();
        expect(await changeKeys(client)).toMatchObject({ rotated: 3 });
        expect(await running()).toBeNull();
        expect(await rekeyed(shared, plans, drafts)).toEqual(['Project', 'Plans', 'Drafts']);
        expect((await frozenIn(shared.id)).sort()).toEqual([...planted].sort());
        // A look for each page of them, and one freeze each.
        expect(requests.filter(({ what }) => what === 'look').length).toBeLessThanOrEqual(4);
        // The next change in the drive is free to run, and passes them by.
        const next = await changeKeys((await looking()).client);
        expect(next).toMatchObject({ rotated: 3 });
    });

    test('and as many in a folder inside it, more than one look takes', async () => {
        const plans = await folder(shared, 'Plans');
        const drafts = await folder(plans, 'Drafts');
        const planted = await plant(plans, 250);
        // The editor moved the folder where it was, so something is kept for it.
        await server.moveNode(editor.userId, owner.workspaceId, plans.id, {
            parentId: shared.id,
            parentKeyEpoch: shared.keyEpoch,
            keyEnvelope: b64(
                await wrapNodeKey(await keyNow(plans.id), await keyNow(shared.id), {
                    workspaceId: owner.workspaceId,
                    nodeId: plans.id,
                    parentId: shared.id,
                    parentKeyEpoch: shared.keyEpoch,
                    keyEpoch: plans.keyEpoch,
                }),
            ),
        });
        const { client, requests, api } = await looking();
        const lookAt = api.lookAt.bind(api);
        const kept: number[] = [];
        api.lookAt = async (...args) => {
            const page = await lookAt(...args);
            kept.push(page.above.flatMap(({ keys }) => keys).length);
            return page;
        };
        expect(await changeKeys(client)).toMatchObject({ rotated: 3 });
        expect(await running()).toBeNull();
        expect(await rekeyed(shared, plans, drafts)).toEqual(['Project', 'Plans', 'Drafts']);
        expect((await frozenIn(plans.id)).sort()).toEqual([...planted].sort());
        expect(requests.filter(({ what }) => what === 'look').length).toBeLessThanOrEqual(4);
        // Sent once: however many looks it takes, what is kept above them is asked for one time.
        expect(kept.map((rows) => rows > 0)).toEqual([true, ...kept.slice(1).map(() => false)]);
        expect(kept.length).toBeGreaterThan(1);
    });

    test('carries more names in a folder inside it than one look takes', async () => {
        const plans = await folder(shared, 'Plans');
        const ids: string[] = [];
        while (ids.length < 250) {
            const batch = Array.from({ length: Math.min(MAX_FOLDER_BATCH, 250 - ids.length) }, () =>
                minted('node', owner.workspaceId),
            );
            ids.push(...batch.map(({ id }) => id));
            await server.createFolders(
                editor.userId,
                owner.workspaceId,
                await Promise.all(
                    batch.map(async ({ id, seed }) => ({
                        ...(await seal(id, 'Noisy', plans)),
                        ...garbageName(id, 1),
                        idSeed: seed,
                        parentId: plans.id,
                    })),
                ),
            );
        }
        const { client } = await looking();
        expect(await changeKeys(client)).toMatchObject({ rotated: 252 });
        expect(await running()).toBeNull();
        const { rows } = await db.$client.query<{ unopened: boolean; key_epoch: number }>(
            'select distinct metadata_unopened as unopened, key_epoch from drive_nodes where id = any($1)',
            [ids],
        );
        expect(rows).toEqual([{ unopened: true, key_epoch: await lastTarget() }]);
        expect(await frozenIn(plans.id)).toEqual([]);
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

    test('waits with a name to put back while who wrote it can’t be checked, and signs it by that once it can', async () => {
        const junked = await folder(shared, 'Junked');
        await server.renameNode(editor.userId, owner.workspaceId, junked.id, {
            metadataVersion: 1,
            keyEpoch: 1,
            ...garbageName(junked.id, 2),
        });
        let loaded = false;
        const { client } = await browser(mine, {
            look: true,
            client: {
                // As a family folder's: without the members' keys it answers, but nothing is signed by it.
                verify: async (_ws, nodes, sure) => {
                    if (sure && !loaded) throw new Error('No member list.');
                    return nodes.map((node) => ({
                        id: node.id,
                        metadata: 'verified',
                        via: null,
                        versions: [],
                    }));
                },
            },
        });
        expect(await changeKeys(client)).toMatchObject({
            message: expect.stringContaining('couldn’t check who wrote'),
        });
        expect(await running()).not.toBeNull();
        loaded = true;
        await changeKeys(client);
        expect(await running()).toBeNull();
        const { client: later } = await browser(await unlocked());
        const { folder: back } = await later.listFolder(junked.id);
        expect([back.name, back.integrity]).toMatchObject(['Junked', { metadata: 'verified' }]);
    });

    test('one whose name is never said how to sign is looked at once, and the rest gets its keys', async () => {
        const junked = await folder(shared, 'Junked');
        await server.renameNode(editor.userId, owner.workspaceId, junked.id, {
            metadataVersion: 1,
            keyEpoch: 1,
            ...garbageName(junked.id, 2),
        });
        const plans = await folder(shared, 'Plans');
        const { client, requests, worker } = await looking();
        const answer = worker.answer;
        worker.answer = (operation, input) => {
            if (operation !== 'driveRotateNodes') return answer(operation, input);
            const { nodes, ...rest } = input as { nodes: { putBackAs?: unknown }[] };
            const unsaid = nodes.map(({ putBackAs: _never, ...node }) => node);
            return answer(operation, { ...rest, nodes: unsaid });
        };
        expect(whatDoesNotOpen(await changeKeys(client))).toEqual({ name: 1 });
        expect(requests.filter(({ what }) => what === 'look')).toHaveLength(1);
        expect(await rekeyed(plans)).toEqual(['Plans']);
        // Nothing was signed for it, and an app that says so finishes the change.
        worker.answer = answer;
        await changeKeys(client);
        expect(await running()).toBeNull();
        const { client: later } = await browser(await unlocked());
        expect((await later.listFolder(junked.id)).folder.name).toBe('Junked');
    });

    test('sets aside an item an editor put in a folder of noise: it finishes, and the item comes out with new keys', async () => {
        const plans = await folder(shared, 'Plans');
        const inPlans = await folder(plans, 'In Plans');
        const [noise] = await plant(shared, 1);
        await server.moveNode(editor.userId, owner.workspaceId, plans.id, {
            parentId: noise!,
            parentKeyEpoch: 1,
            keyEpoch: 1,
            keyEnvelope: b64(randomBytes(72)),
        });
        // The owner stops a share of its own that it had, before their device put it right.
        const { client } = await looking();
        await client.rotate(plans);
        expect(await running()).toBeNull();
        expect(await frozenIn(noise!)).toEqual([plans.id]);

        const { client: next } = await looking(await unlocked());
        await next.settleKept(owner.workspaceId, { changeKeys: next.changeKeptKeys });
        expect(await running()).toBeNull();
        expect(await rekeyed(plans, inPlans)).toEqual(['Plans', 'In Plans']);
        const { children } = await server.listChildren(owner.userId, owner.workspaceId, top.id);
        expect(children.map(({ id }) => id)).toContain(plans.id);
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
        // In the Trash, nothing lists it: its key, opened from the top, is the change's.
        expect((await rowNow(inPlans.id)).key_epoch).toBe(await lastTarget());
        expect((await keyNow(inPlans.id)).length).toBe(32);
    });

    /* The owner's client whose walk of `shared` broke off, half of it re-keyed. */
    async function brokenOff(options: Partial<DriveClientOptions> = {}) {
        const plans = await folder(shared, 'Plans');
        const at = await browser(mine, { client: options });
        let reached = false;
        at.hooks.beforeBatch = async () => {
            if (reached) throw new TypeError('Failed to fetch');
            reached = true;
        };
        expect(await changeKeys(at.client)).toMatchObject({ message: 'Failed to fetch' });
        at.hooks.beforeBatch = async () => {};
        return { ...at, plans };
    }

    /*
     * Else a page left open re-keys the whole folder once more, after each change another tab ended,
     * or walks the one that tab has begun since of something else.
     */
    test('taken up again once another tab has finished it, nothing is started over', async () => {
        const { client, requests, plans } = await brokenOff();
        await (await browser(await unlocked())).client.resumeRotation();
        await server.startRotation(owner.userId, owner.workspaceId, plans.id);
        const target = await lastTarget();
        requests.length = 0;
        // An item of another drive isn't called finished on the word of this one.
        await expect(client.resumeRotationOf(editor.workspaceId, shared.id)).rejects.toThrow();
        expect(await client.resumeRotationOf(owner.workspaceId, shared.id)).toBeNull();
        expect(requests).toEqual([]);
        expect(await lastTarget()).toBe(target);
    });

    /* The drive was opened before the change began: gone by that answer, it would pass for finished. */
    test('taken up again on the page that began it, it finishes', async () => {
        const { client, plans } = await brokenOff();
        await client.resumeRotationOf(owner.workspaceId, shared.id);
        expect(await running()).toBeNull();
        expect(await rekeyed(shared, plans)).toEqual(['Project', 'Plans']);
    });

    /* Else the page takes a drive refused for a while for one with nothing left to do. */
    test('taken up again after the drive was refused and served, it finishes', async () => {
        const { client, api, plans } = await brokenOff({ mirror: createMemoryMirror() });
        let served = false;
        const ask = api.workspace.bind(api);
        const refuse = async () => {
            throw new DriveApiError('Not found.', 'not-found', 404);
        };
        api.workspace = async () => (served ? ask() : refuse());
        api.changes = refuse;
        await client.buildCatalogue(owner.workspaceId);
        // What it held of the drive is withdrawn with the refusal.
        expect(client.workspace).toBeFalsy();
        await expect(client.resumeRotationOf(owner.workspaceId, shared.id)).rejects.toThrow(
            'Not found.',
        );
        expect(await running()).not.toBeNull();
        served = true;
        await client.resumeRotationOf(owner.workspaceId, shared.id);
        expect(await running()).toBeNull();
        expect(await rekeyed(shared, plans)).toEqual(['Project', 'Plans']);
    });

    test('a walk that can’t look ends as before, and the owner’s next one finishes it', async () => {
        await plant(shared, 3);
        const { client } = await browser();
        expect(whatDoesNotOpen(await changeKeys(client))).toEqual({ key: 3 });
        // Refused the keys kept for its items too, it ends so only in the server's own words: a page of
        // something in front of it says nothing of them, and what doesn't open may have one there.
        const { client: refused, api } = await browser(await unlocked());
        for (const [code, status] of [
            ['forbidden', 403],
            ['not-found', 404],
            ['unsupported', 501],
        ] as const) {
            for (const said of ['unavailable', code] as const) {
                api.kept = async () => {
                    throw new DriveApiError('Not now.', said, status);
                };
                const stopped = await refused.resumeRotation().catch((error: unknown) => error);
                if (said === code) expect(whatDoesNotOpen(stopped)).toEqual({ key: 3 });
                else expect(stopped).toMatchObject({ code: 'unavailable', status });
            }
        }
        const { client: owners } = await browser(await unlocked(), { look: true });
        expect(await owners.resumeRotation()).toMatchObject({ rotated: 0 });
        expect(await running()).toBeNull();
    });
});

type Row = {
    key_envelope: Buffer;
    parent_id: string | null;
    parent_key_epoch: number;
    key_epoch: number;
    prev_key_epoch: number | null;
    prev_key_envelope: Buffer | null;
    prev_parent_key_epoch: number | null;
};
async function rowNow(id: string) {
    const found = await db.$client.query<Row>(
        'select key_envelope, parent_id, parent_key_epoch, key_epoch, prev_key_epoch, prev_key_envelope, prev_parent_key_epoch from drive_nodes where id = $1',
        [id],
    );
    return found.rows[0]!;
}
/*
 * The key a row of the drive has at `epoch` (its present one by default, or the one before while a key
 * change runs), opened from the workspace's key down, as the server holds it now.
 */
async function keyNow(id: string, epoch?: number): Promise<Uint8Array> {
    const row = await rowNow(id);
    const before = epoch !== undefined && epoch !== row.key_epoch;
    const at = before ? row.prev_parent_key_epoch! : row.parent_key_epoch;
    const parent = row.parent_id
        ? await keyNow(row.parent_id, at)
        : await openWorkspaceKey(root, owner.userId, grant);
    return openNodeKey(before ? row.prev_key_envelope! : row.key_envelope, parent, {
        workspaceId: owner.workspaceId,
        nodeId: id,
        parentId: row.parent_id ?? owner.workspaceId,
        parentKeyEpoch: at,
        keyEpoch: before ? row.prev_key_epoch! : row.key_epoch,
    });
}

describe('what a key change carried, and what it froze, afterwards', () => {
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;

    /* `item`, in `shared`, frozen in a change of it, by a device whose look was cut, say. */
    async function frozenInPassing(item: Placed) {
        // A walk broken off once its folder had new keys.
        const { client: first, hooks } = await browser();
        let reached = false;
        hooks.beforeBatch = async (ids) => {
            if (reached) throw new TypeError('Failed to fetch');
            reached = ids.includes(shared.id);
        };
        expect(await changeKeys(first)).toBeInstanceOf(Error);
        const { children: before } = await server.listChildren(
            owner.userId,
            owner.workspaceId,
            shared.id,
        );
        const changeSeq = before.find((node) => node.id === item.id)!.changeSeq!;
        const [frozen] = (
            await server.freezeNodes(owner.userId, owner.workspaceId, shared.id, [
                { id: item.id, changeSeq },
            ])
        ).results;
        expect(frozen!.status).toBe('ok');
        expect(await (await browser()).client.resumeRotation()).toMatchObject({ rotated: 0 });
        expect(await running()).toBeNull();
    }

    test('a name a change carried is opened by no reader, though its key opens it', async () => {
        const plans = await folder(shared, 'Plans');
        await db.$client.query('update drive_nodes set metadata_unopened = true where id = $1', [
            plans.id,
        ]);
        const { client } = await browser(await unlocked());
        const { children } = await client.listFolder(shared.id);
        const row = children.find((node) => node.id === plans.id)!;
        expect([row.metadataUnopened, row.openError !== null, row.name]).toEqual([
            true,
            true,
            'Unreadable item',
        ]);
    });

    test('Try again gives new keys to one that opens through the keys kept for it, its folder re-keyed since', async () => {
        const item = await folder(shared, 'Item');
        const inner = await folder(item, 'Inner');
        // Carol's garbage over its key: the key it had is kept, with the path above it.
        await server.moveNode(editor.userId, owner.workspaceId, item.id, {
            parentId: shared.id,
            parentKeyEpoch: shared.keyEpoch,
            keyEnvelope: b64(randomBytes(72)),
        });
        await frozenInPassing(item);

        const { client, api } = await browser(await unlocked(), { look: true });
        const { children } = await client.listFolder(shared.id);
        const row = children.find((node) => node.id === item.id)!;
        expect([row.frozen, client.opensNowhere(row)]).toEqual([true, false]);
        // Asked for a rest first, it says what it finds after it.
        restBetweenLooks(5);
        const lookAt = api.lookAt.bind(api);
        api.lookAt = async () => {
            api.lookAt = lookAt;
            throw new DriveApiError('Too many requests.', 'conflict', 429);
        };
        expect(await client.tryAgain(row)).toBe('opened');
        expect(await running()).toBeNull();
        const { client: fresh } = await browser(await unlocked());
        const { folder: now, children: inside } = await fresh.listFolder(item.id);
        expect([now.name, now.frozen, now.openError]).toEqual(['Item', undefined, null]);
        expect(inside.map((node) => [node.name, node.keyEpoch])).toEqual([['Inner', now.keyEpoch]]);
        expect(inner.id).toBe(inside[0]!.id);
    });

    /*
     * Locked while the server is still answering. Fails if a change is started for a session that is
     * over: nobody here walks it, and it holds up every other of the drive.
     */
    test.each([
        ['whether it is still kept', 'kept', false],
        ['what the item looks like now', 'lookAt', false],
        ['to start one', 'startRotation', true],
        ['which other change runs', 'workspace', true],
        ['whether that one did it', 'kept', true],
    ] as const)(
        'sends nothing more once locked while it is asked %s, though unlocked again by then',
        async (_what, asked, behind) => {
            const item = await folder(shared, 'Item');
            await server.moveNode(editor.userId, owner.workspaceId, item.id, {
                parentId: shared.id,
                parentKeyEpoch: shared.keyEpoch,
                keyEnvelope: b64(randomBytes(72)),
            });
            await frozenInPassing(item);
            const { client, api } = await browser(await unlocked(), { look: true });
            const { children } = await client.listFolder(shared.id);
            const row = children.find((node) => node.id === item.id)!;
            if (behind) {
                const other = await folder(top, 'Other');
                await server.startRotation(owner.userId, owner.workspaceId, other.id);
            }
            const before = await lastTarget();
            const sent: string[] = [];
            let locked = false;
            for (const name of [
                'kept',
                'lookAt',
                'workspace',
                'startRotation',
                'rotateNodes',
                'rotationWork',
            ] as const) {
                const call = (api[name] as (...input: never[]) => Promise<unknown>).bind(api);
                Object.assign(api, {
                    [name]: async (...input: never[]) => {
                        if (locked) sent.push(name);
                        try {
                            return await call(...input);
                        } finally {
                            if (name === asked && !locked) {
                                locked = true;
                                client.close();
                                await client.open(owner.userId);
                                sent.length = 0;
                            }
                        }
                    },
                });
            }
            const tried =
                asked === 'lookAt' ? client.tryAgain(row) : client.changeKeptKeys(row, !behind);
            await expect(tried).rejects.toThrow('Unlock your account first.');
            expect(locked).toBe(true);
            expect(sent).toEqual([]);
            expect(await lastTarget()).toBe(before);
        },
    );

    /* Else what another tab has just finished is walked, and everybody's keys below it replaced, once more. */
    test('one given its new keys while this device waited isn’t given them again', async () => {
        const item = await folder(shared, 'Item');
        await server.moveNode(editor.userId, owner.workspaceId, item.id, {
            parentId: shared.id,
            parentKeyEpoch: shared.keyEpoch,
            keyEnvelope: b64(randomBytes(72)),
        });
        await frozenInPassing(item);
        const { client: waiting } = await browser(await unlocked(), { look: true });
        const { children } = await waiting.listFolder(shared.id);
        const row = children.find((node) => node.id === item.id)!;
        // Still to be done: the wait alone doesn't answer for it.
        const { client: first } = await browser(await unlocked(), { look: true });
        const before = await lastTarget();
        expect(await first.changeKeptKeys(row, true)).toBe('rekeyed');
        const given = await lastTarget();
        expect(given).toBeGreaterThan(before);

        expect(await waiting.changeKeptKeys(row, true)).toBe('already');
        expect(await waiting.tryAgain(row)).toBe('opened');
        expect(await lastTarget()).toBe(given);
        expect(await running()).toBeNull();
    });

    test('a frozen item whose key and name are both kept gets both back, with new keys', async () => {
        const item = await folder(shared, 'Item');
        const inner = await folder(item, 'Inner');
        const { workspaceId } = owner;
        await server.renameNode(editor.userId, workspaceId, item.id, {
            metadataVersion: 1,
            keyEpoch: item.keyEpoch,
            ...garbageName(item.id, 2),
        });
        await server.moveNode(editor.userId, workspaceId, item.id, {
            parentId: shared.id,
            parentKeyEpoch: shared.keyEpoch,
            keyEnvelope: b64(randomBytes(72)),
        });
        await frozenInPassing(item);

        const { client } = await browser(await unlocked(), { look: true });
        const told: string[] = [];
        await client.settleKept(workspaceId, {
            changeKeys: client.changeKeptKeys,
            onRestored: ({ id }) => told.push(id),
        });
        expect(await running()).toBeNull();
        const { client: fresh } = await browser(await unlocked());
        const { folder: now, children } = await fresh.listFolder(item.id);
        expect([now.name, now.frozen, now.openError]).toEqual(['Item', undefined, null]);
        expect(children.map(({ id, name }) => [id, name])).toEqual([[inner.id, 'Inner']]);
        expect(told).toEqual([item.id]);
    });

    test('a child an app wrapped under its folder’s new key with the old one’s label gets new keys, not frozen', async () => {
        const child = await folder(shared, 'Child');
        const grand = await folder(child, 'Grand');
        // Wrapped the same way, but its name opens under no key, or is marked as carried before:
        // nothing is carried for such a one.
        const other = await folder(shared, 'Other');
        const marked = await folder(shared, 'Marked');
        const { client, hooks } = await browser(mine, { look: true });
        let reached = false;
        hooks.beforeBatch = async (ids) => {
            if (reached) throw new TypeError('Failed to fetch');
            reached = ids.includes(shared.id);
        };
        expect(await changeKeys(client)).toMatchObject({ message: 'Failed to fetch' });
        // As a released app wrote them: under the folder's new key, with the epoch it had before.
        const sharedRow = await rowNow(shared.id);
        const label = sharedRow.prev_key_epoch!;
        for (const each of [child, other, marked]) {
            const wrapped = await wrapNodeKey(await keyNow(each.id), await keyNow(shared.id), {
                workspaceId: owner.workspaceId,
                nodeId: each.id,
                parentId: shared.id,
                parentKeyEpoch: label,
                keyEpoch: each.keyEpoch,
            });
            await db.$client.query(
                'update drive_nodes set key_envelope = $2, parent_key_epoch = $3 where id = $1',
                [each.id, Buffer.from(wrapped), label],
            );
        }
        await db.$client.query('update drive_nodes set metadata_envelope = $2 where id = $1', [
            other.id,
            randomBytes(24 + 256 + 16),
        ]);
        await db.$client.query('update drive_nodes set metadata_unopened = true where id = $1', [
            marked.id,
        ]);

        const { client: resumed } = await browser(await unlocked(), { look: true });
        expect(await resumed.resumeRotation()).toMatchObject({ rotated: 2 });
        expect(await running()).toBeNull();
        expect(await rekeyed(child, grand)).toEqual(['Child', 'Grand']);
        expect((await rowNow(child.id)).key_epoch).toBe(sharedRow.key_epoch);
        const { children } = await server.listChildren(owner.userId, owner.workspaceId, shared.id);
        expect(
            children
                .filter((node) => node.frozen)
                .map(({ id }) => id)
                .sort(),
        ).toEqual([other.id, marked.id].sort());
    });

    test('one a cut look can say nothing of is named, never set aside; deleted forever, the change ends', async () => {
        const plans = await folder(shared, 'Plans');
        const [waits, fine] = [await folder(plans, 'Waits'), await folder(plans, 'Fine')];
        // Under a key its folder had once, which leads there only through what was left out.
        const parentKeyEpoch = 900;
        const wrapped = await wrapNodeKey(await keyNow(waits.id), randomBytes(32), {
            workspaceId: owner.workspaceId,
            nodeId: waits.id,
            parentId: plans.id,
            parentKeyEpoch,
            keyEpoch: waits.keyEpoch,
        });
        await db.$client.query(
            'update drive_nodes set key_envelope = $2, parent_key_epoch = $3 where id = $1',
            [waits.id, wrapped, parentKeyEpoch],
        );
        const { client, api, requests } = await browser(await unlocked(), { look: true });
        const lookAt = api.lookAt.bind(api);
        api.lookAt = async (...args) => ({ ...(await lookAt(...args)), cut: true });
        const stopped = await client.rotate(shared).catch((error: unknown) => error);
        expect(stopped).toBeInstanceOf(RotationUnopenedError);
        // What the owner, or a family's manager, is told to delete.
        expect((stopped as RotationUnopenedError).items).toEqual([
            { id: waits.id, parentId: plans.id, what: 'key' },
        ]);
        expect(requests.filter(({ what }) => what === 'freeze')).toEqual([]);
        expect((await rowNow(fine.id)).key_epoch).toBe((await rowNow(shared.id)).key_epoch);
        const { children } = await client.listFolder(plans.id);
        const row = children.find(({ id }) => id === waits.id)!;
        expect(row).toMatchObject({ openError: expect.any(String) });
        await server.trashNode(owner.userId, owner.workspaceId, row.id);
        await server.purgeNode(owner.userId, owner.workspaceId, row.id);
        expect(await client.rotate(shared)).toMatchObject({ rotated: 0 });
        expect((await server.getWorkspace(owner.userId)).rotation).toBeNull();
    });

    test('a look the server refuses for a while is asked again, and the change ends', async () => {
        await plant(shared, 2);
        restBetweenLooks(5);
        const { client, api } = await browser(mine, { look: true });
        const lookAt = api.lookAt.bind(api);
        let refused = 0;
        api.lookAt = async (...args) => {
            if (refused++ === 0) throw new DriveApiError('Too many requests.', 'conflict', 429);
            return lookAt(...args);
        };
        expect(await changeKeys(client)).toMatchObject({ rotated: 1 });
        expect(refused).toBeGreaterThan(1);
        expect(await running()).toBeNull();
    });
});

describe('a child wrapped under its folder’s new key with the old one’s label', () => {
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;
    /* As a released app wrote it: under its folder's new key, with the epoch the folder had before. */
    async function wrapAsReleased(item: NodeView, parent: NodeView) {
        const label = (await rowNow(parent.id)).prev_key_epoch!;
        const wrapped = await wrapNodeKey(await keyNow(item.id), await keyNow(parent.id), {
            workspaceId: owner.workspaceId,
            nodeId: item.id,
            parentId: parent.id,
            parentKeyEpoch: label,
            keyEpoch: item.keyEpoch,
        });
        await db.$client.query(
            'update drive_nodes set key_envelope = $2, parent_key_epoch = $3 where id = $1',
            [item.id, Buffer.from(wrapped), label],
        );
    }
    /* Plans, and Drafts in it; a walk broken off once Project had new keys; Plans as a released app wrote it. */
    async function mislabeled() {
        const plans = await folder(shared, 'Plans');
        const drafts = await folder(plans, 'Drafts');
        const { client, hooks } = await browser(mine, { look: true });
        let reached = false;
        hooks.beforeBatch = async (ids) => {
            if (reached) throw new TypeError('Failed to fetch');
            reached = ids.includes(shared.id);
        };
        expect(await changeKeys(client)).toMatchObject({ message: 'Failed to fetch' });
        await wrapAsReleased(plans, shared);
        return { plans, drafts };
    }

    test('R3 put right, and the walk broken off before what is in it: another device finishes', async () => {
        const { plans, drafts } = await mislabeled();
        const { client, hooks } = await browser(await unlocked(), { look: true });
        hooks.beforeBatch = async (ids) => {
            if (ids.includes(drafts.id)) throw new TypeError('Failed to fetch');
        };
        expect(await client.resumeRotation().catch((error: unknown) => error)).toMatchObject({
            message: 'Failed to fetch',
        });
        expect((await rowNow(plans.id)).key_epoch).toBe(await lastTarget());
        const { client: other } = await browser(await unlocked(), { look: true });
        expect(await other.resumeRotation()).toMatchObject({ rotated: 1 });
        expect(await running()).toBeNull();
        expect(await rekeyed(plans, drafts)).toEqual(['Plans', 'Drafts']);
    });

    test('put right too where nothing opens the folder’s key at that label', async () => {
        const { plans, drafts } = await mislabeled();
        await db.$client.query('update drive_nodes set prev_key_envelope = $2 where id = $1', [
            shared.id,
            randomBytes(72),
        ]);
        const { client } = await browser(await unlocked(), { look: true });
        expect(await client.resumeRotation()).toMatchObject({ rotated: 2 });
        expect(await running()).toBeNull();
        expect(await rekeyed(plans, drafts)).toEqual(['Plans', 'Drafts']);
    });

    test('two in one folder inside it, each on a look of its own: neither is set aside', async () => {
        const plans = await folder(shared, 'Plans');
        const pair = [await folder(plans, 'One'), await folder(plans, 'Two')];
        const { client, hooks } = await browser(mine, { look: true });
        let reached = false;
        hooks.beforeBatch = async (ids) => {
            if (reached) throw new TypeError('Failed to fetch');
            reached = ids.includes(plans.id);
        };
        expect(await changeKeys(client)).toMatchObject({ message: 'Failed to fetch' });
        for (const each of pair) await wrapAsReleased(each, plans);
        const { client: resumed, api } = await browser(await unlocked(), { look: true });
        const lookAt = api.lookAt.bind(api);
        const looks: string[][] = [];
        // As the server answers when there is too much around the rest.
        api.lookAt = async (ws, { items, had }) => {
            looks.push(items);
            const page = await lookAt(ws, { items: items.slice(0, 1), had });
            return { ...page, left: [...page.left, ...items.slice(1)] };
        };
        expect(await resumed.resumeRotation()).toMatchObject({ rotated: 2 });
        expect(looks.length).toBeGreaterThan(1);
        expect(await running()).toBeNull();
        expect(await rekeyed(...pair)).toEqual(['One', 'Two']);
        const { children } = await server.listChildren(owner.userId, owner.workspaceId, plans.id);
        expect(children.filter((node) => node.frozen)).toEqual([]);
    });

    test('R8 a walk that may not look leaves it as it is', async () => {
        const { plans } = await mislabeled();
        const before = await rowNow(plans.id);
        const { client } = await browser(await unlocked());
        await client.resumeRotation().catch(() => null);
        expect((await rowNow(plans.id)).key_epoch).toBe(before.key_epoch);
    });
});

describe('a link whose secret opens with no key of its item as it is now', () => {
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;
    const links: Record<string, string> = {};
    const ledger: SharingLedger = {
        read: async () => ({ shares: {}, links: { ...links } }),
        addShare: async () => {},
        removeShare: async () => {},
        addLink: async (linkId, nodeId) => void (links[linkId] = nodeId),
        removeLink: async () => {},
    };
    const looking = (call: Call) => browser(call, { look: true, client: { ledger } });
    /* The editor's move of an item to where it is, with `key` for the item's. */
    async function swaps(node: NodeView, key: Uint8Array) {
        await server.moveNode(editor.userId, owner.workspaceId, node.id, {
            parentId: shared.id,
            parentKeyEpoch: shared.keyEpoch,
            keyEpoch: node.keyEpoch,
            keyEnvelope: b64(
                await wrapNodeKey(key, await keyNow(shared.id), {
                    workspaceId: owner.workspaceId,
                    nodeId: node.id,
                    parentId: shared.id,
                    parentKeyEpoch: shared.keyEpoch,
                    keyEpoch: node.keyEpoch,
                }),
            ),
        });
    }
    /* A link the owner makes on another device: its address. */
    async function link(node: NodeView) {
        const { client } = await looking(await unlocked());
        const { folder: row } = await client.listFolder(node.id);
        const { secret, token } = await client.createLink(row, { password: null, expiresAt: null });
        return `https://hushos.test/s/${token}#${secret}`;
    }
    async function urls(node: NodeView) {
        const { client } = await looking(await unlocked());
        const { folder: row } = await client.listFolder(node.id);
        const found = await client.nodeLinks(row);
        return Promise.all(found.map((each) => client.linkUrl(row, each, 'https://hushos.test')));
    }

    test('stands where a key kept for the item opens it, though the item itself is healthy', async () => {
        const plans = await folder(shared, 'Plans');
        const right = await keyNow(plans.id);
        await swaps(plans, crypto.getRandomValues(new Uint8Array(32)));
        const url = await link(plans);
        await swaps(plans, right);

        // A look that isn't answered ends nothing: the change waits, and the link stands.
        const { client, api } = await looking(await unlocked());
        const lookAt = api.lookAt.bind(api);
        // Nor does one that something in front of the server refuses, whatever its status.
        for (const status of [503, 403, 404, 501]) {
            api.lookAt = async () => {
                throw new DriveApiError('Try later.', 'unavailable', status);
            };
            expect(await changeKeys(client)).toMatchObject({ status });
            expect((await api.nodeLinks(owner.workspaceId, plans.id)).links).toHaveLength(1);
        }

        api.lookAt = lookAt;
        const { client: later } = await looking(await unlocked());
        expect(await later.resumeRotation()).toMatchObject({ rotated: 1 });
        expect(await running()).toBeNull();
        expect(await urls(plans)).toEqual([url]);
        expect(await rekeyed(plans)).toEqual(['Plans']);
    });

    /* Two folders, each with a link made while the editor's key was in the place of its own: their addresses. */
    async function twoLinked() {
        const nodes = [await folder(shared, 'Plans'), await folder(shared, 'Notes')];
        const made: string[] = [];
        for (const node of nodes) {
            const right = await keyNow(node.id);
            await swaps(node, crypto.getRandomValues(new Uint8Array(32)));
            made.push(await link(node));
            await swaps(node, right);
        }
        return { nodes, made };
    }

    test('stands when news from another device holds its batch back before the look', async () => {
        const plans = await folder(shared, 'Plans');
        const right = await keyNow(plans.id);
        await swaps(plans, crypto.getRandomValues(new Uint8Array(32)));
        const url = await link(plans);
        await swaps(plans, right);
        // One that goes in the same batch, and that batch is made again.
        const notes = await folder(shared, 'Notes');
        const { client, api } = await looking(await unlocked());
        const rotateNodes = api.rotateNodes.bind(api);
        let held = 0;
        api.rotateNodes = async (ws, id, part) => {
            if (!held && part.some((node) => node.id === notes.id)) {
                held++;
                throw new WriteRefused('News from another device comes first.');
            }
            return rotateNodes(ws, id, part);
        };
        expect(await changeKeys(client)).toMatchObject({ rotated: 3 });
        expect(held).toBe(1);
        expect(await running()).toBeNull();
        expect(await urls(plans)).toEqual([url]);
    });

    test('stands where a look at several items stops before the key that opens it', async () => {
        const { nodes, made } = await twoLinked();
        const { client, requests, worker } = await looking(await unlocked());
        const { answer } = worker;
        const looks: number[] = [];
        // The judge at the end of its tries: what is kept for several items is left out, and it says so.
        worker.answer = async (operation, input) => {
            if (operation !== 'driveLookNodes') return answer(operation, input);
            const { page, ...rest } = input as CryptoRequests['driveLookNodes'];
            looks.push(page.items.length);
            if (page.items.length === 1) return answer(operation, input);
            const items = page.items.map((item) => ({ ...item, keys: [] }));
            return answer(operation, { ...rest, page: { ...page, items, cut: true } });
        };
        expect(await changeKeys(client)).toMatchObject({ rotated: 3 });
        expect(await running()).toBeNull();
        for (const [index, node] of nodes.entries())
            expect(await urls(node)).toEqual([made[index]]);
        // Together once, then each by itself, once.
        expect(looks).toEqual([2, 1, 1]);
        expect(requests.filter(({ what }) => what === 'look')).toHaveLength(3);
    });

    /*
     * The item opens, so what a look for its link says of the item itself counts for nothing: a page
     * that stopped short of its keys can take it for lost, or for one to wait with.
     */
    test.each(['freeze', 'wait'] as const)(
        'never keeps its item from its new keys, though each look answers %s',
        async (verdict) => {
            const { nodes, made } = await twoLinked();
            // The second one's link opens with nothing at all.
            await db.$client.query(
                'update drive_links set secret_envelope = $1 where node_id = $2',
                [randomBytes(136), nodes[1]!.id],
            );
            const { client, requests, worker } = await looking(await unlocked());
            const { answer } = worker;
            const looks: number[] = [];
            worker.answer = async (operation, input) => {
                const result = await answer(operation, input);
                if (operation !== 'driveLookNodes') return result;
                const judged = result as CryptoResults['driveLookNodes'];
                looks.push(judged.looks.length);
                const said = judged.looks.map(({ id, changeSeq }) =>
                    verdict === 'freeze'
                        ? { id, changeSeq, do: verdict, sure: false }
                        : { id, changeSeq, do: verdict },
                );
                return { ...judged, looks: said, cut: said.map(({ id }) => id) };
            };
            expect(await changeKeys(client)).toMatchObject({ rotated: 3 });
            expect(await running()).toBeNull();
            expect(requests.filter(({ what }) => what === 'freeze')).toEqual([]);
            // The first look's keys open the one link; the other's item once more by itself, and it ends.
            expect(looks).toEqual([2, 1]);
            expect(await urls(nodes[0]!)).toEqual([made[0]]);
            expect(await urls(nodes[1]!)).toEqual([]);
            expect((await rekeyed(shared, ...nodes)).slice(1)).toEqual(['Plans', 'Notes']);
        },
    );

    test('ends where nothing does, after one look, and the change finishes', async () => {
        const plans = await folder(shared, 'Plans');
        await link(plans);
        await db.$client.query('update drive_links set secret_envelope = $1 where node_id = $2', [
            randomBytes(136),
            plans.id,
        ]);
        const { client, requests } = await looking(await unlocked());
        expect(await changeKeys(client)).toMatchObject({ rotated: 2 });
        expect(await running()).toBeNull();
        expect(await urls(plans)).toEqual([]);
        expect(await rekeyed(plans)).toEqual(['Plans']);
        expect(requests.filter(({ what }) => what === 'look')).toHaveLength(1);
    });
});

describe('a share made while a key change runs', () => {
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;

    test('made in another tab after the walk read the owner’s ledger, it is sealed again, not ended', async () => {
        const plans = await folder(shared, 'Plans');
        const theirs = await createIdentity(
            crypto.getRandomValues(new Uint8Array(32)),
            editor.userId,
        );
        if (theirs.version !== 2) throw new Error('a version 2 identity');
        // The owner's ledger as stored: what the walk reads, and what another tab writes.
        const stored = {
            shares: { [shared.id]: [editor.userId] } as Record<string, string[]>,
            links: {},
        };
        const ledger: SharingLedger = {
            read: async () => structuredClone(stored),
            addShare: async (nodeId, who) => void (stored.shares[nodeId] ??= []).push(who),
            removeShare: async () => {},
            addLink: async () => {},
            removeLink: async () => {},
        };
        const { client, hooks } = await browser(mine, {
            client: {
                ledger,
                // As the pin check passes them: the editor's own keys.
                trustGrantee: async () => ({
                    keyVersion: theirs.keyVersion,
                    encryptionPublicKey: theirs.encryptionPublicKey,
                    kemPublicKey: theirs.kem.publicKey,
                }),
            },
        });
        let made: string | null = null;
        hooks.beforeBatch = async (ids) => {
            if (made || !ids.includes(plans.id)) return;
            // Another tab shares Plans now, at the key it has, and writes it in the ledger.
            const [row] = (
                await server.listChildren(owner.userId, owner.workspaceId, shared.id)
            ).children.filter((node) => node.id === plans.id);
            made = await share(owner, row!, editor, 'viewer');
            await ledger.addShare(plans.id, editor.userId);
        };
        expect(await changeKeys(client)).toMatchObject({ rotated: expect.any(Number) });
        expect(await running()).toBeNull();
        expect(made).not.toBeNull();
        const found = await db.$client.query<{ revoked_at: Date | null; key_epoch: number }>(
            'select revoked_at, key_epoch from drive_shares where id = $1',
            [made],
        );
        expect(found.rows[0]).toEqual({ revoked_at: null, key_epoch: await lastTarget() });
    });
});

/*
 * A change gives a folder its new key and seals it to everyone who still has a share, then goes on
 * below. Whoever is stopped after that holds the key it gave, so it doesn't answer for their stop.
 */
describe('a change begun before a stop', () => {
    const running = async () => (await server.getWorkspace(owner.userId)).rotation;

    const stopped = () => ({ started: false });

    /*
     * The editor is stopped, and the change breaks off below the folder: Sam, who stays, has its new
     * key. Then Sam is stopped.
     */
    async function samStopped() {
        const plans = await folder(shared, 'Plans');
        const sam = await createTestAccount();
        await createTestIdentity(sam.userId);
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const theirs = await createIdentity(secret, sam.userId);
        if (theirs.version !== 2) throw new Error('a version 2 identity');
        await share(owner, shared, sam, 'viewer');
        const shares: Record<string, string[]> = { [shared.id]: [sam.userId] };
        const at = await browser(mine, {
            client: {
                ledger: {
                    read: async () => ({ shares: structuredClone(shares), links: {} }),
                    addShare: async () => {},
                    removeShare: async () => {},
                    addLink: async () => {},
                    removeLink: async () => {},
                },
                trustGrantee: async () => ({
                    keyVersion: theirs.keyVersion,
                    encryptionPublicKey: theirs.encryptionPublicKey,
                    kemPublicKey: theirs.kem.publicKey,
                }),
            },
        });
        const stop = async (who: Account) => {
            const [row] = (
                await db.$client.query<{ id: string }>(
                    'select id from drive_shares where grantee_user_id = $1 and revoked_at is null',
                    [who.userId],
                )
            ).rows;
            await server.revokeShare(owner.userId, owner.workspaceId, row!.id);
        };
        await stop(editor);
        const plansFail = { on: true };
        at.hooks.beforeBatch = async (ids) => {
            if (plansFail.on && ids.includes(plans.id)) throw new TypeError('Failed to fetch');
        };
        await expect(at.client.rotateSince(shared, stopped())).rejects.toThrow('Failed');
        const { share_envelope: envelope, key_epoch: keyEpoch } = (
            await db.$client.query<{ share_envelope: Buffer; key_epoch: number }>(
                'select share_envelope, key_epoch from drive_shares where grantee_user_id = $1',
                [sam.userId],
            )
        ).rows[0]!;
        expect(keyEpoch).toBe(await lastTarget());
        const key = await openShareKey(
            envelope,
            {
                signingPublicKey: bytes(identity.signingPublicKey),
                mlDsaPublicKey: bytes(identity.mlDsa!.publicKey),
            },
            {
                privateKey: await openIdentityEncryptionKey(secret, sam.userId, theirs),
                kemSecretKey: (await openIdentityKemKey(secret, sam.userId, theirs))!.secretKey,
            },
            {
                workspaceId: owner.workspaceId,
                nodeId: shared.id,
                keyEpoch,
                granteeUserId: sam.userId,
                granterUserId: owner.userId,
            },
        );
        expect(key).toEqual(await keyNow(shared.id));
        delete shares[shared.id];
        await stop(sam);
        /* What is in the folder now, opened with the key Sam was given. */
        const opens = async () => {
            const row = await rowNow(plans.id);
            return openNodeKey(row.key_envelope, key, {
                workspaceId: owner.workspaceId,
                nodeId: plans.id,
                parentId: shared.id,
                parentKeyEpoch: row.parent_key_epoch,
                keyEpoch: row.key_epoch,
            });
        };
        return { ...at, plans, plansFail, opens, given: keyEpoch };
    }

    test('doesn’t answer for it: it is finished, another follows, and the key it gave opens nothing', async () => {
        const { client, plansFail, opens, given } = await samStopped();
        plansFail.on = false;
        await client.rotateSince(shared, stopped());
        expect(await running()).toBeNull();
        expect(await lastTarget()).toBeGreaterThan(given);
        await expect(opens()).rejects.toThrow();
        expect(await rekeyed(shared)).toEqual(['Project']);
    });

    test('leaves the stop owed while it fails, and when another device finishes it', async () => {
        const { client, plansFail, opens, given } = await samStopped();
        const stop = stopped();
        await expect(client.rotateSince(shared, stop)).rejects.toThrow('Failed');
        expect(stop.started).toBe(false);
        await (await browser(await unlocked())).client.resumeRotation();
        expect(await lastTarget()).toBe(given);
        await opens();
        plansFail.on = false;
        await client.rotateSince(shared, stop);
        await expect(opens()).rejects.toThrow();
        expect(await running()).toBeNull();
    });

    test('is told from the one started for the stop, which is taken up, and not made twice', async () => {
        const { client, hooks, plansFail, opens, plans } = await samStopped();
        plansFail.on = false;
        const stop = stopped();
        // Finished, and the stop's own breaks off once the folder has its key.
        const given = await lastTarget();
        hooks.beforeBatch = async (ids) => {
            if (ids.includes(plans.id) && (await lastTarget()) !== given)
                throw new TypeError('Failed to fetch');
        };
        await expect(client.rotateSince(shared, stop)).rejects.toThrow('Failed');
        expect(stop.started).toBe(true);
        const own = await lastTarget();
        hooks.beforeBatch = async () => {};
        expect(await client.rotateSince(shared, stop)).not.toBeNull();
        expect(await running()).toBeNull();
        await expect(opens()).rejects.toThrow();
        // Over: asked once more, as after another tab finished it, there is nothing left to do.
        expect(await client.rotateSince(shared, stop)).toBeNull();
        expect(await lastTarget()).toBe(own);
    });

    /* Left half-way by a tab that closed, and the server starts none beside it. */
    test('of another item is finished first too', async () => {
        const [plans, trips] = [await folder(shared, 'Plans'), await folder(shared, 'Trips')];
        const left = await browser(await unlocked());
        left.hooks.beforeBatch = async () => {
            throw new TypeError('Failed to fetch');
        };
        await expect(left.client.rotate(plans)).rejects.toThrow('Failed');
        const before = await lastTarget();
        const { client } = await browser(await unlocked());
        await client.rotateSince(trips, stopped());
        expect(await running()).toBeNull();
        expect(await lastTarget()).toBeGreaterThan(before);
        expect(await rekeyed(plans)).toEqual([]);
        expect((await rowNow(plans.id)).key_epoch).toBe(before);
        expect((await rowNow(trips.id)).key_epoch).toBe(await lastTarget());
    });

    /* Else the person is sent to look for what doesn't open in the folder they stopped sharing. */
    test('of another item, stopped by what doesn’t open in that one, is named with it', async () => {
        const [plans, trips] = [await folder(shared, 'Plans'), await folder(shared, 'Trips')];
        await plant(plans, 1);
        const { client } = await browser(await unlocked());
        await expect(client.rotate(plans)).rejects.toMatchObject({ nodeId: plans.id });
        const stop = stopped();
        await expect(client.rotateSince(trips, stop)).rejects.toMatchObject({
            name: 'RotationUnopenedError',
            nodeId: plans.id,
        });
        expect(stop.started).toBe(false);
        expect(client.pendingRotation()?.nodeId).toBe(plans.id);
    });
});
