import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { createIdentity } from '@hushos/crypto/identity';
import { generateKey, openNodeKey, openVersion } from '../../crypto/src/drive/drive';
import { historyKeyId } from '../../crypto/src/drive/history';
import { createWorkspaceGrant, openWorkspaceKey } from '../../crypto/src/drive/workspace';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
    setTestMember,
    signerFor,
} from '../../db/test/helpers';
import {
    buffer,
    change,
    entriesOf,
    older,
    readsPast,
    sealedUnder,
    unopenable,
    versionsOf,
} from '../../db/test/history-device';
import { driveOf, partsOf, rowOf, type Item } from '../../db/test/kept-device';
import { SAVED } from '../../db/test/signed';
import { db } from '../../db/src/client';
import { driveHistoryKeys, driveReplacedHistory } from '../../db/src/schema';
import { historyListStatement } from '../../db/src/signatures';
import { family } from '../test/family';
import { minted, share, type Account } from '../test/fixtures';
import type * as StorageEnv from '@hushos/env/storage';
import { DriveApiError, type DriveApi, type NodeView, type RotateNodeWire } from './api';
import { createDriveClient, type Rpc } from './client';
import * as server from './server';

/*
 * A key change that leaves a file's earlier versions as they are (docs/version-history-design.md 4), as the owner's
 * browser walks it: the real client and worker over the server's own functions, on Postgres. What a test opens
 * afterwards it opens from the account's key and the rows alone.
 */
/* Whether the server is set to carry past keys. */
const setting = vi.hoisted(() => ({ on: true }));
vi.mock('@hushos/env/storage', async (original) => {
    const real = await original<typeof StorageEnv>();
    const storageEnv = new Proxy(real.storageEnv, {
        get: (env, name) =>
            name === 'DRIVE_PAST_KEYS_ENABLED' ? setting.on : env[name as keyof typeof env],
    });
    return { ...real, storageEnv };
});
vi.mock('./storage', () => ({ objectKey: () => '', primaryStore: () => ({}) }));

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;
const bytes = (text: string) => Buffer.from(text, 'base64url');

let owner: Account;
let editor: Account;
let root: Uint8Array<ArrayBuffer>;
let identity: Awaited<ReturnType<typeof createIdentity>>;
let grant: Awaited<ReturnType<typeof createWorkspaceGrant>>;
let call: Call;
/* The folder shared with the editor, whose keys change, and the drive as the editor writes to it. */
let shared: NodeView;
let theirs: ReturnType<typeof driveOf>;

