import { randomBytes } from 'node:crypto';
import type { FamilyListEntry } from '@hushos/crypto/family-shares';
import { db } from '@hushos/db';
import { RotationWaitsError } from '@hushos/drive/client';
import * as groups from '@hushos/groups/server';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { activeEntry } from '@/lib/groups/kept-removals';
import { removeMember, runDue } from '@/lib/groups/removal';
import { syncGroup } from '@/lib/groups/sync';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';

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

describe('a share ended while its list could not be written', () => {
    test('is taken off later, and the very same one its maker shares again since is carried by the next key change', async () => {
        const { f, a, m, three, ws } = await shared();
        const share = async () =>
            m.client.share(await nodeOn(m, three.id), contact(f.dave), 'viewer');
        expect((await share()).listed).toBe(true);
        const onThree = async () =>
            (await listOf(f.a, ws)).entries.filter((at) => at.nodeId === three.id);
        const [before] = await onThree();
        const put = f.a.driveApi.putDocument.bind(f.a.driveApi);
        f.a.driveApi.putDocument = async () => {
            throw new Error('offline');
        };
        const [served] = (await f.a.driveApi.nodeShares(ws, three.id)).shares;
        expect(await a.client.revokeShare(await nodeOn(a, three.id), served!)).toEqual({
            listed: false,
        });
        f.a.driveApi.putDocument = put;
        expect(await sharesOf(f.a, ws, three.id)).toBe(0);
        expect((await share()).listed).toBe(true);
        expect(await a.client.retryFamilyRemovals(ws)).toBe(0);
        const after = await onThree();
        // The same record, at the version it was listed at again.
        expect(after).toEqual([{ ...before!, addedAt: expect.any(Number) }]);
        expect(after[0]!.addedAt!).toBeGreaterThan(before!.addedAt!);
        expect(await a.client.rekeyItem(ws, three.id)).toBe('rekeyed');
        expect(await sharesOf(f.a, ws, three.id)).toBe(1);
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
