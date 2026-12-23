import { randomBytes, createHash } from 'node:crypto';
import type { GroupRole } from '@hushos/crypto';
import type { FamilyListEntry, FamilySharesMark } from '@hushos/crypto/family-shares';
import { db, groupsRepository } from '@hushos/db';
import { DriveApiError, type DriveApi } from '@hushos/drive/api';
import {
    createDriveClient,
    RotationWaitsError,
    type FamilyCarried,
    type FamilyKeyChange,
    type FamilyPair,
    type FamilySharing,
    type Rpc,
} from '@hushos/drive/client';
import * as drive from '@hushos/drive/server';
import * as groups from '@hushos/groups/server';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    resetDatabase,
    storeTestIdentity,
} from '../../../../../packages/db/test/helpers';
import { GroupApiError, type GroupsApi } from '@/lib/groups/api';
import type { GroupContext } from '@/lib/groups/context';
import { familyGuardOf } from '@/lib/groups/context';
import { joinStatus } from '@/lib/groups/join';
import { createFamily, stageChange } from '@/lib/groups/outbox';
import { activeEntry } from '@/lib/groups/kept-removals';
import { removeMember, runDue } from '@/lib/groups/removal';
import { createRotationSource } from '@/lib/groups/rotations';
import { createMemoryGroupStore } from '@/lib/groups/store';
import { syncGroup } from '@/lib/groups/sync';
import { account, pinOf } from '@/lib/groups/worker-testkit';
import { groupWriters } from '@/lib/groups/writers';
import { liveOf, mergeMarks, movedMark } from '@/lib/families/family-sharing';
import { createMemoryFamilyGuard } from '@/lib/trust/contact-guard';

/*
 * Read when the domain loads, as packages/groups/test/setup.ts sets them: nothing here reaches
 * Polar, a mail server or the store, whose settings any well-formed values satisfy.
 */
vi.hoisted(() => {
    process.env.STORAGE_ENDPOINT ??= 'http://store.test';
    process.env.STORAGE_BUCKET ??= 'hushos-test';
    process.env.STORAGE_ACCESS_KEY_ID ??= 'test';
    process.env.STORAGE_SECRET_ACCESS_KEY ??= 'test';
    process.env.APP_ORIGIN ??= 'http://localhost:5173';
    process.env.EMAIL_FROM ??= 'HushOS <hushos@hushos.test>';
    process.env.BILLING_PROVIDER = 'none';
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.POLAR_WEBHOOK_SECRET;
    process.env.EMAIL_ADAPTER = 'log';
});
beforeEach(resetDatabase);
afterAll(closeDatabase);

/* A route's answer as a client reads it: plain JSON, and a refusal as the client's own error. */
const asGroup = <T extends (...args: never[]) => Promise<unknown>>(call: T) =>
    (async (...args: never[]) => {
        try {
            return JSON.parse(JSON.stringify((await call(...args)) ?? null));
        } catch (error) {
            if (error instanceof groups.GroupError)
                throw new GroupApiError(error.message, error.status, error.code, error.data);
            throw error;
        }
    }) as unknown as T;
const asDrive = <T extends (...args: never[]) => Promise<unknown>>(call: T) =>
    (async (...args: never[]) => {
        try {
            return JSON.parse(JSON.stringify((await call(...args)) ?? null));
        } catch (error) {
            if (error instanceof drive.DriveError)
                throw new DriveApiError(error.message, error.code, error.status, error.data);
            throw error;
        }
    }) as unknown as T;

async function person() {
    const stored = await createTestAccount();
    const keys = await account(stored.userId);
    await storeTestIdentity(stored.userId, keys.served);
    return { ...keys, email: stored.email };
}
type Person = Awaited<ReturnType<typeof person>>;