beforeEach(async () => {
    setting.on = true;
    await resetDatabase();
    owner = await createTestAccount();
    root = crypto.getRandomValues(new Uint8Array(32));
    identity = await createIdentity(root, owner.userId);
    await createTestIdentity(owner.userId, { signingPublicKey: bytes(identity.signingPublicKey) });
    await holdOwnWorkspace(owner);
    grant = await createWorkspaceGrant(root, owner.userId, owner.workspaceId, 1);
    editor = await createTestAccount();
    await createTestIdentity(editor.userId);
    call = await unlocked();
    const ws = owner.workspaceId;
    const top = await sealed('My files', { id: ws, keyEpoch: 1 });
    const { root: made } = await server.createRoot(owner.userId, ws, top);
    const { nodes } = await server.createFolders(owner.userId, ws, [
        { ...(await sealed('Project', made)), parentId: made.id },
    ]);
    shared = nodes[0] as NodeView;
    await share(owner, shared, editor, 'editor');
    theirs = driveOf(ws, editor.userId);
});
afterAll(closeDatabase);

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
    const ask = ((operation: string, input: unknown) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0])) as unknown as Call;
    await ask('restore', { deviceKey, bundle });
    await ask('identityOpen', { userId: owner.userId, identity });
    const { userId, workspaceId } = owner;
    await ask('driveOpenWorkspace', { userId, workspaceId, grant });
    return ask;
}
/* A folder of the owner's, sealed in their worker. */
async function sealed(name: string, parent: { id: string; keyEpoch: number }) {
    const { id, seed } = minted('node', owner.workspaceId);
    const at = { id, keyEpoch: 1, parentKeyEpoch: parent.keyEpoch };
    const { nodes } = await call('driveCreateNodes', {
        workspaceId: owner.workspaceId,
        nodes: [
            {
                ...at,
                kind: 'folder',
                parentId: parent.id,
                metadata: { name, mime: null, size: null, modified: null },
            },
        ],
    });
    const { keyEnvelope, metadataEnvelope, metadataSignature } = nodes[0]!;
    return {
        ...at,
        idSeed: seed,
        keyEnvelope,
        metadataEnvelope,
        metadataSignature: metadataSignature!,
    };
}
/* An item with its key, from the account's key and the rows. */
async function now(id: string): Promise<Item> {
    const row = await rowOf(id);
    const parent = row.parentId
        ? (await now(row.parentId)).key
        : await openWorkspaceKey(root, owner.userId, grant);
    const key = await openNodeKey(row.keyEnvelope!, parent, {
        workspaceId: owner.workspaceId,
        nodeId: id,
        parentId: row.parentId ?? owner.workspaceId,
        parentKeyEpoch: row.parentKeyEpoch,
        keyEpoch: row.keyEpoch,
    });
    return { id, key, epoch: row.keyEpoch };
}
/* The owner's browser gives the folder and what is in it new keys; what it sent, and how often it looked. */
async function changeKeys(
    beforeBatchOf?: { id: string; flip: () => void },
    /* The server leaves what is kept out of a look, as where there is too much of it. */
    cut = false,
) {
    const { userId, workspaceId } = owner;
    const sent: RotateNodeWire[] = [];
    let looks = 0;
    const api = {
        workspace: async () => ({ ...(await server.getWorkspace(userId)), grant }),
        children: (_: string, id: string, after?: string) =>
            server.listChildren(userId, workspaceId, id, after),
        startRotation: (_: string, id: string) => server.startRotation(userId, workspaceId, id),
        rotationWork: (_: string, id: string, after?: string | null) =>
            server.rotationWork(userId, workspaceId, id, after, undefined, true),
        rotationItems: (_: string, id: string, items: string[]) =>
            server.rotationItems(userId, workspaceId, id, items, true),
        rotateNodes: (_: string, id: string, nodes: server.RotatedNodeWire[]) => {
            if (nodes.some(({ id: each }) => each === beforeBatchOf?.id)) {
                beforeBatchOf!.flip();
                beforeBatchOf = undefined;
            }
            sent.push(...(nodes as RotateNodeWire[]));
            return server.rotateNodes(userId, workspaceId, id, nodes, true);
        },
        kept: (_: string, ask: { after?: string; item?: string }) =>
            server.kept(userId, workspaceId, ask),
        lookAt: async (_: string, ask: { items: string[]; had: server.HadPathWire[] }) => {
            looks++;
            const page = await server.lookAt(userId, workspaceId, ask);
            const items = page.items.map((item) => ({ ...item, keys: [] }));
            return cut ? { ...page, items, cut } : page;
        },
    } as unknown as DriveApi;
    const client = createDriveClient(call as unknown as Rpc, api, { signers: async () => ({}) });
    await client.open(userId);
    await client.rotate(shared as never);
    expect((await server.getWorkspace(userId)).rotation).toBeNull();
    // This browser doesn't know the editor's keys, so the change left the folder unshared: shared again.
    const { epoch } = await now(shared.id);
    await share(owner, { id: shared.id, keyEpoch: epoch }, editor, 'editor');
    return { sent, looks };
}
type Past = Awaited<ReturnType<typeof older>>;
async function reads(id: string, past: Past) {
    const read = await readsPast(theirs, await now(id), past, bytes(identity.signingPublicKey));
    expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
    return read;
}
/* A version sealed again under the file's own key, as before there were past keys. */
async function opensSealedAgain(id: string, past: Past) {
    const row = (await versionsOf(id)).find((version) => version.id === past.id)!;
    const opened = await openVersion(row.contentKeyEnvelope!, (await now(id)).key, past.context);
    expect(buffer(opened.contentKey).equals(buffer(past.contentKey))).toBe(true);
}

