import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { linksOf } from '../test/family-links';
import { addLinkInput, behindRow, closeDatabase, lockWaits, resetDatabase } from '../test/helpers';
import { familyOf, seed, selfGrant, type Family } from '../test/sharing-family';
import * as signed from '../test/signed';
import { driveWithInbox, envelopes } from '../test/taking';
import { createAddLink, MAX_ADD_LINKS_PER_DRIVE, stopAddLink } from './add-links';
import { db } from './client';
import * as drive from './drive';
import * as groups from './groups';
import { scopedId } from './ids';
import {
    driveAddLinks,
    driveNodes,
    driveSentFiles,
    driveShares,
    groups as families,
    workspaceKeys,
    workspaceStorage,
    workspaces,
} from './schema';
import { FilesWaitingError, waitingCounts, type WaitingLink, type WaitingTold } from './waiting';

/*
 * What waits, sent through links, where somebody deletes for good: only what they were told of goes, and with
 * more there nothing does (docs/editable-links-design.md 19).
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

/* What `userId` is told of, as an app sends it back with the delete. */
const toldOf = async (userId: string, of: (link: WaitingLink) => boolean = () => true) =>
    (await waitingCounts(userId))
        .filter(of)
        .map(({ linkId, files, until }): WaitingTold => ({ linkId, files, until }));
const inTrash = (link: WaitingLink) => link.trashed.length > 0;
/* How many a refusal says there are, by link; an error if it was none. */
async function refusal(work: Promise<unknown>) {
    const error = await work.then(
        () => new Error('It was not refused.'),
        (thrown: unknown) => thrown,
    );
    if (!(error instanceof FilesWaitingError)) throw error;
    return Object.fromEntries(error.waiting.map(({ linkId, files }) => [linkId, files]));
}
const sentRows = async () => (await db.select().from(driveSentFiles)).map(({ id }) => id).sort();