/* One device of `who`: its own crypto worker, its own mark of the folder's list, the real server. */
async function deviceOf(who: Person, pins: Person[]) {
    const me = who.userId;
    const opened = await who.device();
    if (pins.length) {
        const { settings, version } = await opened.settings.read();
        const contacts = Object.fromEntries(
            await Promise.all(pins.map(async (p) => [p.userId, await pinOf(p)] as const)),
        );
        await opened.settings.write(version, { ...settings, contacts });
    }
    const groupsApi = {
        createGroup: asGroup((body: never) => groups.createGroup(me, body)),
        listGroups: asGroup(() => groups.listGroups(me).then((list) => list)),
        group: asGroup((id: string) => groups.getGroup(me, id)),
        rosters: asGroup((id: string, after: number) =>
            groups.getRosters(me, id, after > 0 ? { after } : {}),
        ),
        identities: asGroup((id: string, after: string | null) =>
            groups.getIdentities(me, id, after),
        ),
        postRoster: asGroup((id: string, call: never) => groups.postRoster(me, id, call)),
        keySeal: asGroup((id: string) => groups.getKeySeal(me, id)),
        admit: asGroup((id: string, user: string, call: never) => groups.admit(me, id, user, call)),
        patchMember: asGroup((id: string, user: string, call: never) =>
            groups.patchMember(me, id, user, call),
        ),
        removeMember: asGroup((id: string, user: string, call: never) =>
            groups.removeMember(me, id, user, call),
        ),
        familyShares: asGroup((id: string) => groups.familyShares(me, id)),
        removalPreview: asGroup((id: string, user: string) => groups.removalPreview(me, id, user)),
        hold: asGroup((id: string, user: string) => groups.hold(me, id, user)),
        spaces: asGroup(() => groups.spaces(me).then((spaces) => ({ spaces }))),
        putSelfGrant: asGroup((id: string, ws: string, grant: never) =>
            groups.putSelfGrant(me, id, ws, { grant } as never),
        ),
        areaRoot: asGroup((id: string, ws: string) => groups.areaRoot(me, id, ws)),
        rotateArea: asGroup((id: string, ws: string, call: never) =>
            groups.rotateArea(me, id, ws, call),
        ),
    } as unknown as GroupsApi;
    const driveApi = {
        capabilities: async () => drive.capabilities(),
        allocateEpochs: asDrive((ws: string, count: number) => drive.allocateEpochs(me, ws, count)),
        children: asDrive((ws: string, id: string, query: never) =>
            drive.listChildren(me, ws, id, query),
        ),
        createFolders: asDrive((ws: string, folders: never) =>
            drive.createFolders(me, ws, folders),
        ),
        share: asDrive((ws: string, id: string, input: never) =>
            drive.shareNode(me, ws, id, input),
        ),
        nodeShares: asDrive((ws: string, id: string) => drive.listNodeShares(me, ws, id)),
        revokeShare: asDrive((ws: string, id: string) => drive.revokeShare(me, ws, id)),
        changes: asDrive((ws: string, since: number, limit?: number) =>
            drive.changes(me, ws, since, limit),
        ),
        document: asDrive((ws: string, kind: string) => drive.workspaceDocument(me, ws, kind)),
        putDocument: asDrive((ws: string, kind: string, input: never) =>
            drive.putWorkspaceDocument(me, ws, kind, input),
        ),
        startRotation: asDrive((ws: string, id: string) => drive.startRotation(me, ws, id)),
        rotationWork: asDrive((ws: string, id: string, after?: string | null) =>
            drive.rotationWork(me, ws, id, after),
        ),
        rotateNodes: asDrive((ws: string, id: string, nodes: never) =>
            drive.rotateNodes(me, ws, id, nodes),
        ),
        rotationItems: asDrive((ws: string, id: string, items: string[]) =>
            drive.rotationItems(me, ws, id, items),
        ),
        lookAt: asDrive((ws: string, ask: never) => drive.lookAt(me, ws, ask)),
        freezeNodes: asDrive((ws: string, id: string, nodes: never) =>
            drive.freezeNodes(me, ws, id, nodes),
        ),
        rekeysDue: asDrive((ws: string) => drive.rekeysDue(me, ws)),
        trashListing: async () => ({ items: [] }),
        kept: asDrive((ws: string, ask: never) => drive.kept(me, ws, ask)),
        replaced: asDrive((ws: string, ask: never) => drive.replaced(me, ws, ask)),
        confirmReplaced: asDrive((ws: string, items: never) =>
            drive.confirmReplaced(me, ws, items),
        ),
    } as unknown as DriveApi;
    const guard = createMemoryFamilyGuard();
    const marks = new Map<string, FamilySharesMark>();
    const pending = new Map<string, FamilyPair[]>();
    const carried: FamilyCarried[] = [];
    const changes: FamilyKeyChange[] = [];
    const ending: FamilyPair[][] = [];
    let groupId = '';
    const rosters = async () =>
        (await groupsApi.rosters(groupId, 0)).rosters.map((at) => at.statement);
    // As the web's familySharing gives them (lib/families/family-sharing.ts): a mark moved by an edit
    // or a walk counts nothing more as seen, one seen whole does.
    const familyShares: FamilySharing = {
        rosters,
        readMark: (ws) => marks.get(ws) ?? null,
        writeMark: (ws, mark, seen) => {
            const stored = marks.get(ws) ?? null;
            const moved = mergeMarks(stored, movedMark(stored, mark))!;
            marks.set(
                ws,
                seen ? mergeMarks(moved, { ...mark, seen: mark.seen.slice(-1) })! : moved,
            );
        },
        readPending: (ws) => pending.get(ws) ?? [],
        writePending: (ws, pairs) => void pending.set(ws, pairs),
        onCarried: (change) => {
            changes.push(change);
            const total: FamilyCarried = { carried: 0, ended: 0, fromRemoved: 0 };
            for (const item of change.items.values()) {
                total.carried += item.carried;
                total.ended += item.ended;
                total.fromRemoved += item.fromRemoved;
                if (item.listUnchecked) total.listUnchecked = true;
            }
            carried.push(total);
        },
        live: async (ws) => liveOf(await groupsApi.familyShares(groupId), ws),
        onRepaired: (_ws, pairs) => void ending.push(pairs),
    };
    const writers = () => groupWriters(ctx, groupId, {});
    let client: ReturnType<typeof createDriveClient> | undefined;
    // The roster calls' rotations as the web reads them (lib/families/spaces.ts), its walks by this client.
    const rotations = createRotationSource({
        areaRoot: (id, ws) => groupsApi.areaRoot(id, ws),
        allocateEpochs: (ws, count) => driveApi.allocateEpochs(ws, count),
        document: (ws, kind) => driveApi.document(ws, kind),
        writers,
        walk: async (_groupId, run) => {
            await client!.walkRotation(run, undefined, { endUnvouched: run.endUnvouched });
        },
        familyShares: {
            rosters,
            readMark: (ws) => familyShares.readMark(ws),
            settle: async (ws) => client?.settleFamilyList(ws),
        },
    });
    const ctx: GroupContext = {
        userId: me,
        api: groupsApi,
        rpc: opened.call as GroupContext['rpc'],
        store: createMemoryGroupStore(),
        settings: opened.settings,
        guard: familyGuardOf(() => guard, me),
        lock: (_id, work) => work(),
        sleep: async () => {},
        now: () => new Date(),
        identities: async () => ({ identity: who.identity, history: [] }),
        forgetFolders: async () => {},
        forgetCopies: async () => {},
        rotations,
    };
    async function open(id: string) {
        groupId = id;
        const synced = await syncGroup(ctx, id);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        const state = synced.areas[0]!;
        if (state.write !== 'writable') throw new Error(`${state.write}: ${state.error}`);
        client = createDriveClient(opened.call as unknown as Rpc, driveApi, {
            view: async () => ({
                workspaceId: state.workspaceId,
                changeSeq: state.view.changeSeq,
                grant: null,
                root: state.view.root as never,
                rotation: state.view.rotation as never,
            }),
            verify: async (ws: string, nodes: unknown) =>
                (
                    await opened.call('groupVerify', {
                        groupId,
                        workspaceId: ws,
                        writers: await writers(),
                        nodes: nodes as never,
                    })
                ).nodes as never,
            signers: async () => [],
            rotationTrust: async () => ({ groupId, staged: null, writers: await writers() }),
            familyShares,
            openIdentity: async () => {},
        } as never);
        await client.open(me);
        return {
            client: client!,
            ws: state.workspaceId,
            rootId: state.view.root!.id,
            state,
            synced,
        };
    }
    return {
        who,
        ctx,
        call: opened.call,
        driveApi,
        marks,
        pending,
        carried,
        changes,
        ending,
        rosters,
        open,
    };
}
type Device = Awaited<ReturnType<typeof deviceOf>>;