describe('new keys for a folder with a file that has earlier versions', () => {
    test('leave the versions as they are, and each opens and is on its list after every change', async () => {
        const file = await theirs.file(await now(shared.id));
        const first = await older(theirs, file, editor.userId);
        const unnamed = await older(theirs, file, editor.userId, { unnamed: true });
        const second = await (async () => {
            await changeKeys();
            for (const past of [first, unnamed])
                expect((await reads(file.id, past)).listed).toBe(true);
            return older(theirs, await now(file.id), editor.userId);
        })();
        const records = await versionsOf(file.id);
        const { sent, looks } = await changeKeys();

        // One record and two keys, whatever number of versions there are.
        const { rotated } = sent.find((node) => node.id === file.id)!;
        expect([rotated!.versions.length, rotated!.ring!.entries.length]).toEqual([1, 2]);
        expect(looks).toBe(0);
        for (const past of [first, unnamed, second])
            expect((await reads(file.id, past)).listed).toBe(true);
        const after = await versionsOf(file.id);
        for (const { id } of [first, unnamed, second])
            expect(after.find((row) => row.id === id)).toEqual(
                records.find((row) => row.id === id),
            );
        const { id, key } = await now(file.id);
        expect(await theirs.version(id, key)).toBe(1000);
    });

    test.each([
        ['that seals its past key', true, ['past']],
        ['that seals a version nobody named the key of', true, ['unnamed']],
        ['that seals both, once the server has turned past keys off', false, ['past', 'unnamed']],
    ])('look for the key a file had before another took its place, %s', async (_, on, seals) => {
        const file = await theirs.file(await now(shared.id));
        const past: Past[] = [];
        if (seals.includes('past')) past.push(await older(theirs, file, editor.userId));
        await changeKeys();
        setting.on = on;
        const before = await now(file.id);
        if (seals.includes('unnamed'))
            past.push(await older(theirs, before, editor.userId, { unnamed: true }));
        // On a browser opened afterwards: this one still has the key of before, by the same epoch.
        call = await unlocked();
        // The editor moves it with another key, and names and saves it under that one: as it is now, all of it opens.
        // (A save today removes all but one earlier version, so the present one is sealed again in its place.)
        const inside = await now(shared.id);
        const other = { ...before, key: generateKey() };
        const elsewhere = await theirs.folder(inside);
        expect(
            await theirs.move(before, elsewhere, editor.userId, { key: other.key }),
        ).toMatchObject({ status: 'ok' });
        // The change before couldn't check who wrote the name, so theirs doesn't claim it.
        expect(await theirs.rename(other, editor.userId, 'plan', undefined, SAVED)).toMatchObject({
            status: 'ok',
        });
        await sealedUnder(theirs, before, other.key);

        // In a change that is given too little of what is kept, it goes along as it is, and what is kept stays.
        await changeKeys(undefined, true);
        const open = async () => {
            const entries = (await entriesOf(file.id)).map(
                (entry) => entry.keyEnvelope !== null && entry.keyEpoch > before.epoch,
            );
            const named = (await versionsOf(file.id)).map((version) => version.keyId !== null);
            return [...entries, ...named].filter(Boolean).length;
        };
        const then = await open();
        call = await unlocked();
        const { looks } = await changeKeys();
        expect(looks).toBeGreaterThan(0);
        expect(await open()).toBeGreaterThan(then);
        for (const version of past) await reads(file.id, version);
        expect(await entriesOf(file.id)).toHaveLength(past.length);
        for (const entry of await entriesOf(file.id)) expect(entry.keyEnvelope).not.toBeNull();
    });

    test('give a past key that was closed without it to its entry once it is there, with the list of then', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const other = { ...file, key: generateKey() };
        const elsewhere = await theirs.folder(await now(shared.id));
        const moved = await theirs.move(file, elsewhere, editor.userId, { key: other.key });
        expect(moved.status).toBe('ok');
        const renamed = await theirs.rename(other, editor.userId, 'plan', undefined, SAVED);
        expect(renamed.status).toBe('ok');
        await sealedUnder(theirs, file, other.key);
        await changeKeys(undefined, true);
        const [left] = await entriesOf(file.id);
        expect(left!.keyEnvelope).toBeNull();
        call = await unlocked();
        await changeKeys();
        expect((await reads(file.id, past)).listed).toBe(true);
        const [entry] = await entriesOf(file.id);
        expect([entry!.listed, entry!.signature]).toEqual([left!.listed, left!.signature]);
    });

    test('take a file that has past keys along with them after they were turned off, and seal another whole', async () => {
        const folder = await now(shared.id);
        const had = await theirs.file(folder);
        const first = await older(theirs, had, editor.userId);
        await changeKeys();
        const without = await theirs.file(await now(shared.id));
        const second = await older(theirs, without, editor.userId);

        setting.on = false;
        const { sent, looks } = await changeKeys();
        const versions = (id: string) => {
            const { rotated } = sent.find((node) => node.id === id)!;
            return [rotated!.versions.length, rotated!.ring?.entries.length];
        };
        expect([versions(had.id), versions(without.id)]).toEqual([
            [1, 1],
            [2, undefined],
        ]);
        expect(looks).toBe(0);
        await reads(had.id, first);
        expect(await entriesOf(without.id)).toEqual([]);
        await opensSealedAgain(without.id, second);
    });

    test.each([
        ['on', false, true],
        ['off', true, false],
    ])(
        'go on by themselves when past keys are turned %s between the work and the batch',
        async (_, from, to) => {
            const file = await theirs.file(await now(shared.id));
            const past = await older(theirs, file, editor.userId);
            setting.on = from;
            const { sent } = await changeKeys({ id: file.id, flip: () => (setting.on = to) });

            const forms = sent
                .filter(({ id }) => id === file.id)
                .map(({ rotated }) => rotated!.ring !== undefined);
            expect(forms).toEqual([from, to]);
            if (to) await reads(file.id, past);
            else {
                await opensSealedAgain(file.id, past);
            }
        },
    );
});

