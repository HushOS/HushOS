import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    addLinkSeal,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    heldByAddLink,
    onLastConnection,
    resetDatabase,
    sentFileInput,
    setTestAdmin,
} from '../test/helpers';
import { driveWithInbox } from '../test/taking';
import { stopAddLink, updateAddLink } from './add-links';
import { db } from './client';
import * as reports from './reports';
import { driveNodes, driveReportItems, driveReportKeys, driveReports, workspaces } from './schema';

/*
 * The page of a link that lets people add files, reported as a page. The operator gets its title and
 * may end that link. Whoever reports one must not be able to have the folder, or what is in it, taken.
 */

type Setup = Awaited<ReturnType<typeof driveWithInbox>>;
type Link = Awaited<ReturnType<Setup['link']>>;
let d: Setup;
let on: Link;
let workspaceId: string;
let operatorId: string;
beforeEach(async () => {
    await resetDatabase();
    d = await driveWithInbox();
    ({ workspaceId } = d.owner);
    on = await d.link();
    operatorId = (await createTestAccount()).userId;
    await createTestIdentity(operatorId);
    await setTestAdmin(operatorId);
});
afterAll(closeDatabase);

const reporter = randomBytes(32);
type Filing = Parameters<typeof reports.createPageReport>[1];
const filing = (over: Partial<Filing> = {}): Filing => ({
    id: randomUUID(),
    category: 'malware',
    reason: 'It asks for passports.',
    reporterUserId: null,
    reporterEmail: null,
    reporterAddressHash: reporter,
    keys: [{ operatorUserId: operatorId, keyEnvelope: randomBytes(1224) }],
    title: on.title,
    ...over,
});
const visitOf = (link: Link) => sentFileInput(link).visit;
const report = (over?: Partial<Filing>, visit = visitOf(on)) =>
    reports.createPageReport(visit, filing(over));
async function reported() {
    const made = await report();
    if (made.status !== 'ok') throw new Error(made.status);
    return made.report;
}
/* The folder itself, seen some other way. */
function reportFolder(over?: Partial<Filing>) {
    const { title: _title, ...input } = filing(over);
    const { id: nodeId, keyEpoch } = d.inbox;
    const seen = { workspaceId, nodeId, keyEpoch, shareId: null, linkId: on.id };
    return reports.createReport({ ...input, ...seen });
}
async function folderReported() {
    const made = await reportFolder();
    if (made.status !== 'ok') throw new Error(made.status);
    return made.report;
}
const resolve = async (reportId: string, resolution: reports.Resolution) =>
    (await reports.resolveReport(reportId, operatorId, resolution)).status;
const endLink = (reportId: string, hold = true) =>
    resolve(reportId, { status: 'link-ended', hold });
const notes = async (reportId: string) =>
    (await reports.getReport(reportId))!.events.map(({ action, note }) => [action, note]);

test('keeps the title the server had, whose link it is, and nothing of the folder', async () => {
    const row = await reported();
    expect(row).toMatchObject({
        workspaceId,
        linkId: on.id,
        nodeId: null,
        nodeKind: null,
        uploaderUserId: d.owner.userId,
        itemCount: 0,
    });
    expect(row.pageTitle!.equals(on.title)).toBe(true);
    expect(await db.$count(driveReportItems)).toBe(0);
    expect(await reports.listReportsAwaitingEvidence()).toEqual([]);
});

test('is taken only of the page as it is, from somebody on a visit there', async () => {
    // A title of the reporter's own making is never kept, nor one the maker has changed since.
    expect(await report({ title: randomBytes(on.title.length) })).toEqual({ status: 'stale' });
    const other = await d.link();
    const mixed = { ...visitOf(on), linkId: other.id };
    expect(await report({}, mixed)).toEqual({ status: 'gone' });
    const seal = addLinkSeal();
    await updateAddLink({ ...on, linkId: on.id, userId: on.makerUserId, generation: 1, seal });
    expect(await report({ title: seal.title })).toEqual({ status: 'changed' });
    await stopAddLink(workspaceId, other.id, d.owner.userId, null);
    expect(await report({ title: other.title }, visitOf(other))).toEqual({ status: 'gone' });
    // An operator the key isn't sealed to would find a report they can't open.
    const later = (await createTestAccount()).userId;
    await createTestIdentity(later);
    await setTestAdmin(later);
    const visit = { ...visitOf(on), generation: 2 };
    expect(await report({ title: seal.title }, visit)).toEqual({ status: 'operators-changed' });
    expect(await db.$count(driveReports)).toBe(0);
});

test('one person has one open report of a page, beside those of other pages and of the folder', async () => {
    // Seen through a view link whose id is this one's: its maker makes both ids.
    await folderReported();
    const first = await reported();
    expect(await report()).toEqual({ status: 'duplicate', reportId: first.id });
    expect((await report({ reporterAddressHash: randomBytes(32) })).status).toBe('ok');
    const other = await d.link();
    expect((await report({ title: other.title }, visitOf(other))).status).toBe('ok');
});