/* A family: Alice manages it, Bob and Mallory are in it, Carol and Dave are outside. */
async function family() {
    const [alice, bob, mallory, carol, dave] = [
        await person(),
        await person(),
        await person(),
        await person(),
        await person(),
    ];
    const a = await deviceOf(alice, [bob, mallory]);
    const { groupId, outcome } = await createFamily(a.ctx, 'Lindqvist');
    if (outcome.status !== 'landed') console.log(JSON.stringify(outcome));
    expect(outcome.status).toBe('landed');
    const admit = async (who: Person, roles: GroupRole[] = []) => {
        const token = randomBytes(32).toString('base64url');
        await groupsRepository.createInvitation({
            groupId,
            email: who.email,
            normalizedEmail: who.email,
            tokenHash: createHash('sha256').update(token).digest(),
            roles,
            invitedBy: alice.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        await groups.acceptInvitation(who.userId, token, '203.0.113.7');
        expect(
            await stageChange(a.ctx, groupId, {
                kind: 'admit',
                userId: who.userId,
                served: who.served,
                roles: [],
            }),
        ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    };
    await admit(bob);
    await admit(mallory);
    expect(
        await stageChange(a.ctx, groupId, {
            kind: 'policies',
            policies: { sharing: 'everyone' },
        }),
    ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    const b = await deviceOf(bob, []);
    const m = await deviceOf(mallory, []);
    expect((await joinStatus(b.ctx, groupId)).status).toBe('joined');
    expect((await joinStatus(m.ctx, groupId)).status).toBe('joined');
    return { groupId, a, b, m, carol, dave, alice, bob, mallory };
}

/* Mallory removed on Alice's device, pressed on the member list as it is now. */
async function removeMallory({ a, groupId, mallory }: Awaited<ReturnType<typeof family>>) {
    const synced = await syncGroup(a.ctx, groupId);
    if (synced.status !== 'accepted') throw new Error(synced.status);
    const confirmed = activeEntry(synced.view, mallory.userId)!;
    return removeMember(a.ctx, groupId, { confirmed, family: 'L' });
}

/* A folder inside the family's folder, as `device` makes it. */
async function folderIn(at: Awaited<ReturnType<Device['open']>>, name: string) {
    const { folder } = await at.client.listFolder(at.rootId);
    const [made] = await at.client.createFolderPath(folder, [name]);
    return made!;
}

/*
 * The list as a hostile member's own app writes it: versions of their own on top of nothing anyone
 * saw, each signed under their real keys, the last stored as the server's next document.
 */
async function writeOwnList(device: Device, ws: string, entriesAt: FamilyListEntry[][]) {
    const rosters = await device.rosters();
    let current: unknown = null;
    for (const entries of entriesAt)
        ({ document: current } = await device.call('familySharesSign', {
            workspaceId: ws,
            current: current as never,
            // Their own versions, each over the one before as if stored at its version.
            documentVersion: current ? 1 : null,
            rosters,
            entries,
            mark: null,
        }));
    const { document: served } = await device.driveApi.document(ws, 'family-shares');
    const { envelope, workspaceKeyVersion } = await device.call('driveSealDocument', {
        workspaceId: ws,
        kind: 'family-shares',
        version: (served?.version ?? 0) + 1,
        document: current,
    });
    await device.driveApi.putDocument(ws, 'family-shares', {
        version: served?.version ?? 0,
        envelope,
        keyVersion: workspaceKeyVersion,
    });
}
const listOf = async (device: Device, ws: string) => {
    const { document } = await device.driveApi.document(ws, 'family-shares');
    const opened = await device.call('driveOpenDocument', {
        workspaceId: ws,
        kind: 'family-shares',
        version: document!.version,
        envelope: document!.envelope,
    });
    const checked = await device.call('familySharesCheck', {
        workspaceId: ws,
        document: opened.document,
        documentVersion: opened.version,
        rosters: await device.rosters(),
        mark: null,
    });
    return checked.list!;
};
const contact = (who: Person) => ({
    userId: who.userId,
    keyVersion: who.served.keyVersion,
    encryptionPublicKey: who.served.encryptionPublicKey,
    kemPublicKey: who.served.kemPublicKey,
});

/*
 * A family's folder with two items shared with Carol by Alice, a third left unshared, each device
 * opened and having seen the list as a family check sees it.
 */
async function shared() {
    const f = await family();
    const a = await f.a.open(f.groupId);
    const one = await folderIn(a, 'One');
    const two = await folderIn(a, 'Two');
    const three = await folderIn(a, 'Three');
    const b = await f.b.open(f.groupId);
    const m = await f.m.open(f.groupId);
    expect((await a.client.share(one, contact(f.carol), 'viewer')).listed).toBe(true);
    expect((await a.client.share(two, contact(f.carol), 'viewer')).listed).toBe(true);
    for (const at of [a, b, m]) (await at.client.seenFamilyShares(at.ws)).keep();
    return { f, a, b, m, one, two, three, ws: a.ws };
}
/* The digests the folder's list holds now, as anyone in the family reads it. */
const listed = async (device: Device, ws: string) =>
    (await listOf(device, ws)).entries.map((at) => at.digest).sort();
/* Each item's live shares, as the server lists them. */
const sharesOf = async (device: Device, ws: string, nodeId: string) =>
    (await device.driveApi.nodeShares(ws, nodeId)).shares.length;
/* An item as `device`'s own client lists it: what it shares or ends from. */
async function nodeOn(at: Awaited<ReturnType<Device['open']>>, id: string) {
    const { children } = await at.client.listFolder(at.rootId);
    return children.find((node) => node.id === id)!;
}
/* Walks the key change running in the folder on `device`, from a fresh open. */
async function walk(device: Device, groupId: string, progress?: (done: number) => void) {
    const at = await device.open(groupId);
    const run = at.state.view.rotation;
    if (!run) return 'none';
    await at.client.walkRotation({ nodeId: run.nodeId, targetEpoch: run.targetEpoch }, progress);
    return 'walked';
}

describe('a list of shares that doesn’t follow the one a device saw', () => {
    test('a member’s next version over some other: the manager’s device, stuck there by an earlier release, repairs it and the key change goes on', async () => {
        const { f, m, two, three, ws } = await shared();
        // Mallory shares an item herself, and then lists it only on a version of her own.
        expect(
            (await m.client.share(await nodeOn(m, three.id), contact(f.dave), 'viewer')).listed,
        ).toBe(true);
        const { entries, listVersion } = await listOf(f.m, ws);
        // At the version after the one Alice's device last saw, named after some other.
        await writeOwnList(f.m, ws, [
            ...Array.from({ length: listVersion - 1 }, () => []),
            entries,
        ]);
        // As an earlier release left it: a mark without the document's number, and the item's
        // key change started and stopped there.
        f.a.marks.set(ws, { seen: f.a.marks.get(ws)!.seen });
        await f.a.driveApi.startRotation(ws, two.id);
        expect(await walk(f.a, f.groupId)).toBe('walked');
        // Repaired to what Alice's device saw and the server lists, so every device reads it.
        const ours = (await listOf(f.a, ws)).entries;
        expect(ours.map((at) => at.nodeId).sort()).toEqual(
            entries
                .filter((at) => at.nodeId !== three.id)
                .map((at) => at.nodeId)
                .sort(),
        );
        // Mallory's share, made after Alice's device last looked: left off, and said, by item.
        expect(f.a.ending).toEqual([[{ nodeId: three.id, grantee: f.dave.userId }]]);
        // Bob's device goes on from it, and so do Bob's edits.
        await (await f.b.open(f.groupId)).client.seenFamilyShares(ws);
        // Carol's share of Two was carried by the key change.
        expect(await sharesOf(f.a, ws, two.id)).toBe(1);
    });

    test('another list at the very version everyone saw is repaired, never taken for an older copy', async () => {
        const { f, two, ws } = await shared();
        const { entries, listVersion } = await listOf(f.m, ws);
        await writeOwnList(f.m, ws, [
            ...Array.from({ length: listVersion - 1 }, () => []),
            entries,
        ]);
        expect((await listOf(f.m, ws)).listVersion).toBe(listVersion);
        const a = await f.a.open(f.groupId);
        expect(await a.client.rekeyItem(ws, two.id)).toBe('rekeyed');
        expect(f.a.ending).toEqual([]);
        expect(await sharesOf(f.a, ws, two.id)).toBe(1);
    });

    test('a share made as the list is repaired is on it, and isn’t said to end', async () => {
        const { f, three, ws } = await shared();
        const { entries, listVersion } = await listOf(f.m, ws);
        await writeOwnList(f.m, ws, [...Array.from({ length: listVersion }, () => []), entries]);
        const a = await f.a.open(f.groupId);
        // Live before the list is read, so the repair meets it as one the list doesn't hold.
        expect(
            (await a.client.share(await nodeOn(a, three.id), contact(f.dave), 'viewer')).listed,
        ).toBe(true);
        expect((await listOf(f.a, ws)).entries.some((at) => at.nodeId === three.id)).toBe(true);
        expect(f.a.ending).toEqual([]);
    });

    test('a device that took a list at a version no list could have finishes the key change', async () => {
        const { f, two, ws } = await shared();
        // As an earlier release left it: that list the newest it saw, with what it held.
        const [version, , digest, records] = f.a.marks.get(ws)!.seen.at(-1)!;
        f.a.marks.set(ws, { seen: [[version, 2 ** 52 - 1, digest, records]] });
        const a = await f.a.open(f.groupId);
        expect(await a.client.rekeyItem(ws, two.id)).toBe('rekeyed');
        expect(await sharesOf(f.a, ws, two.id)).toBe(1);
        expect(f.a.ending).toEqual([]);
    });

    test('a share stopped since the device last looked doesn’t come back, though a member lists it again', async () => {
        const { f, m, three, ws } = await shared();
        // Mallory's share of Three: seen by everyone.
        expect(
            (await m.client.share(await nodeOn(m, three.id), contact(f.dave), 'viewer')).listed,
        ).toBe(true);
        (await (await f.a.open(f.groupId)).client.seenFamilyShares(ws)).keep();
        const before = await listed(f.a, ws);
        // She ends it on the server, then lists it again on a version of her own.
        const [share] = (await f.m.driveApi.nodeShares(ws, three.id)).shares;
        await f.m.driveApi.revokeShare(ws, share!.id);
        const { entries, listVersion } = await listOf(f.m, ws);
        await writeOwnList(f.m, ws, [...Array.from({ length: listVersion }, () => []), entries]);
        const a = await f.a.open(f.groupId);
        await a.client.seenFamilyShares(ws);
        const after = await listed(f.a, ws);
        // Everything Alice's device saw but the share the server ended.
        expect(after).toHaveLength(before.length - 1);
        expect((await listOf(f.a, ws)).entries.some((at) => at.nodeId === three.id)).toBe(false);
        // Nothing live was left off, so nothing is said.
        expect(f.a.ending).toEqual([]);
    });

    test('a document stored that opens to nothing is replaced, and the key change goes on', async () => {
        const { f, two, ws } = await shared();
        const { document: served } = await f.m.driveApi.document(ws, 'family-shares');
        const sealed = await f.m.call('driveSealDocument', {
            workspaceId: ws,
            kind: 'family-shares',
            version: served!.version + 1,
            document: null,
        });
        await f.m.driveApi.putDocument(ws, 'family-shares', {
            version: served!.version,
            envelope: sealed.envelope,
            keyVersion: sealed.workspaceKeyVersion,
        });
        const a = await f.a.open(f.groupId);
        expect(await a.client.rekeyItem(ws, two.id)).toBe('rekeyed');
        // Ended, as for any list that doesn't read: said to the manager as such.
        expect(f.a.carried).toEqual([expect.objectContaining({ listUnchecked: true })]);
        expect((await listOf(f.b, ws)).entries).toEqual([]);
    });
});

describe('a member who wrote versions nobody saw, then is removed', () => {
    test('the removal lands; a member’s walk gives new keys to all but the shared items, which wait for the manager’s device', async () => {
        const { f, ws } = await shared();
        const { entries, listVersion } = await listOf(f.m, ws);
        await writeOwnList(f.m, ws, [
            ...Array.from({ length: listVersion + 1 }, () => []),
            entries,
        ]);
        expect(await removeMallory(f)).toEqual({
            status: 'removed',
        });
        // Bob's device: everything it may re-key without the list, then it waits, as nothing failed.
        let done = 0;
        await expect(walk(f.b, f.groupId, (n) => (done = n))).rejects.toThrow(RotationWaitsError);
        expect(done).toBeGreaterThan(0);
        // Alice's device repairs the list and finishes; Carol's shares are carried.
        expect(await walk(f.a, f.groupId)).toBe('walked');
        expect((await f.a.open(f.groupId)).state.view.rotation).toBeNull();
        expect(f.a.carried.at(-1)).toMatchObject({ carried: 2, ended: 0 });
    });

    test('an item set aside keeps its share, so the folder’s key change isn’t told as all there is', async () => {
        const { f, one, two, ws } = await shared();
        expect(await removeMallory(f)).toEqual({
            status: 'removed',
        });
        // One's key opens for nobody any more; a device that never opened One can't know its old one.
        await db.$client.query('update drive_nodes set key_envelope = $1 where id = $2', [
            randomBytes(72),
            one.id,
        ]);
        const fresh = await deviceOf(f.alice, []);
        expect(await walk(fresh, f.groupId)).toBe('walked');
        expect((await fresh.open(f.groupId)).state.view.rotation).toBeNull();
        expect(await sharesOf(f.a, ws, one.id)).toBe(1);
        const change = fresh.changes.at(-1)!;
        expect(change.whole).toBe(false);
        expect(change.items.get(two.id)).toMatchObject({ carried: 1 });
        expect(change.items.has(one.id)).toBe(false);
    });

    test('a removed member’s share kept by a device that never saw the list is told of the item it is on', async () => {
        const { f, m, one, three, ws } = await shared();
        expect(
            (await m.client.share(await nodeOn(m, three.id), contact(f.dave), 'viewer')).listed,
        ).toBe(true);
        (await (await f.a.open(f.groupId)).client.seenFamilyShares(ws)).keep();
        expect(await removeMallory(f)).toEqual({
            status: 'removed',
        });
        // Bob's device is new here: it can't tell whether she listed it before she was removed.
        f.b.marks.delete(ws);
        expect(await walk(f.b, f.groupId)).toBe('walked');
        const { items } = f.b.changes.at(-1)!;
        expect(items.get(three.id)).toEqual({ carried: 1, ended: 0, fromRemoved: 1 });
        expect(items.get(one.id)).toEqual({ carried: 1, ended: 0, fromRemoved: 0 });
    });

    test('the folder’s key change is told whole, with no shares in it and its listing out of reach at first', async () => {
        const f = await family();
        const one = await folderIn(await f.a.open(f.groupId), 'One');
        expect(await removeMallory(f)).toEqual({
            status: 'removed',
        });
        const at = await f.a.open(f.groupId);
        const run = at.state.view.rotation!;
        const children = f.a.driveApi.children.bind(f.a.driveApi);
        let failed = 0;
        f.a.driveApi.children = async (...args) => {
            if (failed++ === 0) throw new Error('offline');
            return children(...args);
        };
        await at.client.walkRotation({ nodeId: run.nodeId, targetEpoch: run.targetEpoch });
        expect(failed).toBeGreaterThan(1);
        const change = f.a.changes.at(-1)!;
        expect(change).toMatchObject({ whole: true, epoch: run.targetEpoch });
        expect(change.items.get(one.id)).toEqual({ carried: 0, ended: 0, fromRemoved: 0 });
    });

    test('with the family’s top folder shared, the removal is never refused over the list', async () => {
        const { f, a, ws } = await shared();
        const { folder } = await a.client.listFolder(a.rootId);
        expect((await a.client.share(folder, contact(f.dave), 'viewer')).listed).toBe(true);
        (await a.client.seenFamilyShares(ws)).keep();
        const { entries, listVersion } = await listOf(f.m, ws);
        await writeOwnList(f.m, ws, [...Array.from({ length: listVersion }, () => []), entries]);
        expect(await removeMallory(f)).toEqual({
            status: 'removed',
        });
        // Repaired before the member list sealed it again: the top folder's share is carried.
        expect(await sharesOf(f.a, ws, folder.id)).toBe(1);
    });
});

describe('a member who shares while the manager’s device is away, then leaves', () => {
    test('the key change after they leave finishes, and what they shared meanwhile ends', async () => {
        const { f, b, one, two } = await shared();
        const { children } = await b.client.listFolder(b.rootId);
        const at = (id: string) => children.find((node) => node.id === id)!;
        expect((await b.client.share(at(one.id), contact(f.dave), 'viewer')).listed).toBe(true);
        expect((await b.client.share(at(two.id), contact(f.dave), 'viewer')).listed).toBe(true);
        await groups.leave(f.bob.userId, f.groupId);
        await f.a.open(f.groupId);
        expect(await runDue(f.a.ctx, f.groupId, { manager: true, areas: [] })).toMatchObject({
            done: ['mark-left'],
        });
        expect(await walk(f.a, f.groupId)).toBe('walked');
        expect((await f.a.open(f.groupId)).state.view.rotation).toBeNull();
        // Carol's two shares stay; Bob's two to Dave, which this device never saw, end.
        expect(f.a.carried.at(-1)).toMatchObject({ carried: 2, ended: 2 });
    });
});