test('a manager’s app from before past keys lets go of nothing a member’s key change replaced of them', async () => {
    const f = await family();
    const plans = await f.folder(f.top, 'Plans');
    const { id } = await f.file(plans, 'Will');
    const item = { id, key: await f.keyOf(id), epoch: (await rowOf(id)).keyEpoch };
    await older(driveOf(f.ws, f.manager.userId), item, f.member.userId);
    const may = (roles: Parameters<typeof setTestMember>[0]['roles']) =>
        setTestMember({ groupId: f.groupId, userId: f.manager.userId, state: 'active', roles });
    await server.startRotation(f.manager.userId, f.ws, plans.id);
    await may([]);
    const walker = await f.browser(await f.device(), { pastKeys: true });
    await walker.client.walkRotation((await f.running())!);
    expect(await f.running()).toBeNull();
    await may(['billing', 'guardian', 'members']);
    const past = await entriesOf(id);
    expect(past.map(({ waits }) => waits)).toEqual([true]);
    const kept = await partsOf(id);
    expect(kept).not.toHaveLength(0);

    const { client, requests } = await f.browser(await f.device());
    await client.listFolder(f.top.id);
    // The folder is settled. The file waits, looked at once in each pass, and nobody is told anything.
    for (const confirmed of [1, 0]) {
        const pass = await client.settleReplaced(f.ws, { changeKeys: client.changeKeptKeys });
        expect(pass).toMatchObject({ confirmed, restored: 0, left: 0, retry: false, more: false });
    }
    expect(requests.filter(({ what }) => what === 'start')).toEqual([]);
    expect([await partsOf(id), await entriesOf(id)]).toEqual([kept, past]);
    // To the person it is a file like any other.
    const [row] = (await client.listFolder(plans.id)).children;
    expect(row).toMatchObject({
        name: 'Will',
        integrity: { metadata: 'verified', version: 'verified' },
    });
});