describe('a family', () => {
    let f: Family;
    let to: ReturnType<typeof linksOf>;
    beforeEach(async () => {
        f = await familyOf('everyone');
        to = linksOf(f);
    });
    const sharing = [{ name: 'sharing', value: 'everyone' }];
    const deletes = (waiting?: WaitingTold[]) =>
        f.next(sharing, { retire: { workspaceId: f.areaId, waiting } });
    const told = () => toldOf(f.creator.userId);
    const live = async (workspaceId = f.areaId) =>
        (await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)))[0]!.deletedAt ===
        null;
    /* Somebody else has the folder shared with them. */
    const shared = async () => {
        const id = randomUUID();
        await db.insert(driveShares).values({
            id,
            workspaceId: f.areaId,
            nodeId: f.root.id,
            granterUserId: f.creator.userId,
            granteeUserId: f.outsider.userId,
            role: 'viewer',
            keyEpoch: f.root.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        return id;
    };
    /*
     * `second` begun while `first` has the drive's row and waits for a later one, `id` in `table`. That is let go
     * once `second` waits as well, or is done, if it waits for nothing. Gives back what each came to.
     */
    async function inOrder<A, B>(
        [table, id]: ['drive_shares' | 'drive_sent_files', string],
        first: () => Promise<A>,
        second: () => Promise<B>,
    ) {
        let then!: Promise<B>;
        const text = `select 1 from ${table} where id = $1 for update`;
        const one = await behindRow({ text, values: [id] }, first, async (held) => {
            const free = 'select 1 from workspaces where id = $1 for update skip locked';
            expect(await held.query(free, [f.areaId])).toEqual([]);
            let done = false;
            const settled = () => void (done = true);
            then = second();
            then.then(settled, settled);
            await expect
                .poll(async () => done || (await lockWaits()) > 1, { timeout: 10_000 })
                .toBe(true);
        });
        return { first: one, second: then };
    }

    test('a folder with files others were sent: a manager who wasn’t told of all of them deletes nothing', async () => {
        const [theirs, own] = [await to.made(f.member), await to.made(f.creator)];
        await to.sent(theirs);
        await to.sent(own);
        const before = await told();
        expect(before).toHaveLength(2);
        await to.sent(theirs);
        await shared();
        const head = f.head();
        const files = await sentRows();
        for (const waiting of [undefined, before])
            expect(await refusal(deletes(waiting))).toEqual({ [theirs.id]: 2, [own.id]: 1 });

        expect(await live()).toBe(true);
        expect(await sentRows()).toEqual(files);
        for (const { id } of [theirs, own]) expect((await to.row(id)).revokedAt).toBeNull();
        expect((await db.select().from(driveShares))[0]!.revokedAt).toBeNull();
        const [group] = await db.select().from(families).where(eq(families.id, f.groupId));
        expect(group!.rosterVersion).toBe(head.rosterVersion);

        expect((await deletes(await told())).status).toBe('ok');
        expect(await live()).toBe(false);
        expect(await sentRows()).toEqual([]);
        expect(await waitingCounts(f.creator.userId)).toEqual([]);
    });

    test('one that lands just before the folder goes is counted, and nothing goes', async () => {
        const link = await to.made(f.member);
        const there = await to.sent(link);
        const late = await to.sending(link);
        const before = await told();
        const came = await inOrder(['drive_sent_files', late.input.id], late.finish, () =>
            deletes(before),
        );
        expect(await refusal(came.second)).toEqual({ [link.id]: 2 });
        expect(came.first).toEqual({ status: 'received' });
        expect(await live()).toBe(true);
        expect(await sentRows()).toEqual([there.id, late.input.id].sort());
        expect((await to.row(link.id)).revokedAt).toBeNull();
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('one that is still coming as the folder goes finds its link gone', async () => {
        const link = await to.made(f.member);
        await to.sent(link);
        const late = await to.sending(link);
        const now = await told();
        const went = await inOrder(
            ['drive_shares', await shared()],
            () => deletes(now),
            late.finish,
        );
        expect(went.first.status).toBe('ok');
        expect(await went.second).toEqual({ status: 'gone' });
        expect(await sentRows()).toEqual([]);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('the last one leaves only once they were told of every folder; a sender can’t put it off for ever', async () => {
        const second = await secondFolder();
        const links = [await to.made(f.creator), await linksOf(second).made(f.creator)] as const;
        await to.sent(links[0]);
        await linksOf(second).sent(links[1]);
        // With somebody else still there nothing goes, so nothing is asked, and nobody's links end.
        await groups.endLinksIfAlone(f.groupId, f.creator.userId);
        for (const { id } of links) expect((await to.row(id)).revokedAt).toBeNull();
        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        expect(await sentRows()).toHaveLength(2);

        const leaves = (waiting?: WaitingTold[]) =>
            groups.leaveGroup(f.groupId, f.creator.userId, { waiting });
        const all = await told();
        const both = { [links[0].id]: 1, [links[1].id]: 1 };
        for (const waiting of [undefined, all.slice(1), all.slice(0, 1)]) {
            expect(await refusal(leaves(waiting))).toEqual(both);
            const asking = groups.previewLeave(f.groupId, f.creator.userId, { waiting });
            expect(await refusal(asking)).toEqual(both);
        }
        for (const id of [f.areaId, second.areaId]) expect(await live(id)).toBe(true);
        expect(await sentRows()).toHaveLength(2);

        // Still more comes: refused again, until the links are off, from when on nothing does.
        const coming = await to.sending(links[0]);
        await to.sent(links[0]);
        expect(await refusal(leaves(all))).toEqual({ ...both, [links[0].id]: 2 });
        await groups.endLinksIfAlone(f.groupId, f.creator.userId);
        expect((await coming.finish()).status).not.toBe('received');
        expect((await leaves(await told())).status).toBe('dissolved');
        for (const id of [f.areaId, second.areaId]) expect(await live(id)).toBe(false);
        expect(await sentRows()).toEqual([]);
    });

    test('somebody who may not delete there is told no number', async () => {
        await to.sent(await to.made(f.creator));
        expect(await waitingCounts(f.outsider.userId)).toEqual([]);
        expect(await waitingCounts(f.member.userId)).toEqual([]);
        expect(await waitingCounts(f.creator.userId)).toMatchObject([{ files: 1 }]);
    });

    /* Another folder of the family, with the manager's key to it, as `f` is of the first. */
    async function secondFolder(): Promise<Family> {
        const idSeed = seed();
        const areaId = scopedId('workspace', f.groupId, idSeed)!;
        await db.insert(workspaces).values({
            id: areaId,
            ownerKind: 'group',
            groupId: f.groupId,
            areaKind: 'shared',
            idSeed,
        });
        await db
            .insert(workspaceStorage)
            .values({ workspaceId: areaId, baseQuotaBytes: 1n << 30n });
        await db
            .insert(workspaceKeys)
            .values({ ...selfGrant(), workspaceId: areaId, userId: f.creator.userId });
        const root = await signed.createRoot({
            workspaceId: areaId,
            userId: f.creator.userId,
            id: randomUUID(),
            envelopes: envelopes((await drive.allocateKeyEpochs(areaId, 1))!.from, 1),
        });
        if (root.status !== 'created') throw new Error(root.status);
        return { ...f, areaId, root: root.root };
    }
});

describe('what was told is compared link by link', () => {
    let d: Awaited<ReturnType<typeof driveWithInbox>>;
    let first: Awaited<ReturnType<typeof d.link>>;
    let second: typeof first;
    let one: Awaited<ReturnType<typeof d.waiting>>;
    beforeEach(async () => {
        d = await driveWithInbox();
        [first, second] = [await d.link(), await d.link()];
        one = await d.waiting(first);
        await d.waiting(first);
        await d.waiting(second);
        // By a server whose clock was ahead: whatever comes now comes earlier by the clock.
        await db.execute(
            `update drive_add_links set last_used_at = last_used_at + interval '1 hour'`,
        );
        await db.execute(
            `update drive_sent_files set received_at = received_at + interval '1 hour'`,
        );
    });
    type Told = WaitingTold[] | undefined;
    const of = (told: Told, link: { id: string }) =>
        told!.filter(({ linkId }) => linkId === link.id);
    const none = async () => {};
    /* What happens between the question and the answer; what the answer says; how many are found then, or that it goes. */
    test.each<
        [
            string,
            () => Promise<unknown>,
            (told: Told) => Told,
            'goes' | [first: number, second: number],
        ]
    >([
        ['all of them', none, (told) => told, 'goes'],
        ['nothing, by an app that can’t say', none, () => undefined, [2, 1]],
        ['one link alone', none, (told) => of(told, first), [2, 1]],
        [
            'fewer of one, and as many altogether',
            none,
            (told) => told!.map((link) => ({ ...link, files: link.linkId === first.id ? 1 : 2 })),
            [2, 1],
        ],
        [
            'a link of another folder too',
            none,
            (told) => [{ ...told![0]!, linkId: randomUUID() }, ...told!],
            'goes',
        ],
        ['one that was taken in since', () => d.takenIn(one), (told) => told, 'goes'],
        ['not another that came', () => d.waiting(second), (told) => told, [2, 2]],
        [
            'not another that came through the same link after one was taken in',
            async () => {
                await d.takenIn(one);
                await d.waiting(first);
            },
            (told) => told,
            [2, 1],
        ],
        [
            'not another that came through the other link after one was taken in',
            async () => {
                await d.takenIn(one);
                await d.waiting(second);
            },
            (told) => told,
            [1, 2],
        ],
    ])('told of %s', async (_name, meanwhile, says, result) => {
        const { workspaceId, userId } = d.owner;
        const before = await toldOf(userId);
        await meanwhile();
        const told = says(before);
        await drive.trashNode({ workspaceId, nodeId: d.inbox.id, writer: userId });
        const rows = await sentRows();
        const purging = drive.purgeNode({
            workspaceId,
            nodeId: d.inbox.id,
            writer: userId,
            waiting: told,
        });
        if (result === 'goes') expect((await purging).status).toBe('ok');
        else {
            const [a, b] = result;
            expect(await refusal(purging)).toEqual({ [first.id]: a, [second.id]: b });
            expect(await sentRows()).toEqual(rows);
        }
    });
});

describe('the Trash', () => {
    let d: Awaited<ReturnType<typeof driveWithInbox>>;
    let ws: { workspaceId: string; writer: string };
    let other: { id: string; keyEpoch: number };
    beforeEach(async () => {
        d = await driveWithInbox();
        ws = { workspaceId: d.owner.workspaceId, writer: d.owner.userId };
        other = await d.folder(d.top);
    });
    const remain = async () =>
        (await db.select().from(driveNodes)).filter((n) => !n.purgedAt).length;
    const trash = async (...ids: string[]) => {
        for (const nodeId of ids)
            expect((await drive.trashNode({ ...ws, nodeId })).status).toBe('ok');
    };

    test('what waits in a folder’s folders goes only with a selection told of it, or none of it goes', async () => {
        const deep = await d.folder(d.inbox);
        const link = await d.link({ nodeId: deep.id });
        await d.waiting(link);
        // Elsewhere in the drive: neither counted nor said.
        await d.waiting(await d.link({ nodeId: d.top.id }));
        await trash(d.inbox.id, other.id);
        const nodes = await remain();
        const both = [other.id, d.inbox.id];
        const said = { [link.id]: 1 };
        const purge = (waiting?: WaitingTold[]) =>
            drive.purgeNodes({ ...ws, nodeIds: both, waiting });
        expect(await refusal(purge())).toEqual(said);
        expect(await refusal(purge([]))).toEqual(said);
        expect(await refusal(drive.purgeNode({ ...ws, nodeId: d.inbox.id }))).toEqual(said);
        expect(await remain()).toBe(nodes);
        // Nothing waits in this one, so an app that says nothing deletes it as ever.
        expect((await drive.purgeNode({ ...ws, nodeId: other.id })).status).toBe('ok');

        const waiting = await toldOf(ws.writer, ({ path }) => path.includes(d.inbox.id));
        expect(waiting).toHaveLength(1);
        expect((await drive.purgeNode({ ...ws, nodeId: d.inbox.id, waiting })).status).toBe('ok');
        expect(await toldOf(ws.writer, inTrash)).toEqual([]);
    });

    test('is emptied of nothing while more waits in it than was said', async () => {
        const link = await d.link();
        await d.waiting(link);
        // The oldest goes first, and nothing waits in it.
        await trash(other.id, d.inbox.id);
        const nodes = await remain();
        const empties = (waiting?: WaitingTold[]) =>
            drive.emptyTrash(ws.workspaceId, { writer: ws.writer, waiting });
        expect(await refusal(empties())).toEqual({ [link.id]: 1 });
        expect(await remain()).toBe(nodes);
        expect(await empties(await toldOf(ws.writer, inTrash))).toMatchObject({ purged: 2 });
        // The clean-up after 30 days asks nobody.
        const third = await d.folder(d.top);
        await d.waiting(await d.link({ nodeId: third.id }));
        await trash(third.id);
        expect((await drive.emptyTrash(ws.workspaceId)).purged).toBe(1);
    });

    /* `meanwhile` happens once what waits in the Trash was looked at, and before anything of it goes. */
    async function emptiesAs(meanwhile: () => Promise<unknown>, waiting: WaitingTold[]) {
        const real = db.transaction.bind(db);
        const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (...work) => {
            const looked = await real(...work);
            await meanwhile();
            return looked;
        });
        try {
            return await drive.emptyTrash(ws.workspaceId, { writer: ws.writer, waiting });
        } finally {
            spy.mockRestore();
        }
    }

    test('one put in it as it is being emptied ends that request there, and the next is refused whole', async () => {
        const link = await d.link();
        await d.waiting(link);
        const [third, nested] = [await d.folder(d.top), await d.folder(d.top)];
        const second = await d.link({ nodeId: nested.id });
        await d.waiting(second);
        await trash(other.id);
        // What went is said, and that more is there.
        expect(await emptiesAs(() => trash(d.inbox.id, third.id), [])).toEqual({
            status: 'ok',
            purged: 1,
            remaining: 2,
        });
        const nodes = await remain();
        expect(
            await refusal(drive.emptyTrash(ws.workspaceId, { writer: ws.writer, waiting: [] })),
        ).toEqual({
            [link.id]: 1,
        });
        // Where nothing had gone yet, the refusal says all there is, not the first folder's alone.
        await drive.restoreNode({ ...ws, nodeId: d.inbox.id });
        await drive.restoreNode({ ...ws, nodeId: third.id });
        const both = { [link.id]: 1, [second.id]: 1 };
        expect(await refusal(emptiesAs(() => trash(d.inbox.id, nested.id), []))).toEqual(both);
        expect(await remain()).toBe(nodes);
        expect(await sentRows()).toHaveLength(2);
    });

    test('what came into it after it was counted neither goes nor keeps the rest from going; more files in the rest do', async () => {
        const [link, later] = [await d.link(), await d.link({ nodeId: other.id })];
        await d.waiting(link);
        await d.waiting(later);
        // One that was in it, and was put back and there again since, stays as what is new does.
        const back = await d.folder(d.top);
        await d.waiting(await d.link({ nodeId: back.id }));
        await trash(d.inbox.id, back.id);
        const { trashUpTo } = await drive.getStorageBreakdown(ws.workspaceId);
        await drive.restoreNode({ ...ws, nodeId: back.id });
        await trash(back.id, other.id);
        const empties = (waiting: WaitingTold[]) =>
            drive.emptyTrash(ws.workspaceId, { writer: ws.writer, upTo: trashUpTo!, waiting });
        expect(await refusal(empties([]))).toEqual({ [link.id]: 1 });
        // Counted up to the same moment, it is just what goes; without one, all that is there.
        const counted = async (upTo?: number) =>
            (await waitingCounts(ws.writer, { workspaceId: ws.workspaceId, upTo })).map(
                ({ linkId, files, until }) => ({ linkId, files, until }),
            );
        expect(await counted()).toHaveLength(3);
        const told = await counted(trashUpTo!);
        expect(told).toEqual([{ linkId: link.id, files: 1, until: expect.any(String) }]);
        expect(await empties(told)).toEqual({ status: 'ok', purged: 1, remaining: 0 });
        expect(await sentRows()).toHaveLength(2);
    });

    test('a folder put in it between two requests of one answer goes with neither', async () => {
        const link = await d.link({ nodeId: other.id });
        await d.waiting(link);
        await d.waiting(await d.link());
        const third = await d.folder(d.top);
        await trash(d.inbox.id);
        const waiting = await toldOf(ws.writer, inTrash);
        expect((await drive.purgeNodes({ ...ws, nodeIds: [d.inbox.id], waiting }))[0]!.status).toBe(
            'purged',
        );
        await trash(third.id, other.id);
        const said = { [link.id]: 1 };
        const next = [third.id, other.id];
        expect(await refusal(drive.purgeNodes({ ...ws, nodeIds: next, waiting }))).toEqual(said);
        expect(
            await refusal(drive.emptyTrash(ws.workspaceId, { writer: ws.writer, waiting })),
        ).toEqual(said);
        expect(await sentRows()).toHaveLength(1);
    });
});

test('a drive takes links while fewer than 500 are on or have files that wait, so that a delete can name them all', async () => {
    const d = await driveWithInbox();
    const { workspaceId, userId } = d.owner;
    const at = (nodeId: string) => addLinkInput({ workspaceId, nodeId, makerUserId: userId });
    // One that ended, with a file that waits, and one that ended with none.
    const full = await d.link();
    const file = await d.waiting(full);
    for (const { id } of [full, await d.link()]) await stopAddLink(workspaceId, id, userId, null);
    // 498 that are on, over other folders.
    const rows = [];
    for (let left = MAX_ADD_LINKS_PER_DRIVE - 2; left > 0; left -= 90) {
        const { id } = await d.folder(d.top);
        rows.push(...Array.from({ length: Math.min(left, 90) }, () => at(id)));
    }
    await db.insert(driveAddLinks).values(rows);

    const last = await d.link();
    const another = () => createAddLink(at(d.inbox.id));
    expect(await another()).toEqual({ status: 'too-many-in-drive' });
    // A new address takes the old one's place, but not that of the files that wait for it.
    const over = ({ id, title, spaceLimit, expiresAt }: typeof last) => ({
        replaces: { id, generation: 1, title, spaceLimit, expiresAt, since: null },
    });
    const moved = await d.link(over(last));
    await d.waiting(moved);
    const anew = { ...at(d.inbox.id), ...over(moved) };
    expect(await createAddLink(anew)).toEqual({ status: 'too-many-in-drive' });
    // It is still on, and can be turned off whatever the number.
    await d.waiting(moved);
    expect(await stopAddLink(workspaceId, rows[0]!.id, userId, null)).toBe('ok');
    expect((await createAddLink(anew)).status).toBe('ok');
    expect(await another()).toEqual({ status: 'too-many-in-drive' });
    // The last file of an ended one taken in makes room for one, and somebody else's drive never had less.
    await d.takenIn(file);
    expect((await another()).status).toBe('ok');
    expect(await another()).toEqual({ status: 'too-many-in-drive' });
    expect((await (await driveWithInbox()).link()).id).toBeTruthy();
    // One that has only just ended still counts: a server whose clock is behind takes files through it.
    const { id } = rows[1]!;
    const ends = (minutesAgo: number) =>
        db
            .update(driveAddLinks)
            .set({ expiresAt: new Date(Date.now() - minutesAgo * 60_000) })
            .where(eq(driveAddLinks.id, id));
    await ends(50);
    expect(await another()).toEqual({ status: 'too-many-in-drive' });
    await ends(70);
    expect((await another()).status).toBe('ok');
});
