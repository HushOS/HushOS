import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    heldByAddLink,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import * as signed from '../test/signed';
import { driveWithInbox, envelopes, MB, type Folder } from '../test/taking';
import * as links from './add-links';
import { db } from './client';
import * as drive from './drive';
import * as rotations from './rotations';
import { driveAddLinks, driveNodes, driveSentFiles, driveUploads, fileVersions } from './schema';
import * as sent from './sent-files';
import { listUndo, undoLink } from './undo-link';

/*
 * What a link did, undone by who may turn it off: only what is still its alone goes. Who that is in a
 * family is in family-shares.test.ts.
 */

type Setup = Awaited<ReturnType<typeof driveWithInbox>>;
type Taken = Awaited<ReturnType<Setup['takenIn']>>;
let d: Setup;
let workspaceId: string;
let userId: string;
beforeEach(async () => {
    await resetDatabase();
    d = await driveWithInbox();
    ({ workspaceId, userId } = d.owner);
});
afterAll(closeDatabase);

const at = (nodeId: string) => ({ workspaceId, nodeId, writer: userId });
const row = async (id: string) =>
    (await db.select().from(driveNodes).where(eq(driveNodes.id, id)))[0]!;
const trashed = async (...of: { id: string }[]) =>
    Promise.all(of.map(async ({ id }) => (await row(id)).trashedAt !== null));
// All that waits, unless told otherwise: the database's clock and this one's may differ a little.
const undo = (on: { id: string }, waitingUntil: Date | null = new Date(Date.now() + 60_000)) =>
    undoLink(workspaceId, on.id, userId, waitingUntil);
const offered = () => listUndo(workspaceId, d.inbox.id, userId);