describe('a file that a member’s app gave a dead key comes back with its past keys', () => {
    async function given() {
        const f = await family();
        const plans = await f.folder(f.top, 'Plans');
        const { id } = await f.file(plans, 'Will');
        const drives = driveOf(f.ws, f.manager.userId);
        const at = async (nodeId: string): Promise<Item> => ({
            id: nodeId,
            key: await f.keyOf(nodeId),
            epoch: (await rowOf(nodeId)).keyEpoch,
        });
        const save = async () => older(drives, await at(id), f.member.userId);
        const walks = async () => {
            const browser = await f.browser(await f.device(), { pastKeys: true });
            await browser.client.walkRotation((await f.running())!);
            expect(await f.running()).toBeNull();
            return browser;
        };
        const opens = async (pasts: Awaited<ReturnType<typeof save>>[]) => {
            for (const past of pasts) {
                const read = await readsPast(drives, await at(id), past, f.publicKey);
                expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
                expect(read.listed).toBe(true);
            }
        };
        return { f, plans, id, drives, at, save, walks, opens };
    }

    /*
     * A file whose present version opens goes back by a look, since the stored file has to say which record is right.
     * Of one whose present version nobody could open there is nothing to ask: what was compared puts it back at once.
     */
    test.each([
        ['by a look', false],
        ['by what was compared', true],
    ])('in the change that gave it one, %s', async (_, noise) => {
        const { f, plans, id, drives, at, save, walks, opens } = await given();
        await f.file(plans, 'Other');
        const first = await save();
        await server.startRotation(f.manager.userId, f.ws, plans.id);
        await walks();
        const file = await at(id);
        const second = await older(drives, file, f.member.userId);
        const by = f.member.userId;
        if (noise) await unopenable(id);
        else {
            // Somebody who manages the family may sign a list again that a member's change left. Nothing is kept
            // of what their batch replaced, so only a look can put the file right.
            await db.update(driveHistoryKeys).set({ waits: true });
            const roles = ['members' as const];
            await setTestMember({ groupId: f.groupId, userId: by, state: 'active', roles });
        }
        const [closed] = await entriesOf(id);

        const run = await change(drives, await at(plans.id), f.manager.userId);
        // The folder as well, with the other file still to go: that is how a walk meets dead keys.
        const above = await run.send(await at(plans.id), await at(f.top.id), { by, dead: true });
        const { keyId, listed } = closed!;
        const statement = historyListStatement({
            workspaceId: f.ws,
            nodeId: id,
            keyId,
            listed,
            signerId: by,
            signerKeyVersion: 1,
        });
        const signature = Buffer.from(signerFor(by).sign(statement));
        const closes = noise ? [] : [{ keyId, signature }];
        const sent = await run.send(file, above.now, {
            by,
            dead: true,
            ring: (ring) => ({ ...ring, closes: [...ring.closes, ...closes] }),
        });
        expect([above.status, sent.status]).toEqual(['ok', 'ok']);
        const now = (await entriesOf(id)).find((entry) => entry.keyId.equals(keyId))!;
        expect(now.signature.equals(signature)).toBe(!noise);
        // And one that nobody has named the key of yet.
        const third = await older(drives, file, f.member.userId, { unnamed: true });
        const { requests } = await walks();
        const looked = requests.some(({ what, ids }) => what === 'look' && ids.includes(id));
        expect(looked).toBe(!noise);
        await opens([first, second, third]);
        // Named with the epoch it had then, or its record couldn't be checked.
        const rows = await versionsOf(id);
        expect(rows.find((version) => version.id === third.id)!.keyEpoch).toBe(file.epoch);
    });

    test('in the next change, by what was kept of it', async () => {
        const { f, plans, id, drives, at, save, walks, opens } = await given();
        const first = await save();
        const file = await at(id);
        const run = await change(drives, await at(plans.id), f.manager.userId);
        const by = f.member.userId;
        const above = await run.send(await at(plans.id), await at(f.top.id), { by });
        const sent = await run.send(file, above.now, { by, dead: true });
        expect([above.status, sent.status, await run.finish()]).toEqual(['ok', 'ok', true]);

        await server.startRotation(f.manager.userId, f.ws, plans.id);
        const { requests } = await walks();
        expect(requests.some(({ what }) => what === 'freeze')).toBe(false);
        expect(await f.reads(await rowOf(id))).toEqual(['Will']);
        await opens([first]);
    });
});

