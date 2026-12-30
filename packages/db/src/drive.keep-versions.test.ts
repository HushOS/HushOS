import { randomUUID } from 'node:crypto';
import { generateKey, sealVersion } from '@hushos/crypto/drive';
import { historyKeyId } from '@hushos/crypto/history';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

/* What this server is set to, which a test changes as it goes. */
const setting = vi.hoisted(() => ({ on: true }));
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return setting.on;
        },
    },
}));

import {
    addLinkInput,
    closeDatabase,
    createTestFamily,
    deleteTestAccount,
    holdOwnWorkspace,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import { buffer, change, older, readsPast } from '../test/history-device';
import {
    ago,
    currentOf,
    earlierOf,
    manyMore,
    restore,
    saveOver,
    setVersion,
    versionRow,
    waited,
} from '../test/keep-versions';
import { account, driveOf, holdKey, type Account, type Item } from '../test/kept-device';
import * as signed from '../test/signed';
import { createAddLink, listAddLinks } from './add-links';
import { clearEarlierVersions, removeEmptied } from './clear-versions';
import { db } from './client';
import * as drive from './drive';
import { MAX_EARLIER_VERSIONS } from './earlier-versions';
import { driveNodes, driveReplacedParts, fileVersions } from './schema';
import * as sent from './sent-files';
import { listUndo } from './undo-link';

/*
 * A file that keeps more than one earlier version (docs/version-history-design.md 1): what a save, a restore and a
 * deletion leave of them, and what the database refuses whoever asks. In a family's folder, so that two people
 * write. What the worker does with them is in clear-versions.test.ts.
 */
let manager: Account;
let member: Account;
let family: ReturnType<typeof driveOf>;
let top: Item;
let file: Item;

beforeEach(async () => {
    setting.on = true;
    await resetDatabase();
    [manager, member] = [await account(), await account()];
    const { areaIds } = await createTestFamily({
        organizerId: manager.userId,
        members: [{ userId: member.userId }],
    });
    for (const { userId } of [manager, member]) await holdKey(areaIds[0]!, userId);
    family = driveOf(areaIds[0]!, manager.userId);
    top = await family.root();
    file = await family.file(top);
});
afterAll(closeDatabase);

const SIZE = 1_048_576n;
const DAY = 24 * 60 * 60 * 1000;
const used = async () => (await drive.getStorage(family.workspaceId))!.used;
const ids = async (item = file) => (await earlierOf(item)).map((version) => version.id);
const save = (by = manager, item = file) => saveOver(family, item, by.userId);
/* How many days it is guarded, from when it was replaced. */
async function guarded(id: string) {
    const row = await versionRow(id);
    return row.guardUntil && (row.guardUntil.getTime() - row.supersededAt!.getTime()) / DAY;
}
/* The file with `count` earlier versions that are guarded for none and were each the file for as long as `hours`. */
async function withMany(count: number, hours = 48) {
    const first = await currentOf(file);
    await save();
    return manyMore(first, count - 1, (index) => ({
        guardUntil: null,
        readyAt: ago(`${240 + hours} hours ${index} seconds`),
        supersededAt: ago(`240 hours ${index} seconds`),
    }));
}
/* What a save by a link will do, once there is one: a version there already takes the present one's place. */
async function linkSaves(linkId = randomUUID()) {
    const displacedId = await currentOf(file);
    const [versionId] = await manyMore(displacedId, 1, () => ({
        writtenBy: null,
        writerLink: linkId,
    }));
    const done = await db.transaction(async (tx) => {
        await drive.lockWorkspace(tx, family.workspaceId);
        const said = await drive.supersede(tx, {
            workspaceId: family.workspaceId,
            nodeId: file.id,
            displacedId,
            versionId: versionId!,
            at: new Date(),
            saver: { linkId },
        });
        if (said === 'ok')
            await tx
                .update(driveNodes)
                .set({
                    currentVersionId: versionId!,
                    changeSeq: await drive.nextChangeSeq(tx, family.workspaceId),
                })
                .where(eq(driveNodes.id, file.id));
        return said;
    });
    return { done, displacedId, versionId: versionId! };
}

describe('a save', () => {
    test('keeps every version there was, and the drive is charged for each', async () => {
        const made = [await currentOf(file)];
        for (let i = 0; i < 6; i++) made.push(await save(i % 2 ? member : manager));
        expect(await ids()).toEqual(made.slice(0, -1));
        expect(await used()).toBe(7n * SIZE);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('keeps them whatever the server that finishes it is set to, once the file was begun to be kept', async () => {
        const first = await currentOf(file);
        await save();
        const begun = await family.upload({ onto: file }, manager.userId);
        // The worker, which finishes uploads as well, isn't told the setting; and it may be turned off again.
        setting.on = false;
        await begun.finish();
        await save();
        expect(await ids()).toHaveLength(3);
        expect(await ids()).toContain(first);
        // A file that never kept more goes on as it did.
        const other = await family.file(top);
        await save(manager, other);
        const second = await currentOf(other);
        await save(manager, other);
        expect(await ids(other)).toEqual([second]);
    });

    test('begun while more are kept and finished by a server that isn’t told, on a file from before', async () => {
        setting.on = false;
        const past = await older(family, file, manager.userId);
        const was = await currentOf(file);
        setting.on = true;
        const begun = await family.upload({ onto: file }, manager.userId);
        setting.on = false;
        await begun.finish();
        expect(new Set(await ids())).toEqual(new Set([past.id, was]));
        expect((await versionRow(past.id)).retained).toBe(true);
        // Nobody wrote down who replaced it: it is guarded, from when that was.
        expect(await guarded(past.id)).toBe(30);
    });

    test('in an editing session begun before more were kept leaves the version from before it', async () => {
        setting.on = false;
        const other = await family.file(top);
        const was = await currentOf(other);
        const session = randomUUID();
        const one = await saveOver(family, other, manager.userId, { id: session, amends: null });
        expect((await versionRow(was)).retained).toBe(false);
        setting.on = true;
        await saveOver(family, other, manager.userId, { id: session, amends: one });
        expect(await ids(other)).toEqual([was]);
        // By the rule from before it would go after 30 days, the month's last or not.
        expect((await versionRow(was)).retained).toBe(true);
        expect(await guarded(was)).toBe(30);
    });

    test('in an editing session takes the place of the session’s own version, and of no other', async () => {
        const first = await currentOf(file);
        const second = await save();
        const session = randomUUID();
        const one = await saveOver(family, file, manager.userId, { id: session, amends: null });
        await db.update(fileVersions).set({ weigh: false });
        await saveOver(family, file, manager.userId, { id: session, amends: one });
        expect(await ids()).toEqual([first, second]);
        expect((await versionRow(one)).status).toBe('purged');
        // Somebody saved: the worker has to look at what the file takes.
        expect((await versionRow(await currentOf(file))).weigh).toBe(true);
        expect(await used()).toBe(3n * SIZE);
    });

    test('guards what somebody else wrote, or what was the file for a day', async () => {
        const mine = await currentOf(file);
        const theirs = await save(member);
        const again = await save(manager);
        await setVersion(again, { readyAt: ago('25 hours') });
        const last = await save(manager);
        await save(manager);
        expect(await guarded(mine)).toBe(30);
        expect(await guarded(theirs)).toBe(30);
        expect(await guarded(again)).toBeCloseTo(7, 5);
        expect(await guarded(last)).toBeNull();
    });
});

describe('a version restored', () => {
    test('stays where it was, and so do the others', async () => {
        const made = [await currentOf(file)];
        for (let i = 0; i < 4; i++) made.push(await save());
        const now = await restore(family, file, made[2]!, member.userId);
        expect(await ids()).toEqual(made);
        expect(await versionRow(now)).toMatchObject({
            restoredFrom: made[2],
            restoredFromAt: (await versionRow(made[2]!)).readyAt,
            restoredBy: member.userId,
            writtenBy: manager.userId,
        });
        await save();
        expect(await ids()).toEqual([...made, now]);
        // Five that were saved, one restored that shares its bytes, and the one just saved.
        expect(await used()).toBe(6n * SIZE);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('is whoever’s restored it: somebody else’s to whoever wrote it', async () => {
        const mine = await currentOf(file);
        await save();
        const theirs = await restore(family, file, mine, member.userId);
        await save(manager);
        expect(await guarded(theirs)).toBe(30);
        const own = await restore(family, file, mine, member.userId);
        await save(member);
        expect(await guarded(own)).toBeNull();
        // Whoever restored it deleted their account: nobody knows whose it is.
        const gone = await restore(family, file, mine, member.userId);
        await setVersion(gone, { restoredBy: null });
        await save(manager);
        expect(await guarded(gone)).toBe(30);
    });

    test('by the swap of older apps loses none either, nor any of its guard', async () => {
        const first = await currentOf(file);
        await save(member);
        const second = await currentOf(file);
        await save(manager);
        const until = (await versionRow(first)).guardUntil!;
        await setVersion(first, { monthKept: true });
        const third = await currentOf(file);
        const swapped = await drive.restoreVersion(family.workspaceId, first, member.userId);
        expect(swapped.status).toBe('ok');
        expect(await currentOf(file)).toBe(first);
        expect(await ids()).toEqual([second, third]);
        expect(await versionRow(first)).toMatchObject({ monthKept: false, weigh: true });
        expect(await guarded(third)).toBe(30);
        // It is the member's now. Their save over it guards nothing anew, and takes nothing away.
        await save(member);
        expect((await versionRow(first)).guardUntil).toEqual(until);
        expect(await ids()).toEqual([second, third, first]);
    });

    test('by that swap on a file from before keeps the others from then on', async () => {
        setting.on = false;
        const past = await older(family, file, manager.userId);
        const was = await currentOf(file);
        setting.on = true;
        await drive.restoreVersion(family.workspaceId, past.id, manager.userId);
        setting.on = false;
        await save();
        expect(new Set(await ids())).toEqual(new Set([past.id, was]));
    });
});

/* As for who wrote a version (former-writers.test.ts): the family says who, any other drive forgets. */
describe('somebody who restored a version and whose account is deleted', () => {
    test('stays named in the family, and is forgotten in somebody’s own drive', async () => {
        await holdKey(manager.workspaceId, manager.userId);
        const own = driveOf(manager.workspaceId, manager.userId);
        const theirs = await own.file(await own.root());
        await setVersion(await currentOf(theirs), { restoredBy: member.userId });
        const before = await currentOf(file);
        await save();
        const restored = await restore(family, file, before, member.userId);
        await deleteTestAccount(member.userId);
        expect((await versionRow(restored)).restoredBy).toBe(member.userId);
        expect((await versionRow(await currentOf(theirs))).restoredBy).toBeNull();
        // And whoever is not known any more is somebody else: it is guarded as theirs once replaced.
        await setVersion(await currentOf(theirs), { restoredFrom: randomUUID() });
        const nobodys = await currentOf(theirs);
        await saveOver(own, theirs);
        const row = await versionRow(nobodys);
        expect((row.guardUntil!.getTime() - row.supersededAt!.getTime()) / DAY).toBe(30);
    });

    test('is named by no version that was deleted', async () => {
        const before = await currentOf(file);
        await save();
        const restored = await restore(family, file, before, member.userId);
        await save();
        await drive.discardVersion(family.workspaceId, restored, manager.userId);
        const { status, writtenBy, restoredBy } = await versionRow(restored);
        expect({ status, writtenBy, restoredBy }).toEqual({
            status: 'purged',
            writtenBy: null,
            restoredBy: null,
        });
    });

    test('isn’t written down any more in somebody’s own drive once the account is gone', async () => {
        await holdKey(manager.workspaceId, manager.userId);
        const own = driveOf(manager.workspaceId, manager.userId);
        const theirs = await own.file(await own.root());
        await deleteTestAccount(member.userId);
        await setVersion(await currentOf(theirs), { restoredBy: member.userId });
        await setVersion(await currentOf(file), { restoredBy: member.userId });
        expect((await versionRow(await currentOf(theirs))).restoredBy).toBeNull();
        expect((await versionRow(await currentOf(file))).restoredBy).toBe(member.userId);
    });
});

describe('the most a file has', () => {
    test('one more save takes one, that was the file for the shortest time; no save at the limit takes any', async () => {
        const many = await withMany(MAX_EARLIER_VERSIONS - 1);
        await setVersion(many[7]!, { readyAt: ago('240 hours 9 seconds') });
        await save();
        expect(await ids()).toHaveLength(MAX_EARLIER_VERSIONS);
        const was = await currentOf(file);
        await save();
        const left = await ids();
        expect(left).toHaveLength(MAX_EARLIER_VERSIONS);
        expect(left).not.toContain(many[7]);
        expect(left.at(-1)).toBe(was);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('a restore keeps the one it took the bytes from, though that one was the file for the shortest time', async () => {
        const first = await currentOf(file);
        const many = await withMany(MAX_EARLIER_VERSIONS);
        const short = (id: string, seconds: number) =>
            setVersion(id, {
                supersededAt: ago('300 hours'),
                readyAt: ago(`300 hours ${seconds} seconds`),
            });
        await short(first, 1);
        await short(many[4]!, 2);
        await restore(family, file, first);
        const left = await ids();
        expect(left).toHaveLength(MAX_EARLIER_VERSIONS);
        expect(left).toContain(first);
        expect(left).not.toContain(many[4]);
    });

    test('what waits for a manager’s device counts, never goes for it, and never refuses a save', async () => {
        const many = await withMany(MAX_EARLIER_VERSIONS);
        await setVersion(many[0]!, { readyAt: ago('240 hours 1 second'), keyIdWaits: true });
        await setVersion(many[1]!, { readyAt: ago('240 hours 2 seconds') });
        await db.insert(driveReplacedParts).values({
            workspaceId: family.workspaceId,
            nodeId: file.id,
            kind: 'version',
            versionId: many[1]!,
            keyEpoch: file.epoch,
            envelope: Buffer.alloc(84),
            replacedBy: [member.userId],
        });
        await save();
        const left = await ids();
        expect(left).toHaveLength(MAX_EARLIER_VERSIONS);
        expect(left).toEqual(expect.arrayContaining([many[0], many[1]]));
        await db.update(fileVersions).set({ keyIdWaits: true });
        await save();
        expect(await ids()).toHaveLength(MAX_EARLIER_VERSIONS + 1);
    });
});

describe('a link’s save', () => {
    test('deletes nothing at the most a file has, and is told so before anything changes', async () => {
        await withMany(MAX_EARLIER_VERSIONS);
        const before = await db.select().from(fileVersions).orderBy(fileVersions.id);
        const full = await linkSaves();
        expect(full.done).toBe('full');
        const after = await db.select().from(fileVersions).orderBy(fileVersions.id);
        expect(after.filter((row) => row.id !== full.versionId)).toEqual(before);
        // With room for one more it is taken.
        await drive.discardVersion(family.workspaceId, (await ids())[0]!, manager.userId);
        await setVersion(full.versionId, { status: 'pending', readyAt: null });
        expect((await linkSaves()).done).toBe('ok');
        expect(await ids()).toHaveLength(MAX_EARLIER_VERSIONS);
    });

    test('guards what a person had, which later saves can’t push out, and asks for no clean-up', async () => {
        await db.update(fileVersions).set({ weigh: false });
        const { done, displacedId, versionId } = await linkSaves();
        expect(done).toBe('ok');
        expect(await guarded(displacedId)).toBe(30);
        expect((await versionRow(displacedId)).linkReplaced).toBe(true);
        expect((await versionRow(versionId)).weigh).toBe(false);
        // A thousand more, each guarded and longer the file than it was.
        await manyMore(displacedId, MAX_EARLIER_VERSIONS - 1, (index) => ({
            linkReplaced: false,
            readyAt: ago(`100 days ${index} seconds`),
            supersededAt: ago(`${index + 1} seconds`),
        }));
        await save();
        expect(await ids()).toHaveLength(MAX_EARLIER_VERSIONS);
        expect(await ids()).toContain(displacedId);
    });
});

describe('the database refuses to have a kept version deleted', () => {
    const REFUSED = { cause: { code: '23514', constraint: 'file_versions_retained' } };
    const purge = (which: ReturnType<typeof sql>, why?: string) =>
        db.transaction(async (tx) => {
            if (why) await tx.execute(sql`select set_config('drive.version_reason', ${why}, true)`);
            const gone = await tx.execute<{ id: string }>(sql`
                update file_versions set status = 'purged', content_key_envelope = null, signer = null,
                    signature = null, purged_at = now()
                where ${which} and status = 'ready' returning id`);
            return gone.rows.length;
        });
    const one = (id: string) => sql`id = ${id}::uuid`;

    test('by a release from before: as a file is saved, by age, and with its file; nothing is lost', async () => {
        const first = await currentOf(file);
        await save();
        await save();
        await setVersion(first, { supersededAt: ago('40 days') });
        const all = sql`node_id = ${file.id}`;
        await expect(purge(sql`${all} and superseded_at is not null`)).rejects.toMatchObject(
            REFUSED,
        );
        await expect(purge(sql`superseded_at < now() - interval '30 days'`)).rejects.toMatchObject(
            REFUSED,
        );
        await expect(purge(all)).rejects.toMatchObject(REFUSED);
        expect(await ids()).toHaveLength(2);
        // Its own files, which keep one, it goes on with.
        setting.on = false;
        const other = await family.file(top);
        await save(manager, other);
        expect(await purge(sql`node_id = ${other.id} and superseded_at is not null`)).toBe(1);
    });

    test('for its age before its 30 days or while it is guarded, for its size while it is, and for another reason', async () => {
        const first = await currentOf(file);
        await save(member);
        for (const why of ['age', 'size', 'replaced'])
            await expect(purge(one(first), why)).rejects.toMatchObject(REFUSED);
        await setVersion(first, { guardUntil: null });
        await expect(purge(one(first), 'age')).rejects.toMatchObject(REFUSED);
        await setVersion(first, { supersededAt: ago('31 days'), guardUntil: ago('-1 hour') });
        await expect(purge(one(first), 'age')).rejects.toMatchObject(REFUSED);
        await setVersion(first, { guardUntil: ago('1 hour'), keyIdWaits: true });
        for (const why of ['age', 'size', 'count'])
            await expect(purge(one(first), why)).rejects.toMatchObject(REFUSED);
        await setVersion(first, { keyIdWaits: false });
        expect(await purge(one(first), 'age')).toBe(1);
    });

    test('for the count, once a link’s save replaced it and for as long as it is guarded', async () => {
        const { displacedId } = await linkSaves();
        await expect(purge(one(displacedId), 'count')).rejects.toMatchObject(REFUSED);
        await setVersion(displacedId, { guardUntil: ago('1 second') });
        expect(await purge(one(displacedId), 'count')).toBe(1);
    });

    test('and a person deletes one, all of them, or the file, guarded or not', async () => {
        const first = await currentOf(file);
        for (let i = 0; i < 3; i++) await save(member);
        expect(await drive.discardVersion(family.workspaceId, first, manager.userId)).toEqual({
            status: 'ok',
        });
        expect(await drive.discardSupersededVersions(family.workspaceId, manager.userId)).toEqual({
            status: 'ok',
            purged: 2,
        });
        await save(member);
        await drive.trashNode({ workspaceId: family.workspaceId, nodeId: file.id });
        const gone = await drive.purgeNode({
            workspaceId: family.workspaceId,
            nodeId: file.id,
            writer: manager.userId,
        });
        expect(gone.status).toBe('ok');
        expect(await used()).toBe(0n);
    });
});

test('a page of the list after a version whose row is gone is refused, not empty', async () => {
    const first = await currentOf(file);
    await save();
    await save();
    const asked = {
        workspaceId: family.workspaceId,
        nodeId: file.id,
        userId: manager.userId,
        pastKeys: true,
    };
    const second = (await ids()).at(-1)!;
    await drive.discardVersion(family.workspaceId, second, manager.userId);
    const page = await drive.listHistory({ ...asked, after: second });
    expect(page!.versions.map((version) => version.id)).toEqual([first]);
    await db.delete(fileVersions).where(eq(fileVersions.id, second));
    expect(await drive.listHistory({ ...asked, after: second })).toBeNull();
});

/* The next transaction reads its versions, and then `meanwhile` happens before it reads anything else. */
function onceVersionsAreRead(meanwhile: () => Promise<unknown>) {
    const begin = db.transaction.bind(db);
    return vi.spyOn(db, 'transaction').mockImplementationOnce(((work: Function, config: never) =>
        begin((tx) => {
            const select = tx.select.bind(tx) as Function;
            tx.select = ((fields: object) => {
                const query = select(fields);
                if (!('versionChanges' in fields)) return query;
                const from = query.from.bind(query);
                query.from = (table: unknown) => {
                    const rows = from(table);
                    const then = rows.then.bind(rows);
                    const later = async (read: unknown) => {
                        await meanwhile();
                        return read;
                    };
                    // As it is awaited, which is when it is sent.
                    vi.spyOn(rows, 'then').mockImplementation(((done: never, failed: never) =>
                        then(later).then(done, failed)) as never);
                    return rows;
                };
                return query;
            }) as never;
            return work(tx);
        }, config)) as never);
}

test('a page is as of one moment: a save while it is read is in none of what it says', async () => {
    for (let i = 0; i < 2; i++) await save();
    const read = () =>
        drive.listHistory({
            workspaceId: family.workspaceId,
            nodeId: file.id,
            userId: manager.userId,
            pastKeys: true,
            after: null,
        });
    const before = (await read())!;
    onceVersionsAreRead(() => save());
    const during = (await read())!;
    // The present one is among its rows: a restore is held to that one, and so is refused over the new save.
    expect(during.currentVersionId).toBe(during.versions[0]!.id);
    expect(during).toMatchObject({
        currentVersionId: before.currentVersionId,
        versionChanges: before.versionChanges,
        earlier: before.earlier,
        nextCursor: before.nextCursor,
    });
    expect(during.versions.map(({ id }) => id)).toEqual(before.versions.map(({ id }) => id));
    // Each earlier one has a time, and the present one none, as they stood then.
    expect(during.versions.map(({ kept }) => kept!.stays !== null)).toEqual([false, true, true]);
    expect((await read())!.versions).toHaveLength(4);
});

test('and of one whose row goes while the page is read, the page is whole', async () => {
    const first = await currentOf(file);
    for (let i = 0; i < 3; i++) await save();
    const [, second, third] = await ids();
    await drive.discardVersion(family.workspaceId, third!, manager.userId);
    let page: ReturnType<typeof drive.listHistory> | undefined;
    await db.transaction(async (tx) => {
        // The versions of a page are read with their objects, and where the one before it ended isn't.
        await tx.execute(sql`lock table drive_objects in access exclusive mode`);
        page = drive.listHistory({
            workspaceId: family.workspaceId,
            nodeId: file.id,
            userId: manager.userId,
            pastKeys: true,
            after: third!,
        });
        await waited();
        await db.delete(fileVersions).where(eq(fileVersions.id, third!));
    });
    expect((await page)!.versions.map((version) => version.id)).toEqual([second, first]);
});

test('a key change is told to read again when a version it lists has gone since, and only then that its list is wrong', async () => {
    const folder = await family.folder(top);
    const inside = await family.file(folder);
    // One with its key's name: the batch lists it, and doesn't name it as it does the file's first.
    const listed = await save(manager, inside);
    for (let i = 0; i < 2; i++) await save(manager, inside);
    const run = await change(family, folder);
    const above = await run.send(folder, top);
    const send = (meanwhile: () => Promise<unknown>, wrong = false) =>
        run.send(inside, above.now, {
            ring: async (ring) => {
                await meanwhile();
                const closes = ring.closes.map((close) => ({
                    ...close,
                    signature: wrong ? Buffer.alloc(64, 1) : close.signature,
                }));
                return { ...ring, closes };
            },
        });
    expect((await send(async () => {}, true)).status).toBe('bad-signature');
    // By the worker, which gives the file no new change number.
    const gone = async () => {
        await setVersion(listed, { supersededAt: ago('400 days'), guardUntil: null });
        expect((await clearEarlierVersions(60_000)).purged).toBe(1);
    };
    expect((await send(gone)).status).toBe('stale');
    expect((await send(async () => {})).status).toBe('ok');
});

/* A file that somebody sent through a link, taken in by the link's maker. */
async function takenIn(over: Parameters<typeof addLinkInput>[1] = {}) {
    const maker = await account();
    await holdOwnWorkspace(maker);
    const own = driveOf(maker.workspaceId, maker.userId);
    const at = { workspaceId: own.workspaceId };
    const root = await own.root();
    const inbox = await own.folder(root);
    const link = addLinkInput({ ...at, nodeId: inbox.id, makerUserId: maker.userId }, over);
    expect((await createAddLink(link)).status).toBe('ok');
    const drop = sentFileInput(link);
    const object = { ...drop.object, contentSuite: 2 };
    expect(await sent.beginSentFile({ ...drop, object })).toEqual({ status: 'ok' });
    const started = await sent.startReceiving(drop.visit, drop.id, drop.object.id, drop.box);
    if (started.status !== 'ok') throw new Error(started.status);
    await sent.finishReceiving(started.row, SIZE);

    const item = {
        id: randomUUID(),
        key: generateKey(),
        epoch: (await drive.allocateKeyEpochs(own.workspaceId, 1))!.from,
    };
    const first = randomUUID();
    const context = { ...at, nodeId: item.id, versionId: first, objectId: object.id, suite: 2 };
    const record = { contentKey: generateKey(), plaintextSize: 10, thumbnailBytes: 0 };
    const taken = await signed.takeIn({
        ...at,
        userId: maker.userId,
        linkId: link.id,
        sentId: drop.id,
        objectId: object.id,
        contentSuite: 2,
        audience: drive.audienceDigest((await drive.audienceOf(own.workspaceId, inbox.id)) ?? []),
        node: {
            id: item.id,
            parentId: inbox.id,
            envelopes: {
                keyEpoch: item.epoch,
                parentKeyEpoch: inbox.epoch,
                keyEnvelope: await own.wrapped(item.id, item.key, item.epoch, inbox),
                metadataEnvelope: await own.named(item.id, item.key, 1, 'sent'),
            },
        },
        version: {
            id: first,
            contentKeyEnvelope: buffer(await sealVersion(record, item.key, context)),
        },
    });
    expect(taken.status).toBe('ok');
    expect(await versionRow(first)).toMatchObject({ keyId: null, retained: true });
    return { own, root, inbox, link, item, first, record, context };
}

test('a file taken in from a link names no key: saved over and after a key change its first version is there, opens, and is guarded', async () => {
    const { own, root, inbox, item, first, record, context } = await takenIn();
    // Two days the file before anybody saves: a week's guard, though nobody made it theirs.
    await setVersion(first, { readyAt: ago('2 days') });
    await saveOver(own, item);
    expect((await versionRow(first)).keyId).toBeNull();
    expect(await guarded(first)).toBeCloseTo(7, 5);

    const run = await change(own, inbox);
    const above = await run.send(inbox, root);
    const { status, now } = await run.send(item, above.now, {
        forms: { name: 'saved' },
    });
    expect(status).toBe('ok');
    await run.finish();
    expect(await clearEarlierVersions(60_000)).toEqual({ purged: 0, failed: 0 });
    const row = await versionRow(first);
    expect(row).toMatchObject({ status: 'ready', keyId: buffer(await historyKeyId(item.key)) });
    expect(await guarded(first)).toBeCloseTo(7, 5);
    const read = await readsPast(own, now, { id: first, context });
    expect(read).toMatchObject({ contentKey: record.contentKey, listed: true });
});

test.each([
    ['says so itself', false],
    ['was taken in before files said so', true],
])(
    'a file a link brought %s: with that version long deleted nobody’s device signs it as their own',
    async (_, before) => {
        const { own, root, inbox, item, first } = await takenIn();
        const plain = await own.file(inbox);
        await saveOver(own, item);
        await drive.discardVersion(own.workspaceId, first, own.owner);
        await setVersion(first, { purgedAt: ago('91 days') });
        if (before)
            await db
                .update(driveNodes)
                .set({ createdLink: null })
                .where(eq(driveNodes.id, item.id));
        expect(await removeEmptied(90, 60_000)).toBe(before ? 0 : 1);

        const run = await change(own, inbox);
        const above = await run.send(inbox, root);
        // As a file of their own it does, and this one only as somebody else’s.
        expect((await run.send(plain, above.now)).status).toBe('ok');
        expect((await run.send(item, above.now)).status).toBe('unsupported');
        expect((await run.send(item, above.now, { forms: { name: 'saved' } })).status).toBe('ok');
    },
);

test('what a link brought counts once however often it was restored: in its limit, its list and its undo', async () => {
    const { own, inbox, link, item, first } = await takenIn({ spaceLimit: 2n * SIZE });
    await saveOver(own, item);
    // As restoreAsNew leaves them: the link's bytes again, in a version of its own.
    await manyMore(first, 3, () => ({ restoredFrom: first, restoredBy: own.owner }));
    const [listed] = await listAddLinks(own.workspaceId, inbox.id, own.owner);
    expect(listed!.maker).toMatchObject({ files: 1, bytes: String(SIZE) });
    // One more of that size is what its limit has room for.
    const more = sentFileInput(link);
    expect(await sent.beginSentFile(more)).toEqual({ status: 'ok' });
    expect(await sent.beginSentFile(sentFileInput(link))).toEqual({ status: 'full' });
    const started = await sent.startReceiving(more.visit, more.id, more.object.id, more.box);
    if (started.status !== 'ok') throw new Error(started.status);
    expect(await sent.finishReceiving(started.row, SIZE)).toEqual({ status: 'received' });
    const [undo] = await listUndo(own.workspaceId, inbox.id, own.owner);
    expect(undo).toMatchObject({ files: 0, changed: 1, waiting: 1 });
});