test('a report’s key is given to another operator on the last free connection', async () => {
    const { id } = await reported();
    const { userId: operatorUserId } = await createTestAccount();
    await createTestIdentity(operatorUserId);
    await setTestAdmin(operatorUserId);
    const keys = [{ operatorUserId, keyEnvelope: randomBytes(1224) }];
    const given = await onLastConnection(() => reports.addReportKeys(id, operatorId, keys));
    expect(given).toEqual({ status: 'ok', added: 1 });
});

describe.each([
    ['a page', (over?: Partial<Filing>): Promise<{ status: string }> => report(over)],
    ['an item', (over?: Partial<Filing>): Promise<{ status: string }> => reportFolder(over)],
])('%s', (_what, file) => {
    test('filed twice at once by one person is one report', async () => {
        // No report is written until both had the time to look for an open one.
        let filed: Promise<{ status: string }[]>;
        await db.transaction(async (tx) => {
            await tx.execute(sql`lock table ${driveReports} in share mode`);
            filed = Promise.all([file(), file()]);
            await new Promise((resolve) => setTimeout(resolve, 500));
        });
        expect((await filed!).map(({ status }) => status).sort()).toEqual(['duplicate', 'ok']);
        expect(await db.$count(driveReports)).toBe(1);
    });

    test('is refused when it names an operator twice', async () => {
        const { keys } = filing();
        expect(await file({ keys: [...keys, ...keys] })).toEqual({ status: 'operators-changed' });
    });

    test('is filed on the last free connection', async () => {
        expect((await onLastConnection(() => file())).status).toBe('ok');
    });
});

test('ends that link, and leaves the folder, what was added, what waits and the other links', async () => {
    const added = await d.takenIn(await d.waiting(on));
    const waits = await d.waiting(on);
    const other = await d.link();
    const { id } = await reported();
    expect(await endLink(id)).toBe('ok');

    expect(await heldByAddLink(on.id)).toEqual(['makerRecord', 'waiting', 'noticesDue']);
    expect(await heldByAddLink(other.id)).toContain('tokenHash');
    await d.takenIn(waits);
    const taken = await db
        .select({ id: driveNodes.id, removedAt: driveNodes.removedAt, at: driveNodes.trashedAt })
        .from(driveNodes)
        .where(eq(driveNodes.workspaceId, workspaceId));
    expect(taken.filter(({ removedAt, at }) => removedAt || at)).toEqual([]);
    expect(taken.map((node) => node.id)).toEqual(expect.arrayContaining([d.inbox.id, added.id]));

    expect((await reports.getReport(id))!.report).toMatchObject({ status: 'removed' });
    expect(await notes(id)).toEqual([
        ['reported', null],
        ['link-ended', 'kept on hold'],
    ]);
    expect(await endLink(id)).toBe('closed');
});

test('never removes an item, nor does the report of an item end one link', async () => {
    const page = await reported();
    for (const nodeIds of [[d.inbox.id], []]) {
        const removal = {
            status: 'removed',
            hold: true,
            nodeIds,
            peoples: 9,
            latest: 1e9,
        } as const;
        expect(await resolve(page.id, removal)).toBe('other-kind');
    }
    expect(await reports.countRemoval(page.id, [d.inbox.id])).toBeNull();
    const folder = await folderReported();
    expect(await endLink(folder.id)).toBe('other-kind');
    expect(await heldByAddLink(on.id)).toContain('tokenHash');
    for (const { id } of [page, folder])
        expect((await reports.getReport(id))!.report.status).toBe('open');
});

test('says so when the link was off already', async () => {
    const { id } = await reported();
    await stopAddLink(workspaceId, on.id, d.owner.userId, null);
    expect(await endLink(id, false)).toBe('ok');
    expect((await notes(id)).at(-1)).toEqual(['link-ended', 'already off']);
});

test('says so when the drive went with its owner’s account', async () => {
    const { id } = await reported();
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    expect(await endLink(id)).toBe('ok');
    expect((await notes(id)).at(-1)).toEqual(['link-ended', 'the drive is gone · kept on hold']);
});

test('closed without a hold, the title and its keys go; held, they stay', async () => {
    const { id } = await reported();
    expect(await endLink(id)).toBe('ok');
    expect((await reports.getReport(id))!.report.pageTitle!.equals(on.title)).toBe(true);
    expect(await db.$count(driveReportKeys)).toBe(1);
    await reports.setReportHold(id, operatorId, false);
    expect((await reports.getReport(id))!.report).toMatchObject({
        pageTitle: null,
        reason: null,
        uploaderEmail: null,
    });
    expect(await db.$count(driveReportKeys)).toBe(0);
    expect(await reports.listReportsForEvidencePurge()).toEqual([]);
});

test('keeps no family folder from going, as the report of an item does', async () => {
    const free = async () =>
        db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(
                and(
                    eq(workspaces.id, workspaceId),
                    reports.unheldWorkspaceCondition(workspaces.id),
                ),
            );
    await reported();
    expect(await free()).toHaveLength(1);
    await folderReported();
    expect(await free()).toHaveLength(0);
});
