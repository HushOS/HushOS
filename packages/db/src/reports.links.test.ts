import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    heldByAddLink,
    resetDatabase,
    sentFileInput,
    setTestAdmin,
} from '../test/helpers';
import * as signed from '../test/signed';
import { driveWithInbox, MB } from '../test/taking';
import { db } from './client';
import * as drive from './drive';
import * as reports from './reports';
import { driveNodes } from './schema';

/*
 * Reports of a folder strangers can add to: the operator sees what came through a link, and takes
 * that. Somebody who adds something illegal and then reports the folder must not have the owner's
 * own files removed with it.
 */

type Setup = Awaited<ReturnType<typeof driveWithInbox>>;
type Link = Awaited<ReturnType<Setup['link']>>;
type Item = { id: string; keyEpoch: number };
let d: Setup;
let on: Link;
let workspaceId: string;
let userId: string;
let operatorId: string;
beforeEach(async () => {
    await resetDatabase();
    d = await driveWithInbox();
    ({ workspaceId, userId } = d.owner);
    on = await d.link();
    operatorId = (await createTestAccount()).userId;
    await createTestIdentity(operatorId);
    await setTestAdmin(operatorId);
});
afterAll(closeDatabase);

const sentIn = async () => d.takenIn(await d.waiting(on));
const at = (nodeId: string) => ({ workspaceId, nodeId, writer: userId });
/* A version somebody uploads onto a file, still open. */
async function saving(onto: Awaited<ReturnType<typeof sentIn>>) {
    const { object, multipartId, expiresAt } = sentFileInput(on);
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
    return async () => {
        await drive.startCompleting(workspaceId, begun.uploadId);
        const { status } = await drive.finishCompleting(workspaceId, begun.uploadId, MB);
        expect(status).toBe('published');
    };
}
async function renamed({ id, keyEpoch }: Item) {
    const metadataEnvelope = randomBytes(100);
    const given = {
        workspaceId,
        nodeId: id,
        userId,
        keyEpoch,
        metadataEnvelope,
        metadataVersion: 1,
    };
    expect((await signed.renameNode(given, signed.SAVED)).status).toBe('ok');
}
async function report({ id, keyEpoch }: Item) {
    const made = await reports.createReport({
        id: randomUUID(),
        workspaceId,
        nodeId: id,
        keyEpoch,
        linkId: null,
        shareId: null,
        category: 'other',
        reason: 'Look at this.',
        reporterUserId: null,
        reporterEmail: null,
        reporterAddressHash: randomBytes(32),
        keys: [{ operatorUserId: operatorId, keyEnvelope: randomBytes(1224) }],
    });
    if (made.status !== 'ok') throw new Error(made.status);
    return made.report.id;
}
const remove = async (reportId: string, peoples: number, ...items: { id: string }[]) => {
    const nodeIds = items.map(({ id }) => id);
    const resolution = { status: 'removed', hold: true, nodeIds, peoples } as const;
    return (await reports.resolveReport(reportId, operatorId, resolution)).status;
};
const row = async ({ id }: { id: string }) =>
    (await db.select().from(driveNodes).where(eq(driveNodes.id, id)))[0]!;
const removed = async (item: { id: string }) => (await row(item)).removedAt !== null;
const marks = async (reportId: string) =>
    new Map((await reports.getReport(reportId))!.marked.map((mark) => [mark.nodeId, mark]));

test('a report says of each file whether a link wrote what it holds, and who touched it since', async () => {
    const [untouched, named, written] = [await sentIn(), await sentIn(), await sentIn()];
    await renamed(named);
    await (
        await saving(written)
    )();
    const own = await d.folder(d.inbox);
    const reportId = await report(d.inbox);

    const said = await marks(reportId);
    expect(said.get(untouched.id)).toMatchObject({ linkWrote: true, linkAlone: true });
    expect(said.get(named.id)).toMatchObject({ linkWrote: true, linkAlone: false });
    // What a person wrote over it is that person's; so is the folder they made.
    for (const { id } of [written, own, d.inbox]) expect(said.has(id)).toBe(false);

    // As it was then: what happens afterwards changes nothing of it.
    await renamed(untouched);
    expect((await marks(reportId)).get(untouched.id)).toMatchObject({ linkAlone: true });
});