/* A new version somebody uploads onto it, open until `finish`. */
async function saving(onto: Taken) {
    const { object, multipartId, expiresAt } = sentFileInput(await d.link(), { size: MB });
    const begun = await signed.beginUpload({
        workspaceId,
        userId,
        node: {
            existing: true,
            id: onto.id,
            keyEpoch: onto.keyEpoch,
            expectedVersionId: onto.currentVersion!.id,
        },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        object,
        multipartId,
        expiresAt,
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    return {
        // The race it lost is still to be settled: attached beside the file, or dropped.
        conflict: () =>
            db
                .update(driveUploads)
                .set({ status: 'conflicted' })
                .where(eq(driveUploads.id, begun.uploadId)),
        abort: () => drive.abortUpload(workspaceId, begun.uploadId),
        async finish() {
            await drive.startCompleting(workspaceId, begun.uploadId);
            return drive.finishCompleting(workspaceId, begun.uploadId, MB);
        },
    };
}
async function moved(node: Taken, to: Folder) {
    const { status } = await drive.moveNode({
        ...at(node.id),
        parentId: to.id,
        parentKeyEpoch: to.keyEpoch,
        keyEnvelope: randomBytes(72),
        keyEpoch: node.keyEpoch,
    });
    expect(status).toBe('ok');
}

// Emptying the Trash goes by it: a server whose clock is behind would put it among what somebody was asked about before.
test('what goes to the Trash does so at the database’s time', async () => {
    const on = await d.link();
    const one = await d.takenIn(await d.waiting(on));
    const before = Date.now() - 60_000;
    vi.useFakeTimers({ toFake: ['Date'], now: before - 3_600_000 });
    await undo(on, null).finally(() => vi.useRealTimers());
    expect((await row(one.id)).trashedAt!.getTime()).toBeGreaterThan(before);
});

test('trashes what it brought, deletes what waits and gives its space back; then it is done', async () => {
    const on = await d.link();
    const other = await d.link();
    const [one, two] = [await d.takenIn(await d.waiting(on)), await d.takenIn(await d.waiting(on))];
    const theirs = await d.takenIn(await d.waiting(other));
    await d.waiting(on);
    const copied = await signed.copyFile(
        {
            workspaceId,
            userId,
            sourceNodeId: one.id,
            sourceVersionId: one.currentVersion!.id,
            node: {
                id: randomUUID(),
                parentId: d.inbox.id,
                envelopes: envelopes(await d.epoch(), d.inbox.keyEpoch),
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        },
        signed.SAVED,
    );
    if (copied.status !== 'ok') throw new Error(copied.status);
    expect(await d.storage()).toEqual({ used: 5n * MB, reserved: 0n });
    expect(await offered()).toMatchObject([
        { linkId: on.id, endedAt: null, files: 2, changed: 0, waiting: 1 },
        { linkId: other.id, files: 1, changed: 0, waiting: 0 },
    ]);
    const since = (await drive.getPersonalWorkspace(userId))!.changeSeq;

    expect(await undo(on)).toEqual({ status: 'ok', trashed: 2, deleted: 1, more: false });
    expect(await trashed(one, two, theirs, copied.node)).toEqual([true, true, false, false]);
    expect(await d.storage()).toEqual({ used: 4n * MB, reserved: 0n });
    expect(await drive.auditUsage()).toEqual([]);
    expect(await heldByAddLink(on.id)).toEqual([]);
    // Another device hears of each, and finds nothing else changed.
    const feed = await drive.listChanges({ userId, workspaceId, since });
    const heard = feed!.changes.flatMap((c) => (c.kind === 'node' ? [c.node.id] : []));
    expect(heard.sort()).toEqual([one.id, two.id].sort());
    expect((await offered()).map(({ linkId }) => linkId)).toEqual([other.id]);
    expect(await undo(on)).toEqual({ status: 'ok', trashed: 0, deleted: 0, more: false });

    // Brought back it is somebody's, and undoing again leaves it.
    expect((await drive.restoreNode(at(one.id))).status).toBe('ok');
    expect(await undo(on)).toMatchObject({ trashed: 0 });
    expect(await trashed(one, two)).toEqual([false, true]);
});

test('what its maker unpacked from a file it brought is the maker’s own', async () => {
    const on = await d.link();
    const zip = await d.takenIn(await d.waiting(on));
    const { object, multipartId, expiresAt } = sentFileInput(on, { size: MB });
    const id = randomUUID();
    const begun = await signed.beginUpload(
        {
            workspaceId,
            userId,
            node: {
                existing: false,
                id,
                parentId: d.inbox.id,
                envelopes: envelopes(await d.epoch(), d.inbox.keyEpoch),
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            object,
            multipartId,
            expiresAt,
        },
        signed.SAVED,
    );
    if (begun.status !== 'ok') throw new Error(begun.status);
    await drive.startCompleting(workspaceId, begun.uploadId);
    await drive.finishCompleting(workspaceId, begun.uploadId, MB);
    expect(await offered()).toMatchObject([{ linkId: on.id, files: 1, changed: 0, waiting: 0 }]);
    expect(await undo(on)).toEqual({ status: 'ok', trashed: 1, deleted: 0, more: false });
    expect(await trashed(zip, { id })).toEqual([true, false]);
});

test('deletes nothing that came after what the person was told of', async () => {
    const on = await d.link();
    const received = (id: string, minute: number) =>
        db
            .update(driveSentFiles)
            .set({ receivedAt: new Date(Date.UTC(2026, 11, 20, 10, minute)) })
            .where(eq(driveSentFiles.id, id));
    await received((await d.waiting(on)).id, 1);
    await received((await d.waiting(on)).id, 2);
    const [told] = await offered();
    expect(told).toMatchObject({
        waiting: 2,
        waitingUntil: new Date(Date.UTC(2026, 11, 20, 10, 2)),
    });
    const later = await d.waiting(on);
    await received(later.id, 3);

    // Told of nothing that waits, it deletes nothing.
    expect(await undo(on, null)).toMatchObject({ status: 'ok', deleted: 0 });
    expect(await undo(on, told!.waitingUntil)).toMatchObject({ status: 'ok', deleted: 2 });
    expect(await db.select({ id: driveSentFiles.id }).from(driveSentFiles)).toEqual([
        { id: later.id },
    ]);
    // It is over all the same, and what is left is there to undo.
    expect(await offered()).toMatchObject([{ endedAt: expect.any(Date), waiting: 1 }]);
    expect(await d.storage()).toEqual({ used: MB, reserved: 0n });
});

test('a file that comes later is after the moment told, whatever the clock says and whatever was taken in since', async () => {
    const on = await d.link();
    const first = await d.waiting(on);
    // It came under a clock that ran ahead: the next are there at an earlier hour.
    const ahead = new Date(Date.now() + 3_600_000);
    const next = new Date(ahead.getTime() + 1);
    await db
        .update(driveSentFiles)
        .set({ receivedAt: ahead })
        .where(eq(driveSentFiles.id, first.id));
    await db.update(driveAddLinks).set({ lastUsedAt: ahead }).where(eq(driveAddLinks.id, on.id));
    const second = await d.waiting(on);
    const [told] = await offered();
    expect(told).toMatchObject({ waiting: 2, waitingUntil: next });
    // The newest leaves the files that wait, and the one after it still comes later.
    const taken = await d.takenIn(second);
    const later = await d.waiting(on);

    expect(await undo(on, told!.waitingUntil)).toMatchObject({ status: 'ok', deleted: 1 });
    expect(await db.select({ id: driveSentFiles.id }).from(driveSentFiles)).toEqual([
        { id: later.id },
    ]);
    expect(await trashed(taken)).toEqual([true]);
});

test('a file taken in while it counts is counted where it was', async () => {
    const on = await d.link();
    const file = await d.waiting(on);
    let counted: ReturnType<typeof offered>;
    await db.transaction(async (tx) => {
        await tx.execute(sql`lock table drive_sent_files in access exclusive mode`);
        counted = offered();
        // It has counted what is in the drive, and is about to count what waits.
        await vi.waitFor(async () => {
            const { rows } = await db.execute<{ pid: number }>(
                sql`select l.pid from pg_locks l join pg_stat_activity a using (pid)
                    where not l.granted and l.locktype = 'relation'
                      and a.datname = current_database()`,
            );
            expect(rows).toHaveLength(1);
        }, 5000);
        // As taking it in does.
        await tx.delete(driveSentFiles).where(eq(driveSentFiles.id, file.id));
    });
    expect(await counted!).toMatchObject([{ linkId: on.id, files: 0, waiting: 1 }]);
});

test('is there after the link ended, for as long as there is something of it', async () => {
    const on = await d.link();
    const file = await d.takenIn(await d.waiting(on));
    await links.stopAddLink(workspaceId, on.id, userId);
    expect(await offered()).toMatchObject([
        { linkId: on.id, endedAt: expect.any(Date), files: 1, waiting: 0 },
    ]);
    expect(await undo(on)).toMatchObject({ trashed: 1 });
    expect(await trashed(file)).toEqual([true]);
    expect(await offered()).toEqual([]);
});

describe('leaves what somebody has since', () => {
    const acts: Record<string, (file: Taken) => Promise<unknown>> = {
        'renamed or coloured': async (file) => {
            const renamed = await signed.renameNode(
                {
                    workspaceId,
                    nodeId: file.id,
                    userId,
                    metadataVersion: 1,
                    keyEpoch: file.keyEpoch,
                    metadataEnvelope: randomBytes(100),
                },
                signed.SAVED,
            );
            expect(renamed.status).toBe('ok');
        },
        'moved away and back': async (file) => {
            await moved(file, d.top);
            await moved(file, d.inbox);
        },
        'put in the Trash and taken out': async (file) => {
            expect((await drive.trashNode(at(file.id))).status).toBe('ok');
            expect((await drive.restoreNode(at(file.id))).status).toBe('ok');
        },
        saved: async (file) => {
            expect((await (await saving(file)).finish()).status).toBe('published');
        },
        'put back to an earlier version': async (file) => {
            expect((await (await saving(file)).finish()).status).toBe('published');
            // As if the save had not counted: the restore is what is asked about here.
            await db.update(driveNodes).set({ othersSeq: null }).where(eq(driveNodes.id, file.id));
            const back = await drive.restoreVersion(workspaceId, file.currentVersion!.id, userId);
            expect(back.status).toBe('ok');
        },
        shared: async (file) => {
            const grantee = await createTestAccount();
            await createTestIdentity(grantee.userId);
            const shared = await drive.createShare({
                workspaceId,
                nodeId: file.id,
                granterUserId: userId,
                granteeUserId: grantee.userId,
                role: 'viewer',
                keyEpoch: file.keyEpoch,
                shareEnvelope: randomBytes(4565),
            });
            expect(shared.status).toBe('ok');
        },
        'made a link to': async (file) => {
            const linked = await drive.createLink({
                id: randomUUID(),
                workspaceId,
                nodeId: file.id,
                granterUserId: userId,
                tokenHash: randomBytes(32),
                keyEpoch: file.keyEpoch,
                linkEnvelope: randomBytes(72),
                linkSalt: randomBytes(16),
                secretEnvelope: randomBytes(104),
                hasPassword: false,
                expiresAt: null,
            });
            expect(linked.status).toBe('ok');
        },
    };
    test.each(Object.entries(acts))('%s', async (_what, act) => {
        const on = await d.link();
        const [kept, gone] = [
            await d.takenIn(await d.waiting(on)),
            await d.takenIn(await d.waiting(on)),
        ];
        await act(kept);
        expect(await offered()).toMatchObject([{ linkId: on.id, files: 1, changed: 1 }]);
        expect(await undo(on)).toMatchObject({ status: 'ok', trashed: 1 });
        expect(await trashed(kept, gone)).toEqual([false, true]);
        // Nothing left that could go: nothing is offered.
        expect(await offered()).toEqual([]);
    });

    test('while a new version is on its way; one that never came changes nothing', async () => {
        const on = await d.link();
        const file = await d.takenIn(await d.waiting(on));
        const upload = await saving(file);
        expect(await undo(on)).toMatchObject({ trashed: 0 });
        await upload.conflict();
        expect(await undo(on)).toMatchObject({ trashed: 0 });
        await upload.abort();
        expect(await undo(on)).toMatchObject({ trashed: 1 });
    });

    test('at that very moment, by a writer that took no lock on the drive', async () => {
        const on = await d.link();
        const [kept, gone] = [
            await d.takenIn(await d.waiting(on)),
            await d.takenIn(await d.waiting(on)),
        ];
        let undone: ReturnType<typeof undo>;
        await db.transaction(async (tx) => {
            await tx
                .update(driveNodes)
                .set({ metadataVersion: 2 })
                .where(eq(driveNodes.id, kept.id));
            undone = undo(on);
            // It has looked, and waits for this row.
            await vi.waitFor(async () => {
                const { rows } = await db.execute<{ pid: number }>(
                    sql`select l.pid from pg_locks l join pg_stat_activity a using (pid)
                        where not l.granted and l.locktype = 'transactionid'
                          and a.datname = current_database()`,
                );
                expect(rows).toHaveLength(1);
            }, 5000);
        });
        expect(await undone!).toMatchObject({ status: 'ok', trashed: 1 });
        expect(await trashed(kept, gone)).toEqual([false, true]);
    });

    test('that another link brought, though this one has a version in it', async () => {
        const [on, other] = [await d.link(), await d.link()];
        const file = await d.takenIn(await d.waiting(other));
        await db.update(fileVersions).set({ writerLink: on.id });
        expect(await offered()).toEqual([]);
        expect(await undo(on)).toMatchObject({ trashed: 0 });
        expect(await trashed(file)).toEqual([false]);
    });

    test('in a folder that is in the Trash, until that is back', async () => {
        const on = await d.link();
        const deep = await d.folder(await d.folder(d.inbox));
        const file = await d.takenIn(await d.waiting(on), deep);
        const above = (await row(deep.id)).parentId!;
        await drive.trashNode(at(above));
        expect(await offered()).toEqual([]);
        expect(await undo(on)).toMatchObject({ trashed: 0 });
        await drive.restoreNode(at(above));
        expect(await undo(on)).toMatchObject({ trashed: 1 });
        expect(await trashed(file, deep)).toEqual([true, false]);
    });
});

test('new keys are nobody’s doing', async () => {
    const on = await d.link();
    const file = await d.takenIn(await d.waiting(on));
    const started = await rotations.startRotation({
        workspaceId,
        nodeId: file.id,
        startedBy: userId,
    });
    if (started.status !== 'ok') throw new Error(started.status);
    const [changed] = await signed.rotateNodes(
        {
            workspaceId,
            rootId: file.id,
            userId,
            targetEpoch: started.rotation.targetEpoch,
            nodes: [
                {
                    id: file.id,
                    changeSeq: (await row(file.id)).changeSeq!,
                    parentKeyEpoch: d.inbox.keyEpoch,
                    keyEnvelope: randomBytes(72),
                    rotated: {
                        metadataEnvelope: randomBytes(100),
                        versions: [
                            { id: file.currentVersion!.id, contentKeyEnvelope: randomBytes(84) },
                        ],
                        shares: [],
                        links: [],
                        unsealableLinks: [],
                    },
                },
            ],
        },
        signed.SAVED,
    );
    expect(changed!.status).toBe('ok');
    expect(await undo(on)).toMatchObject({ trashed: 1 });
});

test('two at once undo it once', async () => {
    const on = await d.link();
    const files = [];
    for (let i = 0; i < 3; i++) files.push(await d.takenIn(await d.waiting(on)));
    await d.waiting(on);
    const both = await Promise.all([undo(on), undo(on)]);
    expect(both).toHaveLength(2);
    expect(both).toContainEqual({ status: 'ok', trashed: 3, deleted: 1, more: false });
    expect(both).toContainEqual({ status: 'ok', trashed: 0, deleted: 0, more: false });
    expect(await trashed(...files)).toEqual([true, true, true]);
    expect(await d.storage()).toEqual({ used: 3n * MB, reserved: 0n });
    expect(await drive.auditUsage()).toEqual([]);
});

test('goes on from batch to batch, also after one was the last for a while', async () => {
    const on = await d.link();
    const count = drive.MAX_NODE_BATCH + 1;
    await db.execute(sql`
        with made as (
            insert into drive_objects (id, workspace_id, object_key, content_suite, chunk_size,
                chunk_count, content_nonce, ciphertext_size, status, ready_at)
            select gen_random_uuid(), ${workspaceId}, gen_random_uuid()::text, 3, 8388608, 1,
                ${randomBytes(16)}, 16, 'ready', now()
            from generate_series(1, ${count}::int) returning id
        )
        insert into drive_sent_files (id, link_id, workspace_id, generation, visit_id, object_id,
            key_envelope, body, status, received_at)
        select gen_random_uuid(), ${on.id}, ${workspaceId}, 1, gen_random_uuid(), id,
            ${randomBytes(1704)}, ${randomBytes(340)}, 'waiting', now()
        from made`);
    const { rows } = await db.execute<{ id: string; object: string }>(
        sql`select id, object_id as object from drive_sent_files`,
    );
    for (const { id, object } of rows) {
        const file = sentFileInput(on);
        file.id = id;
        file.object.id = object;
        await d.takenIn(file);
    }
    expect(await offered()).toMatchObject([{ files: count, waiting: 0 }]);
    // Another of the maker's devices is taking one in all the while.
    const late = await d.asked(await d.waiting(on));
    const batch = { status: 'ok', trashed: drive.MAX_NODE_BATCH, more: true };
    expect(await undo(on)).toMatchObject({ ...batch, deleted: 1 });
    expect((await signed.takeIn(late)).status).not.toBe('ok');
    expect(await sent.beginSentFile(sentFileInput(on))).not.toMatchObject({ status: 'ok' });
    expect(await offered()).toMatchObject([{ files: 1 }]);
    expect(await undo(on)).toMatchObject({ trashed: 1, more: false });
    // One change number each, or a device that asks page by page would miss some.
    const seqs = await db
        .select({ seq: driveNodes.changeSeq })
        .from(driveNodes)
        .where(eq(driveNodes.createdLink, on.id));
    expect(new Set(seqs.map(({ seq }) => seq)).size).toBe(count);
}, 60_000);