test('a member’s app leaves a file whose past key it can’t open to a manager’s, which finishes the change', async () => {
    const f = await family();
    const plans = await f.folder(f.top, 'Plans');
    const { id } = await f.file(plans, 'Will');
    const drives = driveOf(f.ws, f.manager.userId);
    const present = async (nodeId: string): Promise<Item> => ({
        id: nodeId,
        key: await f.keyOf(nodeId),
        epoch: (await rowOf(nodeId)).keyEpoch,
    });
    const past = await older(drives, await present(id), f.member.userId);
    const start = () => server.startRotation(f.manager.userId, f.ws, plans.id);
    const walk = async () => {
        const { client } = await f.browser(await f.device(), { pastKeys: true });
        return client.walkRotation((await f.running())!);
    };
    await start();
    await walk();
    expect(await f.running()).toBeNull();
    // Its past is under a key that is kept beside the present one, which the name and the present version open with.
    const before = await present(id);
    const other = { ...before, key: generateKey() };
    const by = f.member.userId;
    const moved = await drives.move(before, await present(plans.id), by, { key: other.key });
    expect(moved.status).toBe('ok');
    const renamed = await drives.rename(other, by, 'Our will', undefined, SAVED);
    expect(renamed.status).toBe('ok');
    await sealedUnder(drives, before, other.key, by);

    const may = (roles: Parameters<typeof setTestMember>[0]['roles']) =>
        setTestMember({ groupId: f.groupId, userId: f.manager.userId, state: 'active', roles });
    await start();
    await may([]);
    const [entry] = await entriesOf(id);
    await expect(walk()).rejects.toMatchObject({
        name: 'RotationUnopenedError',
        items: [{ id, what: 'earlier-version' }],
    });
    expect(await f.running()).not.toBeNull();
    expect(await entriesOf(id)).toEqual([entry]);

    await may(['billing', 'guardian', 'members']);
    await walk();
    expect(await f.running()).toBeNull();
    const read = await readsPast(drives, await present(id), past, f.publicKey);
    expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
    expect(read.listed).toBe(true);
});

