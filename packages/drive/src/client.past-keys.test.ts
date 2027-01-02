import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type DriveSigners,
} from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { createIdentity } from '@hushos/crypto/identity';
import { generateKey, openNodeKey, openVersion } from '../../crypto/src/drive/drive';
import { packRecordSignature } from '../../crypto/src/drive/record-signature';
import { historyKeyId, openHistoryEntry, sealHistoryEntry } from '../../crypto/src/drive/history';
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
import { family, garbage } from '../test/family';
import { minted, share, type Account } from '../test/fixtures';
import type * as StorageEnv from '@hushos/env/storage';
import { DriveApiError, type DriveApi, type NodeView, type RotateNodeWire } from './api';
import { createDriveClient, type Rpc } from './client';
import * as server from './server';
import { RECORD_UNSURE } from './trust';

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
vi.mock('./storage', () => ({
    objectKey: () => '',
    primaryStore: () => ({ presignGet: async (key: string) => `https://store.test/${key}` }),
}));
afterEach(() => vi.unstubAllGlobals());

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

async function unlocked(
    account = owner,
    secret = root,
    mine = identity,
    theirGrant = grant,
): Promise<Call> {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(secret, deviceKey, {
        userId: account.userId,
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
    await ask('identityOpen', { userId: account.userId, identity: mine });
    const { userId, workspaceId } = account;
    await ask('driveOpenWorkspace', { userId, workspaceId, grant: theirGrant });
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
        /* `alone`: the server serves nothing of what is kept of members' batches meanwhile. */
        const walks = async (alone = false) => {
            const browser = await f.browser(await f.device(), { pastKeys: true });
            if (alone)
                browser.hooks.beforeReplaced = async () => {
                    throw new DriveApiError('Not found.', 'not-found', 404);
                };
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
        const statement = historyListStatement(1, {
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

    test.each([
        ['and what is kept isn’t served meanwhile', true],
        ['and what is kept is', false],
    ])(
        'with the right ones, when two changes nobody confirmed went by, the first left a wrong one, %s',
        async (_, alone) => {
            const { f, plans, id, drives, at, save, walks, opens } = await given();
            // With another file still to go in the folder, a walk meets the keys that open for nobody.
            await f.file(plans, 'Other');
            const first = await save();
            const start = () => server.startRotation(f.manager.userId, f.ws, plans.id);
            await start();
            await walks();
            const by = f.member.userId;
            const batch = async (dead: boolean) => {
                const file = await at(id);
                const run = await change(drives, await at(plans.id), f.manager.userId);
                const above = await run.send(await at(plans.id), await at(f.top.id), { by, dead });
                const sent = await run.send(file, above.now, { by, dead });
                expect([above.status, sent.status]).toEqual(['ok', 'ok']);
                return run;
            };
            await batch(false);
            await walks(true);
            // The entry it left opens, and names no list that anybody signed.
            const { key } = await at(id);
            const [left] = await entriesOf(id);
            const holds = await openHistoryEntry(left!, key, left!.keyEnvelope!);
            const envelope = await sealHistoryEntry(left!, key, { ...holds, list: generateKey() });
            await db.$client.query(
                'update drive_history_keys set key_envelope = $1 where node_id = $2',
                [buffer(envelope), id],
            );
            await expect(opens([first])).rejects.toThrow();
            // The second leaves the folder and the file with keys nobody has, and a manager's device finds those they had.
            await batch(true);
            const { requests } = await walks(alone);
            expect(requests.some(({ what, ids }) => what === 'look' && ids.includes(id))).toBe(
                true,
            );
            expect(await f.reads(await rowOf(id))).toEqual(['Will']);
            expect(await partsOf(id)).not.toEqual([]);
            const { client } = await f.browser(await f.device(), { pastKeys: true });
            await client.listFolder(f.top.id);
            for (let pass = 0; pass < 3; pass++)
                await client.settleReplaced(f.ws, { changeKeys: client.changeKeptKeys });
            await opens([first]);
            expect(await partsOf(id)).toEqual([]);
            expect(await db.$count(driveReplacedHistory)).toBe(0);
        },
    );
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
    const editorsKey = () => Buffer.from(signerFor(editor.userId).publicKey).toString('base64url');
    /* Whether what the file opens as now, by its own key, are these bytes. */
    async function opensAs(id: string, past: Past) {
        const { currentVersionId } = await rowOf(id);
        const row = (await versionsOf(id)).find((version) => version.id === currentVersionId)!;
        const context = { ...past.context, versionId: row.id };
        const opened = await openVersion(row.contentKeyEnvelope!, (await now(id)).key, context);
        return buffer(opened.contentKey).equals(buffer(past.contentKey));
    }
    /* Somebody new the folder is shared with to edit, in a browser of theirs, once its keys have changed. */
    async function guest(
        id: string,
        {
            knowsOwner = true,
            role = 'editor',
            alone = false,
            ...more
        }: Partial<DriveApi> & {
            knowsOwner?: boolean;
            role?: 'viewer' | 'editor';
            /* The file itself is shared with them, not the folder it is in. */
            alone?: boolean;
        } = {},
    ) {
        const account = await createTestAccount();
        const { userId } = account;
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const mine = await createIdentity(secret, userId);
        await createTestIdentity(userId, { signingPublicKey: bytes(mine.signingPublicKey) });
        await holdOwnWorkspace(account);
        const ws = owner.workspaceId;
        const { client: owners } = await listed(id, undefined, {
            share: (_: string, node: string, input: Parameters<typeof server.shareNode>[3]) =>
                server.shareNode(owner.userId, ws, node, input),
        } as Partial<DriveApi>);
        const { keyVersion, encryptionPublicKey, kem } = mine;
        const { folder, children } = await owners.listFolder(shared.id);
        await owners.share(
            alone ? children.find((child) => child.id === id)! : folder,
            { userId, keyVersion, encryptionPublicKey, kemPublicKey: kem.publicKey },
            role,
        );

        const own = await createWorkspaceGrant(secret, userId, account.workspaceId, 1);
        const sent: server.RestoreVersionWire[] = [];
        const api = {
            workspace: async () => ({ ...(await server.getWorkspace(userId)), grant: own }),
            allocateEpochs: (of: string, count: number) => server.allocateEpochs(userId, of, count),
            createRoot: (of: string, root: Parameters<typeof server.createRoot>[2]) =>
                server.createRoot(userId, of, root),
            sharedWithMe: () => server.listSharedWithMe(userId),
            children: (of: string, folder: string, after?: string) =>
                server.listChildren(userId, of, folder, after),
            history: (of: string, node: string, after?: string, once?: boolean) =>
                server.listHistory(userId, of, node, after, setting.on, once),
            restoreVersions: async (of: string, files: server.RestoreVersionWire[]) => {
                sent.push(...files);
                return server.restoreVersions(userId, of, files);
            },
            restoreVersion: (of: string, versionId: string) =>
                server.restoreVersion(userId, of, versionId),
            ...more,
        } as unknown as DriveApi;
        const call = await unlocked(account, secret, mine, own);
        const { signingPublicKey } = identity;
        const client = createDriveClient(call as unknown as Rpc, api, {
            trustGranters: async (asked) =>
                asked.map(() => ({
                    keys: {
                        keyVersion: 1,
                        signingPublicKey,
                        mlDsaPublicKey: identity.mlDsa.publicKey,
                    },
                })),
            signers: async () => ({
                [editor.userId]: { current: editorsKey(), retired: [] },
                ...(knowsOwner
                    ? { [owner.userId]: { current: signingPublicKey, retired: [] } }
                    : {}),
            }),
        });
        await client.open(userId);
        await client.mountShares();
        const row = async () =>
            alone
                ? (await client.mountShares(true)).find(({ node }) => node.id === id)!.node
                : (await client.listFolder(shared.id)).children.find((child) => child.id === id)!;
        return { client, row, sent, userId };
    }
    /* The owner's browser, opened afterwards, with the file as its folder lists it. `first`: before a restore is taken. */
    async function listed(
        id: string,
        first: () => Promise<unknown> = async () => {},
        more: Partial<DriveApi> = {},
        /* The keys of the people who wrote here, asked for each check. */
        signers: () => Promise<DriveSigners> = async () => ({
            [editor.userId]: { current: editorsKey(), retired: [] },
        }),
    ) {
        const { userId, workspaceId } = owner;
        const sent: string[] = [];
        const api = {
            workspace: async () => ({ ...(await server.getWorkspace(userId)), grant }),
            children: (_: string, folder: string, after?: string) =>
                server.listChildren(userId, workspaceId, folder, after),
            history: (_: string, node: string, after?: string, once?: boolean) =>
                server.listHistory(userId, workspaceId, node, after, setting.on, once),
            restoreVersions: async (_: string, files: server.RestoreVersionWire[]) => {
                if (!sent.length) await first();
                sent.push(...files.map((file) => file.fromVersionId));
                return server.restoreVersions(userId, workspaceId, files);
            },
            restoreVersion: (_: string, versionId: string) =>
                server.restoreVersion(userId, workspaceId, versionId),
            ...more,
        } as unknown as DriveApi;
        const client = createDriveClient((await unlocked()) as unknown as Rpc, api, { signers });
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

    test('are checked anew in a page of the list once the list they are on is another, though they are the same', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        await changeKeys();
        const { client, row } = await listed(file.id);
        const read = async () => {
            const page = await client.versionsPage(await row());
            const version = page.versions.find(({ id }) => id === past.id)!;
            const says = (await client.checkVersions(page)).get(past.id)!.integrity;
            return { ...version, says };
        };
        const before = await read();
        expect(before.says).toBe('verified');
        expect((await read()).checkedOf).toBe(before.checkedOf);
        await db.execute(
            `update drive_history_keys set signature = decode(repeat('5a', 64), 'hex') where node_id = '${file.id}'`,
        );
        const after = await read();
        expect(after.signature).toBe(before.signature);
        expect(after.says).toBe('unchecked');
        // What was said of it before isn't said of this.
        expect(after.checkedOf).not.toBe(before.checkedOf);
    });

    test('are on their list on every page, though it comes once, and again when it changed meanwhile', async () => {
        const file = await theirs.file(await now(shared.id));
        for (let i = 0; i < 52; i++) await older(theirs, file, editor.userId);
        await changeKeys();
        const { workspaceId, userId } = owner;
        const served: (number | null)[] = [];
        let between = async () => {};
        const { client, row } = await listed(file.id, undefined, {
            history: async (_, node, after, once) => {
                const at = after ?? undefined;
                const page = await server.listHistory(userId, workspaceId, node, at, true, once);
                served.push(
                    ...page.pastKeys.map(({ listed: list }) =>
                        list === null ? null : bytes(list).length,
                    ),
                );
                if (!after) await between();
                return page;
            },
        });
        const past = async () =>
            (await client.versions(await row()))
                .filter((version) => !version.current)
                .map((version) => version.integrity);
        expect(await past()).toEqual(Array(52).fill('verified'));
        expect(served).toEqual([52 * 32, null]);

        // On the first page nobody signed it, and by the next one it is as it was.
        const signed = async (signature: Uint8Array) =>
            db.execute(
                `update drive_history_keys set signature = decode('${Buffer.from(signature).toString('hex')}', 'hex') where node_id = '${file.id}'`,
            );
        const [entry] = await entriesOf(file.id);
        await signed(garbage(64));
        between = () => signed(entry!.signature).then(() => {});
        served.length = 0;
        expect(await past()).toEqual([
            ...Array(50).fill('unchecked'),
            ...Array(2).fill('verified'),
        ]);
        expect(served).toEqual([52 * 32, null, 52 * 32]);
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
        const { node: after } = await client.restoreVersion(before, past.id);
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

    test('aren’t restored while who wrote one in version 2 can’t be told, unless it is off its key’s list', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        // As written in version 2 by keys nothing here says are theirs.
        const signed = async () => {
            const signature = packRecordSignature({
                form: 'written',
                writer: 'account',
                version: 1,
                linkId: null,
                originVersion: null,
                held: false,
                signature: randomBytes(64),
            });
            const hex = Buffer.from(signature).toString('hex');
            await db.execute(
                `update file_versions set signature = decode('${hex}', 'hex') where id = '${past.id}'`,
            );
        };
        await signed();
        await changeKeys();
        const { client, row } = await listed(file.id);
        const was = await rowOf(file.id);
        const shown = async () =>
            (await client.versions(await row())).find(({ id }) => id === past.id)!;
        expect(await shown()).toMatchObject({ integrity: 'unchecked', listed: 'listed' });
        await expect(client.restoreVersion(await row(), past.id)).rejects.toThrow(RECORD_UNSURE);
        // Nor for somebody who doesn't know them, for whom the check would say so: its half isn't there.
        const other = await listed(file.id, undefined, undefined, async () => ({}));
        const theirRow = await other.row();
        await expect(other.client.restoreVersion(theirRow, past.id)).rejects.toThrow(RECORD_UNSURE);
        expect(await rowOf(file.id)).toEqual(was);
        // Nor is the look at that list made in a session that is over: only a missing half is a reason for it.
        const halves = vi.fn(async () => {
            left.client.close();
            await left.client.open(owner.userId);
            return { batches: [], records: [] };
        });
        const left = await listed(file.id, undefined, { signatureHalves: halves });
        const leftRow = await left.row();
        await expect(left.client.restoreVersion(leftRow, past.id)).rejects.toThrow('locked');
        expect(halves).toHaveBeenCalledTimes(1);
        // Another record in its place than the key was closed with: that much is known, whoever wrote it.
        await signed();
        expect(await shown()).toMatchObject({ integrity: 'unchecked', listed: 'unlisted' });
        const { node: after } = await client.restoreVersion(await row(), past.id);
        expect(after.currentVersion!.id).not.toBe(past.id);
        expect((await row()).integrity).toMatchObject({ version: 'resealed' });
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
        const { node: after } = await client.restoreVersion(await row(), past.id);
        expect(after.currentVersion!.id).toBe(past.id);
        expect(after.content?.plaintextSize).toBe(10);
        // The one it took the place of is an earlier version now, and none was added.
        const all = await versionsOf(file.id);
        expect(new Set(all.map(({ id }) => id))).toEqual(new Set([past.id, was.currentVersionId]));
        expect(all).toHaveLength(2);
    });

    test('are restored by somebody the folder is shared with, who is served no change number', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        await changeKeys();
        const { client, row, userId } = await guest(file.id);
        const before = await row();
        expect(before.changeSeq).toBeNull();
        const { node: after } = await client.restoreVersion(before, past.id);
        expect(after.currentVersion!.id).not.toBe(past.id);
        expect(await opensAs(file.id, past)).toBe(true);
        const { client: owners, row: theirRow } = await listed(file.id);
        const versions = await owners.versions(await theirRow());
        expect(versions[0]!.signer?.id).toBe(userId);
    });

    test('are restored by somebody the file is shared with by itself, who has no folder’s key', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        await changeKeys();
        const { client, row } = await guest(file.id, { alone: true });
        const { node: after } = await client.restoreVersion(await row(), past.id);
        expect(after.currentVersion!.id).not.toBe(past.id);
        expect(await opensAs(file.id, past)).toBe(true);
    });

    test('are not restored by them under a key the file lost meanwhile, at the same epoch', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        let was: unknown;
        const { client, row, userId } = await guest(file.id, {
            restoreVersions: async (of, files) => {
                if (!was) {
                    const into = await now(shared.id);
                    await theirs.move(file, into, editor.userId, { key: generateKey() });
                    was = [await rowOf(file.id), await versionsOf(file.id)];
                }
                return server.restoreVersions(userId, of, files as server.RestoreVersionWire[]);
            },
        });
        const before = await row();
        await expect(client.restoreVersion(before, past.id)).rejects.toThrow();
        expect((await rowOf(file.id)).keyEpoch).toBe(before.keyEpoch);
        expect([await rowOf(file.id), await versionsOf(file.id)]).toEqual(was);
    });

    test('are all told to somebody who may only read, until past keys are on: then what is missing says nothing', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row } = await guest(file.id, { role: 'viewer' });
        const seen = async () => [
            (await client.versions(await row())).length,
            (await client.versionsNow(await row()))?.length ?? null,
        ];
        expect(await seen()).toEqual([1, null]);
        // It isn't there for them, and that isn't what they are told.
        await expect(client.restoreVersion(await row(), past.id)).rejects.toMatchObject({
            code: 'forbidden',
        });
        setting.on = false;
        try {
            expect(await seen()).toEqual([2, 2]);
        } finally {
            setting.on = true;
        }
        const { client: owners, row: theirRow } = await listed(file.id);
        expect(await owners.versionsNow(await theirRow())).toHaveLength(2);
    });

    test('are checked under the key that opened them, also for a row from before it', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row } = await listed(file.id);
        const before = await row();
        await changeKeys();
        // Turned up since: its key is closed, and it isn't on the list.
        const late = await older(theirs, file, editor.userId);
        const after = await row();
        expect(after.keyEpoch).toBeGreaterThan(before.keyEpoch);
        const says = async (of: typeof before) =>
            (await client.versions(of)).map(({ id, integrity, listed }) => [id, integrity, listed]);
        const right = await says(after);
        expect(new Set(right.map(([, , of]) => of)).size).toBeGreaterThan(1);
        expect(await says(before)).toEqual(right);
        expect(right.map(([id]) => id)).toEqual(expect.arrayContaining([past.id, late.id]));
    });

    test('are restored by them over the version they saw, and over no newer one', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        // Saved over as theirs is on its way: the version they saw is all the server can tell it by.
        const { client, row, userId } = await guest(file.id, {
            restoreVersions: async (of, files) => {
                await (await theirs.upload({ onto: file })).finish();
                return server.restoreVersions(userId, of, files as server.RestoreVersionWire[]);
            },
        });
        const before = await row();
        await expect(client.restoreVersion(before, past.id)).rejects.toMatchObject({
            code: 'stale',
        });
        expect(await opensAs(file.id, past).catch(() => false)).toBe(false);
        expect((await rowOf(file.id)).currentVersionId).not.toBe(before.currentVersion!.id);
    });

    test('take the present one’s place for them too where the server keeps no past keys', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row } = await guest(file.id, {
            restoreVersions: async () => {
                throw new DriveApiError('No.', 'unsupported', 501);
            },
        });
        const { node: after } = await client.restoreVersion(await row(), past.id);
        expect(after.currentVersion!.id).toBe(past.id);
        expect(await opensAs(file.id, past)).toBe(true);
    });

    test('are not signed for by somebody who can’t tell whose list they are on', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        await changeKeys();
        const { client, row, sent } = await guest(file.id, { knowsOwner: false });
        const shown = (await client.versions(await row())).find(({ id }) => id === past.id)!;
        expect([shown.content?.plaintextSize, shown.integrity]).toEqual([10, 'unchecked']);
        const was = await rowOf(file.id);
        await expect(client.restoreVersion(await row(), past.id)).rejects.toThrow(RECORD_UNSURE);
        expect([await rowOf(file.id), sent]).toEqual([was, []]);
    });

    test('are restored once who wrote them can be checked, and never marked for a check that didn’t run', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        let loads = true;
        const { client, row, sent } = await listed(file.id, undefined, {}, async () => {
            if (!loads) throw new Error('Failed to fetch');
            return { [editor.userId]: { current: editorsKey(), retired: [] } };
        });
        const before = await row();
        loads = false;
        const was = await rowOf(file.id);
        await expect(client.restoreVersion(before, past.id)).rejects.toThrow(RECORD_UNSURE);
        expect([await rowOf(file.id), sent]).toEqual([was, []]);
        loads = true;
        await client.restoreVersion(before, past.id);
        expect((await row()).integrity).toMatchObject({ version: 'verified' });
    });

    test('never go under a key the file no longer has, though its number is the same', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row } = await listed(file.id);
        const before = await row();
        // The editor gives it another key in place: this browser has the one of before under that number.
        const other = { ...file, key: generateKey() };
        const inside = await now(shared.id);
        const moved = await theirs.move(file, inside, editor.userId, { key: other.key });
        const renamed = await theirs.rename(other, editor.userId, 'plan', undefined, SAVED);
        expect([moved.status, renamed.status]).toEqual(['ok', 'ok']);
        await sealedUnder(theirs, file, other.key);
        expect(await theirs.version(file.id, (await now(file.id)).key)).toBe(1000);

        await client.restoreVersion(before, past.id).catch(() => {});
        // Its own as before, or the earlier one: it opens with the key the file has.
        const size = await theirs.version(file.id, (await now(file.id)).key);
        expect([10, 1000]).toContain(size);
    });

    test('are checked as the file is now, on a device with its row and key of before', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row } = await listed(file.id);
        const before = await row();
        await changeKeys();
        const versions = await client.versions(before);
        const shown = versions.find(({ id }) => id === past.id)!;
        expect([shown.content?.plaintextSize, shown.integrity]).toEqual([10, 'verified']);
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

    test('name the version the restore made, where its answer was lost and somebody saved before the next', async () => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const made: string[] = [];
        const { client, row } = await listed(file.id, undefined, {
            restoreVersions: async (of, files) => {
                const send = () => server.restoreVersions(owner.userId, of, files);
                made.push(files[0]!.versionId);
                await send();
                await (await theirs.upload({ onto: file })).finish();
                return send();
            },
        });
        const before = await row();
        const { node, versionId } = await client.restoreVersion(before, past.id);
        expect([versionId]).toEqual(made);
        expect(node.currentVersion!.id).not.toBe(versionId);
        // So taking it back is held to that one, and their save stays.
        const was = await rowOf(file.id);
        await expect(
            client.restoreVersion(node, before.currentVersion!.id, versionId),
        ).rejects.toMatchObject({ code: 'stale' });
        expect(await rowOf(file.id)).toEqual(was);
    });

    test.each([
        ['bad-signature', 'bad-signature'],
        ['owner-first', 'owner-first'],
        ['frozen', 'frozen'],
    ] as const)('say why one is refused: %s', async (code, reason) => {
        const file = await theirs.file(await now(shared.id));
        const past = await older(theirs, file, editor.userId);
        const { client, row } = await listed(file.id, undefined, {
            restoreVersions: async () => ({
                results: [
                    { id: file.id, status: 'refused', reason, code, message: 'No.' } as never,
                ],
            }),
        });
        await expect(client.restoreVersion(await row(), past.id)).rejects.toMatchObject({
            code,
            message: 'No.',
        });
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
        const { node: after } = await client.restoreVersion(before, past.id);
        expect(sent).toHaveLength(late ? 2 : 1);
        const restored = (await versionsOf(file.id)).find(
            (version) => version.id === after.currentVersion!.id,
        )!;
        const { key } = await now(file.id);
        expect(restored.keyId!.equals(buffer(await historyKeyId(key)))).toBe(true);
    });

    test('are restored once a key change that was halfway through is over', async () => {
        const folder = await theirs.folder(await now(shared.id));
        const file = await theirs.file(folder);
        const past = await older(theirs, file, editor.userId);
        const { userId, workspaceId } = owner;
        const said: string[] = [];
        const { client } = await listed(file.id, undefined, {
            restoreVersions: async (_, files) => {
                // The folder has its new key and the file not yet.
                const halfway = said.length ? null : await change(theirs, folder);
                const above = await halfway?.send(folder, await now(shared.id));
                const answer = await server.restoreVersions(userId, workspaceId, files);
                said.push(
                    ...answer.results.map((each) => ('code' in each ? each.reason : each.status)),
                );
                if (halfway) {
                    await halfway.send(file, above!.now);
                    await halfway.finish();
                }
                return answer;
            },
        });
        await client.listFolder(shared.id);
        const [seen] = (await client.listFolder(folder.id)).children;
        await client.restoreVersion(seen!, past.id);
        expect(said).toEqual(['rotating', 'restored']);
    });
});