test('whose Drive it is may report what a link wrote, not what they wrote over it themselves', async () => {
    const file = await sentIn();
    expect(await reports.cameThroughLink(file.id)).toBe(true);
    // The folder is theirs, whatever is in it.
    expect(await reports.cameThroughLink(d.inbox.id)).toBe(false);
    await (
        await saving(file)
    )();
    expect(await reports.cameThroughLink(file.id)).toBe(false);
});

describe('removing', () => {
    test('what came through the link leaves the folder, the rest of it, the link and what waits', async () => {
        const [bad, good] = [await sentIn(), await sentIn()];
        const own = await d.folder(d.inbox);
        const waits = await d.waiting(on);
        const held = await heldByAddLink(on.id);
        const reportId = await report(d.inbox);

        expect(await reports.countPeoples(reportId, [bad.id])).toBe(0);
        expect(await remove(reportId, 0, bad)).toBe('ok');
        expect(await removed(bad)).toBe(true);
        for (const item of [d.inbox, own, good]) expect(await removed(item)).toBe(false);
        expect(await heldByAddLink(on.id)).toEqual(held);
        await d.takenIn(waits);

        const found = (await reports.getReport(reportId))!;
        expect(found.report.status).toBe('removed');
        expect(
            found.marked.flatMap(({ nodeId, removedAt }) => (removedAt ? [nodeId] : [])),
        ).toEqual([bad.id]);
        expect((await drive.restoreNode({ workspaceId, nodeId: bad.id })).status).toBe('removed');
    });

    test('of the folder says how many items people put there, and is refused once there are more', async () => {
        const [untouched, named, written, open] = [
            await sentIn(),
            await sentIn(),
            await sentIn(),
            await sentIn(),
        ];
        await renamed(named);
        const inTrash = await d.folder(d.inbox);
        await d.folder(inTrash);
        await drive.trashNode(at(inTrash.id));
        const purged = await d.folder(d.inbox);
        await drive.trashNode(at(purged.id));
        await drive.purgeNode(at(purged.id));
        const reportId = await report(d.inbox);
        // The folder, the one in its Trash and what is in that; not one deleted for good.
        const count = () => reports.countPeoples(reportId, [d.inbox.id]);
        expect(await count()).toBe(3);
        await (
            await saving(written)
        )();
        expect(await count()).toBe(4);
        // Being written counts as well: the person would lose it as it arrives.
        await saving(open);
        expect(await count()).toBe(5);

        expect(await remove(reportId, 4, d.inbox)).toBe('more-peoples');
        for (const item of [d.inbox, untouched]) expect(await removed(item)).toBe(false);
        expect((await reports.getReport(reportId))!.report.status).toBe('open');
        expect(await remove(reportId, 5, d.inbox)).toBe('ok');
        expect(await removed(d.inbox)).toBe(true);
        expect(await heldByAddLink(on.id)).toEqual([]);
    });

    test('takes nothing that isn’t in the report, however the others are', async () => {
        const [bad, elsewhere] = [await sentIn(), await d.folder(d.top)];
        const reportId = await report(d.inbox);
        const later = await sentIn();
        for (const other of [elsewhere, later, d.top, { id: randomUUID() }]) {
            expect(await reports.countPeoples(reportId, [bad.id, other.id])).toBeNull();
            expect(await remove(reportId, 100, bad, other)).toBe('not-in-report');
        }
        expect(await removed(bad)).toBe(false);
        expect((await reports.getReport(reportId))!.report.status).toBe('open');
    });

    test('takes a folder with what is in it once, though both are named, and moves each one’s change', async () => {
        const inner = await d.folder(d.inbox);
        const within = await d.folder(inner);
        const file = await sentIn();
        const reportId = await report(d.inbox);
        const { changeSeq: before } = await row(file);
        expect(await remove(reportId, 2, within, inner, file)).toBe('ok');
        const events = (await reports.getReport(reportId))!.events.map(({ note }) => note);
        expect(events).toContain('2 removed, 0 shares and 0 links revoked');
        expect(await removed(within)).toBe(false);
        // Each has a number of its own: an app that reads on from one doesn't miss the other.
        const seqs = await Promise.all(
            [inner, file].map(async (item) => (await row(item)).changeSeq),
        );
        expect(new Set([before, ...seqs]).size).toBe(3);
        expect(Math.min(...seqs.map(Number))).toBeGreaterThan(Number(before));
    });
});