describe('versions of a file whose key has changed', () => {
    /* The owner's browser, opened afterwards, with the file as its folder lists it. `first`: before a restore is taken. */
    async function listed(
        id: string,
        first: () => Promise<unknown> = async () => {},
        more: Partial<DriveApi> = {},
    ) {
        const { userId, workspaceId } = owner;
        const sent: string[] = [];
        const api = {
            workspace: async () => ({ ...(await server.getWorkspace(userId)), grant }),
            children: (_: string, folder: string, after?: string) =>
                server.listChildren(userId, workspaceId, folder, after),
            history: (_: string, node: string, after?: string) =>
                server.listHistory(userId, workspaceId, node, after),
            restoreVersions: async (_: string, files: server.RestoreVersionWire[]) => {
                if (!sent.length) await first();
                sent.push(...files.map((file) => file.fromVersionId));
                return server.restoreVersions(userId, workspaceId, files);
            },
            restoreVersion: (_: string, versionId: string) =>
                server.restoreVersion(userId, workspaceId, versionId),
            ...more,
        } as unknown as DriveApi;
        const current = Buffer.from(signerFor(editor.userId).publicKey).toString('base64url');
        const client = createDriveClient((await unlocked()) as unknown as Rpc, api, {
            signers: async () => ({ [editor.userId]: { current, retired: [] } }),
        });
        await client.open(userId);
        const row = async () =>
            (await client.listFolder(shared.id)).children.find((child) => child.id === id)!;
        return { client, row, sent };
    }

    test('open by their past key, and read as their writer’s while they are on its list', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        await changeKeys();
        const { client, row } = await listed(file.id);
        const shown = async () => {
            const version = (await client.versions(await row())).find(({ id }) => id === past.id)!;
            return [version.content?.plaintextSize, version.integrity];
        };
        expect(await shown()).toEqual([10, 'verified']);
        // It still opens, but nothing says any more that it was there when the key ended.
        await db.execute(
            `update drive_history_keys set signature = decode(repeat('5a', 64), 'hex') where node_id = '${file.id}'`,
        );
        expect(await shown()).toEqual([10, 'unchecked']);
    });

    test('read no better on a list than the version itself does', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        await db.execute(
            `update file_versions set signature = decode(repeat('5a', 64), 'hex') where id = '${past.id}'`,
        );
        const shown = async () => {
            const { client, row } = await listed(file.id);
            return (await client.versions(await row())).find(({ id }) => id === past.id)!.integrity;
        };
        const before = await shown();
        expect(before).not.toBe('verified');
        await changeKeys();
        expect((await reads(file.id, past)).listed).toBe(true);
        expect(await shown()).toBe(before);
    });

    test('are restored as a new version of the same bytes, under the file’s present key', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        await changeKeys();
        const { client, row } = await listed(file.id);
        const before = await row();
        const after = await client.restoreVersion(before, past.id);
        const current = after.currentVersion!;
        expect(current.id).not.toBe(past.id);
        const restored = (await versionsOf(file.id)).find((version) => version.id === current.id)!;
        const { key } = await now(file.id);
        const context = { ...past.context, versionId: current.id };
        const opened = await openVersion(restored.contentKeyEnvelope!, key, context);
        expect(buffer(opened.contentKey).equals(buffer(past.contentKey))).toBe(true);
        expect(restored.keyId!.equals(buffer(await historyKeyId(key)))).toBe(true);
        expect((await row()).integrity).toMatchObject({ version: 'verified' });
        // The next change needs nothing more of it.
        await changeKeys();
        expect((await row()).content?.plaintextSize).toBe(10);
    });

    test('take the present one’s place where the server keeps no past keys, and only there', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const refusing = (code: DriveApiError['code'], status: number) =>
            listed(file.id, undefined, {
                restoreVersions: async () => {
                    throw new DriveApiError('No.', code, status);
                },
            });
        const was = await rowOf(file.id);
        for (const [code, status] of [
            ['unavailable', 501],
            ['unavailable', 503],
            ['not-found', 404],
        ] as const) {
            const { client, row } = await refusing(code, status);
            await expect(client.restoreVersion(await row(), past.id)).rejects.toMatchObject({
                status,
            });
        }
        expect(await rowOf(file.id)).toEqual(was);

        const { client, row } = await refusing('unsupported', 501);
        const after = await client.restoreVersion(await row(), past.id);
        expect(after.currentVersion!.id).toBe(past.id);
        expect(after.content?.plaintextSize).toBe(10);
        // The one it took the place of is an earlier version now, and none was added.
        const all = await versionsOf(file.id);
        expect(new Set(all.map(({ id }) => id))).toEqual(new Set([past.id, was.currentVersionId]));
        expect(all).toHaveLength(2);
    });

    test('are restored over the version the person saw, and over no newer one', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row, sent } = await listed(file.id);
        const before = await row();
        await (await theirs.upload({ onto: file })).finish();
        const was = await rowOf(file.id);
        await expect(client.restoreVersion(before, past.id)).rejects.toMatchObject({
            code: 'stale',
        });
        expect([await rowOf(file.id), sent]).toEqual([was, []]);
    });

    test.each([
        ['before it was pressed', false],
        ['while it was on its way', true],
    ])('are restored after a key change %s, sealed again under the new key', async (_, late) => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row, sent } = await listed(file.id, late ? changeKeys : undefined);
        const before = await row();
        if (!late) await changeKeys();
        const after = await client.restoreVersion(before, past.id);
        expect(sent).toHaveLength(late ? 2 : 1);
        const restored = (await versionsOf(file.id)).find(
            (version) => version.id === after.currentVersion!.id,
        )!;
        const { key } = await now(file.id);
        expect(restored.keyId!.equals(buffer(await historyKeyId(key)))).toBe(true);
    });
});