/* A version's record as a batch left it: under the name of the key it said. */
async function putRecord(versionId: string, envelope: Buffer) {
    const { rows } = await db.$client.query(
        'select key_id, key_epoch from file_versions where id = $1',
        [versionId],
    );
    await db.$client.query('update file_versions set content_key_envelope = $1 where id = $2', [
        envelope,
        versionId,
    ]);
    await db.$client.query('update file_versions set key_id = $1, key_epoch = $2 where id = $3', [
        rows[0].key_id,
        rows[0].key_epoch,
        versionId,
    ]);
}
/* The family's stored files, by the addresses the server gives; what was read of them. */
function stubStore(f: Awaited<ReturnType<typeof family>>) {
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: { Range: string } }) => {
        const key = url.slice('https://store.test/'.length);
        reads.push(key);
        const [from, to] = init.headers.Range.replace('bytes=', '').split('-').map(Number);
        return new Response(Buffer.from(f.stored.get(key)!.subarray(from, to! + 1)), {
            status: 206,
        });
    });
    return reads;
}

describe('a manager’s browser, after a member’s key change of a file with past keys', () => {
    /* A file with a past key a manager's change closed, and one a member's did. What `spoil` does is of that change. */
    async function walked(
        spoil: (
            id: string,
            f: Awaited<ReturnType<typeof family>>,
        ) => Promise<unknown> = async () => {},
    ) {
        const f = await family();
        const plans = await f.folder(f.top, 'Plans');
        const made = await f.file(plans, 'Will');
        const { id } = made;
        const reads = stubStore(f);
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
        await spoil(id, f);
        const { client, requests, hooks } = await f.browser(await f.device(), { pastKeys: true });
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
        /* The file itself opens for a device that never saw any of it. */
        const opensNow = async () =>
            buffer(await f.contentKeyOf(id, (await rowOf(id)).currentVersionId!)).equals(
                buffer(made.contentKey),
            );
        return { f, client, hooks, settle, whole, waits, requests, change, reads, opensNow };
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

    test('and whose repair the server doesn’t take ends the change without it, and puts it right later', async () => {
        const { f, client, hooks, settle, whole, waits } = await walked((id) =>
            db.execute(
                `update drive_history_keys set key_envelope = decode(repeat('5a', 168), 'hex') where node_id = '${id}'`,
            ),
        );
        let refused = 0;
        hooks.answered = (operation, answer) => {
            if (operation !== 'driveRotateNodes') return answer;
            const { nodes, ...rest } = answer as CryptoResults['driveRotateNodes'];
            return {
                ...rest,
                nodes: nodes.map((node) => {
                    if (node.error !== undefined || !node.pastFromReplaced) return node;
                    refused++;
                    // One entry short, as where another change gave the file one more meanwhile.
                    return {
                        ...node,
                        ring: { ...node.ring!, entries: node.ring!.entries.slice(1) },
                    };
                }),
            };
        };
        await client.settleReplaced(f.ws, { changeKeys: client.changeKeptKeys });
        expect(refused).toBe(1);
        expect(await f.running()).toBeNull();
        expect(await waits()).not.toEqual([0, 0, 0]);
        hooks.answered = (_, answer) => answer;
        await settle();
        await whole();
        expect(await waits()).toEqual([0, 0, 0]);
    });

    test('puts right a past key beside a present record that only the stored file can judge', async () => {
        const { settle, whole, waits, requests, reads, opensNow } = await walked(async (id, f) => {
            await db.execute(
                `update drive_history_keys set key_envelope = decode(repeat('5a', 168), 'hex') where node_id = '${id}'`,
            );
            const { currentVersionId } = await rowOf(id);
            const record = await f.wrongRecord(id, await f.keyOf(id), currentVersionId!);
            await putRecord(currentVersionId!, record);
        });
        expect(await opensNow()).toBe(false);
        await settle();
        expect(reads.length).toBeGreaterThan(0);
        expect(requests.filter(({ what }) => what === 'start')).toHaveLength(1);
        expect(await opensNow()).toBe(true);
        await whole();
        expect(await waits()).toEqual([0, 0, 0]);
    });
});

describe('a version a member’s key change sealed again, saved over since', () => {
    type Kit = Awaited<ReturnType<typeof family>>;
    /* It is saved over between two changes by a member, or after one only (`once`). */
    async function savedOver({
        spoil = async () => null,
        later = async () => {},
        once = false,
        alone = false,
    }: {
        /* What the first change left of its record. */
        spoil?: (id: string, f: Kit) => Promise<Buffer | null>;
        /* What the last one left of the file. `before`: the key it had at first. */
        later?: (id: string, f: Kit, before: Uint8Array, versionId: string) => Promise<unknown>;
        once?: boolean;
        /* No other earlier version is under its key. */
        alone?: boolean;
    } = {}) {
        const f = await family();
        const plans = await f.folder(f.top, 'Plans');
        const first = await f.file(plans, 'Will');
        stubStore(f);
        const { id } = first;
        const before = await f.keyOf(id);
        const drives = driveOf(f.ws, f.manager.userId);
        const now = async (): Promise<Item> => ({
            id,
            key: await f.keyOf(id),
            epoch: (await rowOf(id)).keyEpoch,
        });
        const may = (roles: Parameters<typeof setTestMember>[0]['roles']) =>
            setTestMember({ groupId: f.groupId, userId: f.manager.userId, state: 'active', roles });
        const byMember = async () => {
            await server.startRotation(f.manager.userId, f.ws, plans.id);
            await may([]);
            const { client } = await f.browser(await f.device(), { pastKeys: true });
            await client.walkRotation((await f.running())!);
            expect(await f.running()).toBeNull();
            await may(['billing', 'guardian', 'members']);
        };
        await byMember();
        const record = await spoil(id, f);
        if (record) await putRecord(first.versionId, record);
        await f.file(plans, 'Will', { onto: first });
        // Another earlier version, under the same key.
        const beside = alone ? null : await older(drives, await now(), f.member.userId);
        if (!once) await byMember();
        await later(id, f, before, first.versionId);
        const { client, requests } = await f.browser(await f.device(), { pastKeys: true });
        await client.listFolder(f.top.id);
        const settle = () =>
            client.settleReplaced(f.ws, { changeKeys: client.changeKeptKeys }).then(() => {});
        /* The earlier version, as the versions list of a new device has it. */
        const shown = async () => {
            const reader = await f.browser(await f.device(), { pastKeys: true });
            const { children } = await reader.client.listFolder(plans.id);
            const versions = await reader.client.versions(children.find((row) => row.id === id)!);
            const found = versions.find((version) => version.id === first.versionId)!;
            return [found.content?.plaintextSize ?? null, found.integrity];
        };
        const starts = () => requests.filter(({ what }) => what === 'start').length;
        /* The other one opens by what the server has, and is on its key's list. */
        const besideListed = async () => {
            const read = await readsPast(drives, await now(), beside!, f.publicKey);
            return buffer(read.contentKey).equals(buffer(beside!.contentKey)) && read.listed;
        };
        return { settle, shown, starts, parts: () => partsOf(id), first, besideListed };
    }

    test('is compared under the key it is under, and let go of without a key change', async () => {
        const { settle, shown, starts, parts, first } = await savedOver();
        expect((await parts()).some(({ versionId }) => versionId === first.versionId)).toBe(true);
        await settle();
        expect([await parts(), starts()]).toEqual([[], 0]);
        expect(await shown()).toEqual([first.size, 'verified']);
    });

    test('gets its key’s name back where a batch said it couldn’t open it, and its record stays as it is', async () => {
        const { settle, shown, starts, parts, first } = await savedOver({
            later: (id) =>
                db.execute(
                    `update file_versions set key_id = null, key_epoch = null, unopened = true, key_id_waits = true
                     where node_id = '${id}' and superseded_at is not null`,
                ),
        });
        const record = async () =>
            (await versionsOf(first.id)).find(({ id }) => id === first.versionId)!
                .contentKeyEnvelope;
        const was = await record();
        for (let pass = 0; pass < 3; pass++) await settle();
        expect([await parts(), starts()]).toEqual([[], 1]);
        expect(await record()).toEqual(was);
        expect(await shown()).toEqual([first.size, 'verified']);
    });

    test.each([
        [
            'opens with nothing',
            // As a batch leaves one that it says it couldn't open.
            async (id: string) => {
                await db.execute(
                    `update file_versions set unopened = true where node_id = '${id}'`,
                );
                return garbage(84);
            },
        ],
        [
            'says something else',
            async (id: string, f: Awaited<ReturnType<typeof family>>) =>
                f.wrongRecord(id, await f.keyOf(id)),
        ],
    ])('comes back where its record %s, once', async (_, spoil) => {
        const { settle, shown, starts, parts, first, besideListed } = await savedOver({ spoil });
        expect(await shown()).not.toEqual([first.size, 'verified']);
        for (let pass = 0; pass < 3; pass++) await settle();
        expect([await parts(), starts()]).toEqual([[], 1]);
        expect(await shown()).toEqual([first.size, 'verified']);
        expect(await besideListed()).toBe(true);
    });

    test('goes back from under the key the file has, and that key’s list has only the other', async () => {
        const { settle, shown, parts, first, besideListed } = await savedOver({
            spoil: async (id, f) => f.wrongRecord(id, await f.keyOf(id)),
            once: true,
        });
        for (let pass = 0; pass < 3; pass++) await settle();
        expect(await parts()).toEqual([]);
        expect(await shown()).toEqual([first.size, 'verified']);
        expect(await besideListed()).toBe(true);
    });

    test('goes back also where nothing else is under its key', async () => {
        const { settle, shown, starts, parts, first } = await savedOver({
            spoil: async (id, f) => f.wrongRecord(id, await f.keyOf(id)),
            once: true,
            alone: true,
        });
        for (let pass = 0; pass < 3; pass++) await settle();
        expect([await parts(), starts()]).toEqual([[], 1]);
        expect(await shown()).toEqual([first.size, 'verified']);
    });

    test('and its past key both wrong: the version first, then the key, and it ends there', async () => {
        const { settle, shown, starts, parts, first, besideListed } = await savedOver({
            spoil: async (id, f) => f.wrongRecord(id, await f.keyOf(id)),
            later: (id) =>
                db.execute(
                    `update drive_history_keys set signature = decode(repeat('5a', 64), 'hex') where node_id = '${id}'`,
                ),
        });
        expect(await besideListed().catch(() => false)).toBe(false);
        for (let pass = 0; pass < 4; pass++) await settle();
        expect(await parts()).toEqual([]);
        expect(await shown()).toEqual([first.size, 'verified']);
        expect(await besideListed()).toBe(true);
        const done = starts();
        expect(done).toBeLessThanOrEqual(2);
        await settle();
        expect(starts()).toBe(done);
    });

    test('stays as it is where it is the one that opens the stored file, and what was kept isn’t', async () => {
        const { settle, shown, starts, parts, first } = await savedOver({
            // As a server would have it that keeps a record of somebody's who had the key and has left.
            later: async (id, f, before, versionId) => {
                await db.$client.query(
                    'update drive_replaced_parts set envelope = $1 where version_id = $2',
                    [await f.wrongRecord(id, before, versionId), versionId],
                );
            },
        });
        for (let pass = 0; pass < 3; pass++) await settle();
        expect([await parts(), starts()]).toEqual([[], 0]);
        expect(await shown()).toEqual([first.size, 'verified']);
    });
});
