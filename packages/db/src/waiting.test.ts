import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { linksOf } from '../test/family-links';
import { behindRow, closeDatabase, resetDatabase } from '../test/helpers';
import { familyOf, seed, selfGrant, type Family } from '../test/sharing-family';
import * as signed from '../test/signed';
import { driveWithInbox, envelopes } from '../test/taking';
import { db } from './client';
import * as drive from './drive';
import * as groups from './groups';
import { scopedId } from './ids';
import {
    driveNodes,
    driveSentFiles,
    driveShares,
    groups as families,
    workspaceKeys,
    workspaceStorage,
    workspaces,
} from './schema';
import { FilesWaitingError, waitingCounts, type WaitingIn } from './waiting';

/*
 * What waits, sent through links, where somebody deletes for good: only what they were told of goes, and with
 * more there nothing does (docs/editable-links-design.md 19).
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

/* The question's number for some of what `userId` is told of, as an app sends it back with the delete. */
async function toldOf(userId: string, of: (at: { path: string[]; trashed: string[] }) => boolean) {
    const at = (await waitingCounts(userId)).filter(of);
    return {
        files: at.reduce((sum, { files }) => sum + files, 0),
        until: at.reduce<string | null>(
            (last, { until }) => (last && last > until! ? last : until),
            null,
        ),
    };
}
const everything = () => true;
const inTrash = (at: { trashed: string[] }) => at.trashed.length > 0;
/* What a refusal says there is; an error if it was none. */
async function refusal(work: Promise<unknown>) {
    const error = await work.then(
        () => new Error('It was not refused.'),
        (thrown: unknown) => thrown,
    );
    if (!(error instanceof FilesWaitingError)) throw error;
    return error.waiting.map(({ workspaceId, files }) => ({ workspaceId, files }));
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
    const deletes = (waiting?: { files: number; until: string | null }) =>
        f.next(sharing, { retire: { workspaceId: f.areaId, waiting } });
    const told = () => toldOf(f.creator.userId, everything);
    const live = async (workspaceId = f.areaId) =>
        (await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)))[0]!.deletedAt ===
        null;
    const row = () => ({
        text: 'select 1 from workspaces where id = $1 for update',
        values: [f.areaId],
    });

    test('a folder with files others were sent: a manager who wasn’t told of all of them deletes nothing', async () => {
        const [theirs, own] = [await to.made(f.member), await to.made(f.creator)];
        await to.sent(theirs);
        await to.sent(own);
        const before = await told();
        expect(before.files).toBe(2);
        await to.sent(theirs);
        await db.insert(driveShares).values({
            id: randomUUID(),
            workspaceId: f.areaId,
            nodeId: f.root.id,
            granterUserId: f.creator.userId,
            granteeUserId: f.outsider.userId,
            role: 'viewer',
            keyEpoch: f.root.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        const head = f.head();
        const files = await sentRows();
        for (const waiting of [
            undefined,
            before,
            { files: 3, until: before.until },
            { ...(await told()), files: 2 },
        ])
            expect(await refusal(deletes(waiting))).toMatchObject([{ files: 3 }]);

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

    test('one taken in and another come leaves the number as it was, and is asked again', async () => {
        const link = await to.made(f.member);
        const first = await to.sent(link);
        await to.sent(link);
        // By a server whose clock was ahead.
        await db
            .update(driveSentFiles)
            .set({ receivedAt: sql`${driveSentFiles.receivedAt} + interval '1 hour'` });
        const before = await told();
        await to.takenIn(f.member, first);
        // Fewer than they were told of: nothing to ask again about.
        expect((await told()).until).toBe(before.until);
        await to.sent(await to.made(f.creator));
        expect((await told()).files).toBe(before.files);
        expect(await refusal(deletes(before))).toMatchObject([{ files: 2 }]);
        expect(await live()).toBe(true);
    });

    test('one that comes as the folder is being deleted is counted', async () => {
        const link = await to.made(f.member);
        await to.sent(link);
        const before = await told();
        const coming = await to.sending(link);
        // It holds the drive's row as the deletion comes to it, and is there before that goes on.
        const deleted = behindRow(
            row(),
            () => deletes(before),
            (held) =>
                held.query(
                    `update drive_sent_files set status = 'waiting', received_at = clock_timestamp(),
                         multipart_id = null, expires_at = null, completing_at = null
                     where id = $1`,
                    [coming.input.id],
                ),
        );
        expect(await refusal(deleted)).toMatchObject([{ files: 2 }]);
    });

    test('one that is still coming as the folder goes finds its link gone', async () => {
        const link = await to.made(f.member);
        await to.sent(link);
        const late = await to.sending(link);
        const now = await told();
        let came: ReturnType<typeof late.finish> | undefined;
        const last = await behindRow(
            row(),
            () => deletes(now),
            async () => {
                came = late.finish();
                came.catch(() => {});
            },
        );
        expect(last.status).toBe('ok');
        expect((await came!).status).not.toBe('received');
        expect(await sentRows()).toEqual([]);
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

        const by = async (): Promise<WaitingIn[]> =>
            (await waitingCounts(f.creator.userId)).map(({ workspaceId, files, until }) => ({
                workspaceId,
                files,
                until,
            }));
        const leaves = (waiting?: WaitingIn[]) =>
            groups.leaveGroup(f.groupId, f.creator.userId, { waiting });
        const all = await by();
        expect(all).toHaveLength(2);
        for (const waiting of [undefined, [], all.slice(1), all.slice(0, 1)]) {
            expect(await refusal(leaves(waiting))).toHaveLength(2);
            expect(
                await refusal(groups.previewLeave(f.groupId, f.creator.userId, { waiting })),
            ).toHaveLength(2);
        }
        for (const id of [f.areaId, second.areaId]) expect(await live(id)).toBe(true);
        expect(await sentRows()).toHaveLength(2);

        // Still more comes: refused again, until the links are off, from when on nothing does.
        const coming = await to.sending(links[0]);
        await to.sent(links[0]);
        expect(await refusal(leaves(all))).toHaveLength(2);
        await groups.endLinksIfAlone(f.groupId, f.creator.userId);
        expect((await coming.finish()).status).not.toBe('received');
        expect((await leaves(await by())).status).toBe('dissolved');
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
        const purge = (waiting?: { files: number; until: string | null }) =>
            drive.purgeNodes({ ...ws, nodeIds: both, waiting });
        expect(await refusal(purge())).toEqual([{ workspaceId: ws.workspaceId, files: 1 }]);
        expect(await refusal(purge({ files: 0, until: null }))).toHaveLength(1);
        expect(await refusal(drive.purgeNode({ ...ws, nodeId: d.inbox.id }))).toHaveLength(1);
        expect(await remain()).toBe(nodes);
        // Nothing waits in this one, so an app that says nothing deletes it as ever.
        expect((await drive.purgeNode({ ...ws, nodeId: other.id })).status).toBe('ok');

        const waiting = await toldOf(ws.writer, ({ path }) => path.includes(d.inbox.id));
        expect(waiting.files).toBe(1);
        expect((await drive.purgeNode({ ...ws, nodeId: d.inbox.id, waiting })).status).toBe('ok');
        expect(await toldOf(ws.writer, inTrash)).toEqual({ files: 0, until: null });
    });

    test('is emptied of nothing while more waits in it than was said', async () => {
        await d.waiting(await d.link());
        // The oldest goes first, and nothing waits in it.
        await trash(other.id, d.inbox.id);
        const nodes = await remain();
        const empties = (waiting?: { files: number; until: string | null }) =>
            drive.emptyTrash(ws.workspaceId, 100, ws.writer, waiting);
        expect(await refusal(empties())).toHaveLength(1);
        expect(await remain()).toBe(nodes);
        expect(await empties(await toldOf(ws.writer, inTrash))).toMatchObject({ purged: 2 });
        // The clean-up after 30 days asks nobody.
        const third = await d.folder(d.top);
        await d.waiting(await d.link({ nodeId: third.id }));
        await trash(third.id);
        expect((await drive.emptyTrash(ws.workspaceId)).purged).toBe(1);
    });
});