describe('a manager’s browser, after a member’s key change of a file with past keys', () => {
    /* A file with a past key a manager's change closed, and one a member's did. What `spoil` does is of that change. */
    async function walked(spoil: (id: string) => Promise<unknown> = async () => {}) {
        const f = await family();
        const plans = await f.folder(f.top, 'Plans');
        const { id } = await f.file(plans, 'Will');
        const may = (roles: Parameters<typeof setTestMember>[0]['roles']) =>
            setTestMember({ groupId: f.groupId, userId: f.manager.userId, state: 'active', roles });
        const item = async () => ({
            id,
            key: await f.keyOf(id),
            epoch: (await rowOf(id)).keyEpoch,
        });
        const drives = driveOf(f.ws, f.manager.userId);
        /* Started by the manager, and walked by a device with these roles. */
        const change = async (roles?: Parameters<typeof may>[0]) => {
            await server.startRotation(f.manager.userId, f.ws, plans.id);
            if (roles) await may(roles);
            const { client } = await f.browser(await f.device(), { pastKeys: true });
            await client.walkRotation((await f.running())!);
            expect(await f.running()).toBeNull();
        };
        const first = await older(drives, await item(), f.member.userId);
        await change();
        const second = await older(drives, await item(), f.member.userId);
        await change([]);
        await may(['billing', 'guardian', 'members']);
        await spoil(id);
        const { client, requests } = await f.browser(await f.device(), { pastKeys: true });
        await client.listFolder(f.top.id);
        const settle = async () => {
            const passes = [];
            for (let pass = 0; pass < 3; pass++)
                passes.push(
                    await client.settleReplaced(f.ws, { changeKeys: client.changeKeptKeys }),
                );
            return passes;
        };
        /* Its earlier versions open with what the server has, and are on the lists. */
        const whole = async () => {
            for (const past of [first, second]) {
                const read = await readsPast(drives, await item(), past, f.publicKey);
                expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
                expect(read.listed).toBe(true);
            }
        };
        const waits = async () => [
            (await entriesOf(id)).filter((entry) => entry.waits).length,
            (await partsOf(id)).length,
            await db.$count(driveReplacedHistory),
        ];
        return { settle, whole, waits, requests, change };
    }

    test('lets go of what was kept when it is the same, without a key change', async () => {
        const { settle, whole, waits, requests } = await walked();
        expect(await waits()).not.toEqual([0, 0, 0]);
        const [pass] = await settle();
        expect(pass).toMatchObject({ restored: 0, left: 0, retry: false, more: false });
        expect(await waits()).toEqual([0, 0, 0]);
        expect(requests.filter(({ what }) => what === 'start')).toEqual([]);
        await whole();
    });

    test.each([
        [
            'an entry that opens with nothing',
            (id: string) =>
                `update drive_history_keys set key_envelope = decode(repeat('5a', 168), 'hex') where node_id = '${id}'`,
        ],
        [
            'a list with a signature that doesn’t hold',
            (id: string) =>
                `update drive_history_keys set signature = decode(repeat('5a', 64), 'hex') where node_id = '${id}' and waits`,
        ],
        [
            'versions without their key’s name',
            (id: string) =>
                `update file_versions set key_id = null, key_epoch = null, unopened = true, key_id_waits = true
                 where node_id = '${id}' and superseded_at is not null`,
        ],
    ])('puts right %s, and lets go of what was kept only then', async (_, spoiled) => {
        const { settle, whole, waits, requests, change } = await walked((id) =>
            db.execute(spoiled(id)),
        );
        await settle();
        expect(requests.filter(({ what }) => what === 'start')).toHaveLength(1);
        await whole();
        expect(await waits()).toEqual([0, 0, 0]);
        // And the next change takes them along.
        await change();
        await whole();
    });
});
