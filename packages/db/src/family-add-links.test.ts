import { randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { deletesAccount } from '../test/accounts';
import { documentVersion, linksDocument, linksOf } from '../test/family-links';
import {
    addLinkSeal,
    behindRow,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    heldByAddLink,
    holdOwnWorkspace,
    insertLegacyShare,
    resetDatabase,
    sentFileInput,
    setTestAdmin,
} from '../test/helpers';
import { familyOf, type Family } from '../test/sharing-family';
import * as signed from '../test/signed';
import {
    createAddLink,
    keepAddLink,
    listAddLinks,
    listDriveAddLinks,
    loseAddLink,
    MAX_ADD_LINKS_PER_NODE,
    resolveAddLink,
    stopAddLink,
    updateAddLink,
} from './add-links';
import { db } from './client';
import * as drive from './drive';
import * as groups from './groups';
import { recordLinkNotices } from './link-notices';
import * as rotations from './rotations';
import {
    driveAddLinks,
    driveNodes,
    driveObjectDeletions,
    driveObjects,
    driveSentFiles,
    fileVersions,
    groupHolds,
    notificationEvents,
    users,
    workspaces,
    workspaceStorage,
} from './schema';
import { createPageReport } from './reports';
import { listUnfinishedSentFiles, releaseSentFile, startReceiving } from './sent-files';
import {
    closeTaken,
    deleteWaitingFile,
    listWaitingFiles,
    READ_BACK_MINUTES,
    WAITING_PAGE,
} from './take-in';
import { listUndo, undoLink } from './undo-link';
import { waitingCounts } from './waiting';

/*
 * Links that let people add files to a family's folder, and what they bring, as the family's and no one
 * person's (docs/editable-links-design.md 19): they go on without whoever made them, and any member takes in
 * what came. What the family's setting and a plain member list decide is in family-shares.test.ts.
 */

type Who = { userId: string };
let f: Family;
let to: ReturnType<typeof linksOf>;
beforeEach(async () => {
    await resetDatabase();
    f = await familyOf('everyone');
    to = linksOf(f);
});
afterAll(closeDatabase);

const everyone = [{ name: 'sharing', value: 'everyone' }] as const;
const left = async (who: Who = f.member) =>
    expect((await groups.leaveGroup(f.groupId, who.userId)).status).toBe('left');
/* A manager removes the member, with what they said of their links. */
const removed = async (addLinks?: { keep?: string[]; stop?: string[] }) =>
    expect((await f.next([...everyone], { left: 'removed', addLinks })).status).toBe('ok');
const opens = async (link: { tokenHash: Buffer }) => (await resolveAddLink(link.tokenHash)).status;
const choice = async (id: string) => (await to.row(id)).choice;
const keep = async (who: Who, id: string, since?: Date) =>
    keepAddLink({
        workspaceId: f.areaId,
        linkId: id,
        userId: who.userId,
        since: since ?? (await to.row(id)).choiceSince!,
    });
/* As the link is now, unless it was shown with another choice. */
const stop = async (who: Who, id: string, since?: Date | null) =>
    stopAddLink(
        f.areaId,
        id,
        who.userId,
        since === undefined ? (await to.row(id)).choiceSince : since,
    );
const update = async (who: Who, id: string, over: Partial<Parameters<typeof updateAddLink>[0]>) =>
    updateAddLink({
        workspaceId: f.areaId,
        linkId: id,
        userId: who.userId,
        generation: (await to.row(id)).generation,
        ...over,
    });
/* A link as a device was shown it, for the one that takes its place. */
const shown = async (id: string) => {
    const { generation, title, spaceLimit, expiresAt, choiceSince } = await to.row(id);
    return {
        id,
        generation,
        title: title!,
        spaceLimit,
        expiresAt: expiresAt!,
        since: choiceSince,
    };
};
const at = (file: { id: string; visit: { linkId: string } }) => ({
    workspaceId: f.areaId,
    linkId: file.visit.linkId,
    id: file.id,
});
const waits = async (who: Who, all = true) =>
    (await listWaitingFiles(who.userId, null, all)).rows.map(({ id }) => id).sort();
const sentRows = async () => (await db.select().from(driveSentFiles)).map(({ id }) => id).sort();
const space = async () => {
    const { used, reserved } = (await drive.getStorage(f.areaId))!;
    return { used, reserved };
};
const purge = async (who: Who, nodeId: string) => {
    await drive.trashNode({ workspaceId: f.areaId, nodeId, writer: f.creator.userId });
    // Told of all that waits there.
    const waiting = await waitingCounts(who.userId);
    return (await drive.purgeNode({ workspaceId: f.areaId, nodeId, writer: who.userId, waiting }))
        .status;
};
/* A link of a member's whom no member list names (linksOf, joined), so that they can't make one themself. */
async function madeAs(who: Who) {
    const link = await to.made(f.creator);
    await db
        .update(driveAddLinks)
        .set({ makerUserId: who.userId })
        .where(eq(driveAddLinks.id, link.id));
    return link;
}
/* Long enough ago that any device may see to it. */
const later = () =>
    db
        .update(driveSentFiles)
        .set({
            takenAt: sql`${driveSentFiles.takenAt} - ${READ_BACK_MINUTES + 1} * interval '1 minute'`,
        })
        .where(eq(driveSentFiles.status, 'taken'));
const outsideEditor = () =>
    insertLegacyShare({
        workspaceId: f.areaId,
        nodeId: f.root.id,
        granterUserId: f.creator.userId,
        granteeUserId: f.outsider.userId,
        role: 'editor',
        keyEpoch: f.root.keyEpoch,
        shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
    });

/* A file as it is while its parts still come. */
const OPEN = { status: 'open', completingAt: null, keyEnvelope: null, body: null } as const;

describe('a link whose maker goes', () => {
    test('goes on when they leave, and still when their account is deleted, with a password too', async () => {
        const [link, plain, others] = [
            await to.made(f.member),
            await to.made(f.member, { hasPassword: false }),
            await to.made(f.creator),
        ];
        const before = await to.sent(link);
        await left();
        expect(await choice(link.id)).toBe('left');
        expect(await choice(others.id)).toBeNull();
        const during = await to.sent(link);
        await f.next([...everyone], { left: true });

        expect(await deletesAccount(f.member.userId)).toBe(true);
        const row = await to.row(link.id);
        expect(row).toMatchObject({ makerUserId: null, makerRecord: null, choice: 'left' });
        expect(await resolveAddLink(link.tokenHash)).toMatchObject({
            status: 'ok',
            link: { hasPassword: true, passHash: link.passHash, makerUserId: null },
        });
        const after = await to.sent(link);
        await to.sent(plain);

        // A manager has it to choose, and hears of what comes, there being nobody else to tell.
        expect(await to.seenBy(f.creator, link.id)).toMatchObject({
            makerUserId: null,
            choice: 'left',
            maker: null,
            manage: { files: 3, waiting: 3, title: link.title },
        });
        await recordLinkNotices(async () => {});
        const told = await db
            .select({ kind: notificationEvents.kind, userId: notificationEvents.userId })
            .from(notificationEvents);
        expect(told).toContainEqual({ kind: 'link-files', userId: f.creator.userId });
        expect(told.every(({ userId }) => userId === f.creator.userId)).toBe(true);

        // What was sent counted all along, and any member takes it in.
        const size = before.object.ciphertextSize;
        expect(await space()).toEqual({ used: 4n * size, reserved: 0n });
        const plainMember = await to.joined();
        for (const file of [before, during]) await to.takenIn(plainMember, file);
        await to.takenIn(f.creator, after);
        expect(await space()).toEqual({ used: 4n * size, reserved: 0n });
        expect((await to.row(link.id)).waiting).toBe(0);
        expect(await stop(plainMember, link.id)).toBe('forbidden');
        expect(await stop(f.creator, link.id)).toBe('ok');
        expect(await heldByAddLink(link.id)).toEqual([]);
    });

    test('has only the managers told of what it brings once its maker left, account or not', async () => {
        const [link, own] = [await to.made(f.member), await to.made(f.creator)];
        await left();
        await to.sent(link);
        await to.sent(own);
        await recordLinkNotices(async () => {});
        const told = await db.select().from(notificationEvents);
        expect(told.map(({ kind, userId }) => [kind, userId])).toEqual([
            ['link-files', f.creator.userId],
            ['link-files', f.creator.userId],
        ]);
    });

    test('takes nothing once a manager removed them, an upload under way included, until one is kept', async () => {
        const [link, others] = [await to.made(f.member), await to.made(f.creator)];
        const whole = await to.sent(link);
        const under = await to.sending(link);
        await removed();
        expect(await choice(link.id)).toBe('removed');
        expect(await opens(link)).toBe('held');
        expect(await opens(others)).toBe('ok');
        await expect(to.sent(link)).rejects.toThrow('held');
        expect(await under.finish()).toEqual({ status: 'held' });
        // Its bytes went at once; what was whole before stays, for whoever is there.
        expect(await sentRows()).toEqual([whole.id]);
        expect(await space()).toEqual({ used: whole.object.ciphertextSize, reserved: 0n });
        await to.takenIn(await to.joined(), whole);

        const plainMember = await to.joined();
        expect(await keep(plainMember, link.id)).toEqual({ status: 'forbidden' });
        expect(await opens(link)).toBe('held');
        expect(await keep(f.creator, link.id)).toMatchObject({
            status: 'ok',
            link: { choice: null, choiceSince: null },
        });
        expect(await opens(link)).toBe('ok');
        await to.sent(link);
    });

    test('is let go of by the clean-up with what was on its way when it was shut', async () => {
        const link = await to.made(f.member);
        const { input } = await to.sending(link);
        await db.update(driveSentFiles).set(OPEN);
        expect(await listUnfinishedSentFiles(10)).toEqual([]);
        await removed();
        const [found, ...more] = await listUnfinishedSentFiles(10);
        expect([found?.objectId, more.length]).toEqual([input.object.id, 0]);
        await releaseSentFile(found!);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('never takes in what was on its way when it was shut, though a manager keeps it right after', async () => {
        const size = 1_048_576n;
        const [link, kept] = [
            await to.made(f.member, { spaceLimit: 2n * size }),
            await to.made(f.member),
        ];
        const [first, second] = [
            await to.sending(link, { size }),
            await to.sending(link, { size }),
        ];
        const others = [await to.sending(kept), await to.sending(kept)];
        // Of each two, one the store is at work on, and one whose parts still come.
        const parts = [second.input.id, others[1]!.input.id];
        await db.update(driveSentFiles).set(OPEN).where(inArray(driveSentFiles.id, parts));
        await removed({ keep: [kept.id] });
        expect((await keep(f.creator, link.id)).status).toBe('ok');

        expect(
            await startReceiving(
                second.input.visit,
                second.input.id,
                second.input.object.id,
                second.input.box,
            ),
        ).toEqual({
            status: 'not-found',
        });
        // It is the worker's to let go of, and to close at the store.
        const [open, ...more] = await listUnfinishedSentFiles(10);
        expect([open?.objectId, more]).toEqual([second.input.object.id, []]);
        expect(await first.finish()).toEqual({ status: 'shut' });
        // Nor do they take up any of the link's room until then.
        for (const _ of [1, 2]) await to.sent(link, { size });
        await expect(to.sent(link, { size: 1n })).rejects.toThrow('full');

        // Kept in the removal itself, the other was never shut.
        for (const { input } of others)
            expect(
                (await startReceiving(input.visit, input.id, input.object.id, input.box)).status,
            ).toBe('ok');
        for (const { finish } of others) expect(await finish()).toEqual({ status: 'received' });
    });

    test('nor what was on its way when somebody paused left, or when its entry was found lost', async () => {
        const link = await to.made(f.member);
        const first = await to.sending(link);
        await left();
        await db.update(driveAddLinks).set({ choice: null, choiceSince: null });
        // They left by themself, so it goes on.
        expect(await first.finish()).toEqual({ status: 'received' });
        const second = await to.sending(link);
        await loseAddLink({
            workspaceId: f.areaId,
            linkId: link.id,
            userId: f.creator.userId,
            documentVersion: await documentVersion(f.areaId),
        });
        const paused = await to.joined();
        await to.newKeys();
        const theirs = await madeAs(paused);
        const third = await to.sending(theirs);
        await to.paused(paused);
        await left(paused);
        await db.update(driveAddLinks).set({ choice: null, choiceSince: null });
        for (const { finish } of [second, third])
            expect(await finish()).toEqual({ status: 'shut' });
    });

    test('is answered for in the removal itself: named to be kept it is never shut, to be stopped it ends', async () => {
        const [kept, stopped, unnamed, others] = [
            await to.made(f.member),
            await to.made(f.member),
            await to.made(f.member),
            await to.made(f.creator),
        ];
        const waiting = await to.sent(stopped);
        await removed({ keep: [kept.id], stop: [stopped.id, others.id, randomUUID()] });
        expect(await opens(kept)).toBe('ok');
        expect(await choice(kept.id)).toBeNull();
        expect(await opens(stopped)).toBe('gone');
        expect(await opens(unnamed)).toBe('held');
        // Of somebody else's it says nothing.
        expect(await opens(others)).toBe('ok');
        expect(await waits(f.creator)).toEqual([waiting.id]);
    });

    test('keeps a removal’s claim over an earlier leaving, and a manager who saw that is asked again', async () => {
        const link = await to.made(f.member);
        await left();
        const since = (await to.row(link.id)).choiceSince!;
        await removed();
        expect(await choice(link.id)).toBe('removed');
        expect(await opens(link)).toBe('held');
        expect(await keep(f.creator, link.id, since)).toEqual({ status: 'stale' });
        expect((await keep(f.creator, link.id)).status).toBe('ok');
        expect(await keep(f.creator, link.id, new Date())).toEqual({ status: 'stale' });
    });

    test('is not shut by a removal that lands after they left, once a manager kept it', async () => {
        const [link, kept] = [await to.made(f.member), await to.made(f.member)];
        await left();
        expect((await keep(f.creator, kept.id)).status).toBe('ok');
        await removed();
        expect([await opens(link), await opens(kept)]).toEqual(['held', 'ok']);
    });

    test.each([
        ['is there still', false],
        ['was deleted too', true],
    ])(
        'is shut by a removal that lands after its maker left, whose account %s, and no other’s is',
        async (_, deleted) => {
            const second = await to.joined();
            const [link, kept, stopped] = [
                await to.made(f.member),
                await to.made(f.member),
                await to.made(f.member),
            ];
            const theirs = await madeAs(second);
            if (deleted) expect(await deletesAccount(f.member.userId)).toBe(true);
            else await left();
            expect((await keep(f.creator, kept.id)).status).toBe('ok');
            // Another goes by themself after that, account and all, before any member list says so.
            expect(await deletesAccount(second.userId)).toBe(true);
            const result = await f.next([...everyone], {
                left: 'removed',
                // What the removal was to do with one that was kept since undoes nothing.
                addLinks: { stop: [stopped.id, kept.id, theirs.id] },
                alsoLeft: [second.userId],
            });
            expect(result.status).toBe('ok');
            expect(await choice(link.id)).toBe('removed');
            expect(await choice(kept.id)).toBeNull();
            expect(await choice(theirs.id)).toBe('left');
            expect([await opens(kept), await opens(stopped), await opens(theirs)]).toEqual([
                'ok',
                'gone',
                'ok',
            ]);
        },
    );

    test('says whose going it was only until the member list has it, or it ends', async () => {
        const [link, over] = [await to.made(f.member), await to.made(f.member)];
        await to.sent(over);
        const whose = async (id: string) => (await to.row(id)).departedUserId;
        expect(await whose(link.id)).toBeNull();
        expect(await deletesAccount(f.member.userId)).toBe(true);
        expect([await whose(link.id), await whose(over.id)]).toEqual([
            f.member.userId,
            f.member.userId,
        ]);
        await stop(f.creator, over.id);
        expect(await whose(over.id)).toBeNull();
        await f.next([...everyone], { left: true });
        expect([await whose(link.id), await choice(link.id)]).toEqual([null, 'left']);
    });

    test('is shut by leaving while paused, as by a removal', async () => {
        const link = await to.made(f.member);
        await to.paused(f.member);
        await left();
        expect(await choice(link.id)).toBe('removed');
        expect(await opens(link)).toBe('held');
    });

    test('refuses while its maker is paused, and no one else’s does', async () => {
        const [link, others] = [await to.made(f.member), await to.made(f.creator)];
        const under = await to.sending(link);
        await to.paused(f.member);
        expect([await opens(link), await opens(others)]).toEqual(['held', 'ok']);
        expect(await under.finish()).toEqual({ status: 'held' });
        await db.delete(groupHolds);
        expect(await opens(link)).toBe('ok');
    });

    test('is closed by a suspension while its maker is in the family, and not once they aren’t', async () => {
        const link = await to.made(f.member);
        const suspended = (suspendedAt: Date | null) =>
            db.update(users).set({ suspendedAt }).where(eq(users.id, f.member.userId));
        await suspended(new Date());
        expect(await opens(link)).toBe('gone');
        // They leave with it: from then on the family's word alone counts, whichever came first.
        await left();
        expect(await opens(link)).toBe('ok');
        await suspended(null);
        await suspended(new Date());
        expect(await opens(link)).toBe('ok');
        await to.sent(link);
    });

    test('is a manager’s to keep only while nobody has paused that manager', async () => {
        const link = await to.made(f.member);
        const second = await to.joined(['members']);
        await removed();
        await to.paused(second);
        await expect(keep(second, link.id)).rejects.toThrow(drive.AccessEndedError);
        await db.delete(groupHolds);
        expect((await keep(second, link.id)).status).toBe('ok');
    });

    test.each([
        ['there', false],
        ['gone already', true],
    ])(
        'is turned off, and not kept, by a removal of somebody %s that a paused manager sends',
        async (_, before) => {
            const [kept, stopped] = [await to.made(f.member), await to.made(f.member)];
            if (before) await left();
            const second = await to.joined(['members']);
            await to.paused(f.creator, second);
            await removed({ keep: [kept.id], stop: [stopped.id] });
            expect([await opens(kept), await opens(stopped)]).toEqual(['held', 'gone']);
            expect(await choice(kept.id)).toBe('removed');
            expect((await keep(second, kept.id)).status).toBe('ok');
        },
    );

    test('once its entry is lost it takes nothing until it has a new address, and can’t be kept', async () => {
        const link = await to.made(f.member);
        const lost = async (who: Who, version?: number) =>
            loseAddLink({
                workspaceId: f.areaId,
                linkId: link.id,
                userId: who.userId,
                documentVersion: version ?? (await documentVersion(f.areaId)),
            });
        // Its maker is there, whose device puts it back.
        expect(await lost(f.creator)).toEqual({ status: 'makers' });
        await left();
        expect(await lost(await to.joined())).toEqual({ status: 'forbidden' });
        // The document moved since that device read it: it looks again.
        expect(await lost(f.creator, 0)).toEqual({ status: 'stale' });
        expect(await opens(link)).toBe('ok');
        expect((await lost(f.creator)).status).toBe('ok');
        expect(await opens(link)).toBe('held');
        expect(await keep(f.creator, link.id)).toEqual({ status: 'lost' });
        // Nor does a removal make it one that could be kept.
        await removed({ keep: [link.id] });
        expect(await choice(link.id)).toBe('lost');
        await to.newKeys();
        const anew = await to.made(f.creator, { replaces: await shown(link.id) });
        expect([await opens(link), await opens(anew)]).toEqual(['gone', 'ok']);
    });

    test('stays lost when its maker comes back to the family and is removed', async () => {
        const link = await to.made(f.member);
        await left();
        const documentOf = await documentVersion(f.areaId);
        const at = { workspaceId: f.areaId, linkId: link.id, userId: f.creator.userId };
        expect((await loseAddLink({ ...at, documentVersion: documentOf })).status).toBe('ok');
        await to.cameBack(f.member);
        await removed();
        expect(await choice(link.id)).toBe('lost');
        expect(await keep(f.creator, link.id)).toEqual({ status: 'lost' });
    });

    test('is shut, not ended, by a removal that narrows sharing to managers as well', async () => {
        const link = await to.made(f.member);
        const narrowed = [{ name: 'sharing', value: 'managers' }] as const;
        expect((await f.next([...narrowed], { left: 'removed' })).status).toBe('ok');
        expect(await choice(link.id)).toBe('removed');
        expect((await keep(f.creator, link.id)).status).toBe('ok');
        expect(await opens(link)).toBe('ok');
    });

    test('ends when sharing is turned off, and not when it is narrowed to managers', async () => {
        const [theirs, gone] = [await to.made(f.creator), await to.made(f.member)];
        const waiting = await to.sent(gone);
        await left();
        expect(
            (await f.next([{ name: 'sharing', value: 'managers' }], { left: true })).status,
        ).toBe('ok');
        expect([await opens(theirs), await opens(gone)]).toEqual(['ok', 'ok']);
        expect((await f.next([{ name: 'sharing', value: 'off' }])).status).toBe('ok');
        expect([await opens(theirs), await opens(gone)]).toEqual(['gone', 'gone']);
        // What came is the family's to take in all the same.
        await to.takenIn(f.creator, waiting);
    });

    test('says of no one that they made two whose makers have both gone', async () => {
        const second = await to.joined();
        const [one, two] = [await to.made(f.member), await madeAs(second)];
        await db.delete(users).where(eq(users.id, second.userId));
        await left();
        expect(await choice(one.id)).toBe('left');
        // Its maker is null, as the other's will be: a leaving is of one person's links.
        expect(await choice(two.id)).toBeNull();
        await deletesAccount(f.member.userId);
        await removed();
        expect(await choice(two.id)).toBeNull();
        for (const { id } of [one, two])
            expect(await to.seenBy(f.creator, id)).toMatchObject({
                makerUserId: null,
                maker: null,
            });
    });
});

describe('changing one somebody else made', () => {
    const seal = () => ({ ...addLinkSeal(), makerRecord: null });

    test('a manager gives it a new password, and the maker’s record stays, of the one it is of', async () => {
        const link = await to.made(f.member);
        const file = await to.sent(link);
        expect(await update(f.creator, link.id, { seal: addLinkSeal() })).toEqual({
            status: 'record',
        });
        expect(await update(f.member, link.id, { seal: seal() })).toEqual({ status: 'record' });
        for (const _ of [1, 2])
            expect((await update(f.creator, link.id, { seal: seal() })).status).toBe('ok');
        expect(await to.row(link.id)).toMatchObject({
            generation: 3,
            recordGeneration: 1,
            makerRecord: link.makerRecord,
        });
        // The maker is told which password theirs is of, wherever they are given it.
        expect((await to.seenBy(f.member, link.id))!.maker).toMatchObject({
            generation: 3,
            recordGeneration: 1,
        });
        const [waiting] = (await listWaitingFiles(f.member.userId)).rows;
        expect(waiting).toMatchObject({ id: file.id, record: { generation: 1 } });
        expect((await update(f.member, link.id, { seal: addLinkSeal() })).status).toBe('ok');
        expect(await to.row(link.id)).toMatchObject({ generation: 4, recordGeneration: null });
        // Of a maker who is gone there is no record to say anything of.
        await deletesAccount(f.member.userId);
        await to.newKeys();
        expect((await update(f.creator, link.id, { seal: seal() })).status).toBe('ok');
        expect((await to.row(link.id)).recordGeneration).toBeNull();
        await expect(to.sent(link)).rejects.toThrow('changed');
        await to.sent(link, { generation: 5 });
    });

    test('a folder that is owed new keys has no new link or password meanwhile, and one is still turned off', async () => {
        const link = await to.made(f.creator);
        await db
            .update(workspaces)
            .set({ rotationDueAt: new Date() })
            .where(eq(workspaces.id, f.areaId));
        const owed = { status: 'folder-owed-keys' };
        expect(await createAddLink(await to.given(f.creator))).toEqual(owed);
        expect(
            await createAddLink(await to.given(f.creator, { replaces: await shown(link.id) })),
        ).toEqual(owed);
        expect(await update(f.creator, link.id, { seal: addLinkSeal() })).toEqual(owed);
        expect((await update(f.creator, link.id, { spaceLimit: null })).status).toBe('ok');
        expect(await stop(f.creator, link.id)).toBe('ok');
    });
});

describe('a report of its page', () => {
    test('is about whoever put the title there, and about nobody where that can’t be told', async () => {
        const operatorUserId = (await createTestAccount()).userId;
        await createTestIdentity(operatorUserId);
        await setTestAdmin(operatorUserId);
        const link = await to.made(f.member);
        const reported = async (reporterUserId: string | null = null) => {
            const { title, generation } = await to.row(link.id);
            const { visit } = sentFileInput(link, { generation });
            return createPageReport(visit, {
                id: randomUUID(),
                title: title!,
                category: 'malware',
                reason: 'It asks for passports.',
                reporterUserId,
                reporterEmail: null,
                reporterAddressHash: randomBytes(32),
                keys: [{ operatorUserId, keyEnvelope: randomBytes(1224) }],
            });
        };
        const about = async () => {
            const result = await reported();
            if (result.status !== 'ok') throw new Error(result.status);
            return [result.report.uploaderUserId, result.report.uploaderEmail];
        };
        const change = async (
            who: Who,
            { titleWas, title, seal }: { titleWas?: true; title?: Buffer; seal?: true },
        ) => {
            const row = await to.row(link.id);
            const sealed = addLinkSeal();
            const own = who.userId === f.member.userId;
            const result = await updateAddLink({
                workspaceId: f.areaId,
                linkId: link.id,
                userId: who.userId,
                generation: row.generation,
                spaceLimit: null,
                title,
                titleWas: titleWas && row.title!,
                seal: seal && { ...sealed, makerRecord: own ? sealed.makerRecord : null },
            });
            expect(result.status).toBe('ok');
        };
        const [maker, manager] = [f.member, f.creator].map((who) => [who.userId, who.email]);
        expect(await about()).toEqual(maker);
        // The space alone is no title.
        await change(f.creator, {});
        expect(await about()).toEqual(maker);
        await change(f.creator, { title: randomBytes(442) });
        expect(await about()).toEqual(manager);
        // Never theirs to make, and the maker's by now.
        expect(await reported(f.creator.userId)).toEqual({ status: 'own' });
        expect((await reported(f.member.userId)).status).toBe('ok');
        await change(f.creator, { seal: true, titleWas: true });
        expect(await about()).toEqual(manager);
        // The maker says it is the manager's title still, which nobody here can check.
        await change(f.member, { seal: true, titleWas: true });
        expect(await about()).toEqual([null, null]);
        await change(f.member, { seal: true });
        expect(await about()).toEqual(maker);
        expect(await deletesAccount(f.member.userId)).toBe(true);
        expect(await about()).toEqual([null, null]);
    });
});

describe('the document that goes with one', () => {
    test('is asked for in a family’s folder and refused in My files', async () => {
        const given = await to.given(f.creator);
        expect(await createAddLink({ ...given, document: undefined })).toEqual({
            status: 'document',
        });
        expect(await documentVersion(f.areaId)).toBe(0);
        expect(await createAddLink(given)).toMatchObject({
            status: 'ok',
            document: { version: 1 },
        });
        const own = await createTestAccount();
        await createTestIdentity(own.userId);
        await holdOwnWorkspace(own);
        const range = (await drive.allocateKeyEpochs(own.workspaceId, 1))!;
        const top = await signed.createRoot({
            workspaceId: own.workspaceId,
            userId: own.userId,
            id: randomUUID(),
            envelopes: {
                keyEpoch: range.from,
                parentKeyEpoch: 1,
                keyEnvelope: randomBytes(72),
                metadataEnvelope: randomBytes(100),
            },
        });
        if (top.status !== 'created') throw new Error(top.status);
        const mine = {
            ...given,
            id: randomUUID(),
            tokenHash: randomBytes(32),
            workspaceId: own.workspaceId,
            nodeId: top.root.id,
            makerUserId: own.userId,
        };
        expect(await createAddLink(mine)).toEqual({ status: 'document' });
        expect((await createAddLink({ ...mine, document: undefined })).status).toBe('ok');
    });

    test('lands with the link or not at all', async () => {
        await to.made(f.creator);
        const refused = async (document: ReturnType<typeof linksDocument>, status: string) => {
            const input = await to.given(f.creator, { document });
            expect(await createAddLink(input)).toMatchObject({
                status: 'refused-document',
                put: { status },
            });
            expect(await opens(input)).toBe('gone');
        };
        await refused(linksDocument(0), 'stale');
        await refused({ ...linksDocument(1), keyVersion: 2 }, 'key-changed');
        await refused({ ...linksDocument(1), limits: { kinds: 8, bytes: 100 } }, 'limit');
        expect(await documentVersion(f.areaId)).toBe(1);
        // An id that is taken takes the document back with it.
        const input = await to.made(f.creator);
        const again = { ...input, document: linksDocument(2) };
        expect(await createAddLink(again)).toEqual({ status: 'conflict' });
        expect(await documentVersion(f.areaId)).toBe(2);
    });

    test('a new address ends the old one with the same write, for a manager or its maker, on a full folder too', async () => {
        const old = await to.made(f.member);
        const waiting = await to.sent(old);
        const plainMember = await to.joined();
        await db.insert(driveAddLinks).values(
            await Promise.all(
                Array.from({ length: MAX_ADD_LINKS_PER_NODE - 1 }, async () => {
                    const { document: _, ...row } = await to.given(f.creator);
                    return row;
                }),
            ),
        );
        expect(await createAddLink(await to.given(f.creator))).toEqual({
            status: 'too-many-links',
        });
        // One that can't be, for whatever reason, leaves the old one as it was.
        const stale = await to.given(f.creator, {
            replaces: await shown(old.id),
            document: linksDocument(7),
        });
        expect((await createAddLink(stale)).status).toBe('refused-document');
        expect(await opens(old)).toBe('ok');
        const theirs = await to.given(f.member, { replaces: await shown(old.id) });
        expect((await createAddLink(theirs)).status).toBe('ok');
        expect([await opens(old), await opens(theirs)]).toEqual(['gone', 'ok']);
        expect(await waits(plainMember)).toEqual([waiting.id]);
        expect(
            await createAddLink(await to.given(f.creator, { replaces: await shown(old.id) })),
        ).toEqual({
            status: 'replaced-gone',
        });
        const managers = await to.given(f.creator, { replaces: await shown(theirs.id) });
        expect((await createAddLink(managers)).status).toBe('ok');
        expect(
            await createAddLink(await to.given(f.member, { replaces: await shown(managers.id) })),
        ).toEqual({
            status: 'forbidden',
        });
        expect(await opens(managers)).toBe('ok');
    });

    test('what was decided over an older look at a link undoes nothing that came since', async () => {
        const link = await to.made(f.member);
        const before = await shown(link.id);
        const renew = async (replaces: typeof before) =>
            (await createAddLink(await to.given(f.creator, { replaces }))).status;
        // Its maker gives it a password, and then less space.
        const seal = { ...addLinkSeal(), hasPassword: true };
        expect((await update(f.member, link.id, { seal })).status).toBe('ok');
        expect(await renew(before)).toBe('replaced-changed');
        const locked = await shown(link.id);
        expect((await update(f.member, link.id, { spaceLimit: 200n * 1024n ** 2n })).status).toBe(
            'ok',
        );
        expect(await renew(locked)).toBe('replaced-changed');

        // They leave, and one manager keeps it while another is still deciding.
        await left();
        const waiting = await shown(link.id);
        expect((await keep(f.creator, link.id)).status).toBe('ok');
        await to.newKeys();
        expect(await renew(waiting)).toBe('replaced-changed');
        expect(await stop(f.creator, link.id, waiting.since)).toBe('stale');
        expect(await opens(link)).toBe('ok');
        expect(await renew(await shown(link.id))).toBe('ok');
    });

    test('one shown without a choice isn’t turned off or undone once its maker was removed, until it is shown again', async () => {
        const link = await to.made(f.member);
        const file = await to.sent(link);
        await removed();
        // What is offered to undo names the choice too, and when the last file came, by the server's clock.
        const [offered] = await listUndo(f.areaId, link.nodeId, f.creator.userId);
        const until = offered!.waitingUntil;
        const undo = async (since: Date | null) =>
            (await undoLink(f.areaId, link.id, f.creator.userId, until, since)).status;
        expect(await stop(f.creator, link.id, null)).toBe('stale');
        expect(await undo(null)).toBe('stale');
        expect(await choice(link.id)).toBe('removed');
        expect(await sentRows()).toEqual([file.id]);

        expect(offered!.since).toEqual((await to.row(link.id)).choiceSince);
        expect(await undo(offered!.since)).toBe('ok');
        expect(await sentRows()).toEqual([]);
        // Once it is over it waits for none.
        expect(await undo(offered!.since)).toBe('ok');
    });

    test('still needs those that ended with something nobody has taken in or read back', async () => {
        const [live, waiting, taken, over] = [
            await to.made(f.member),
            await to.made(f.member),
            await to.made(f.member),
            await to.made(f.member),
        ];
        await to.sent(waiting);
        const file = await to.sent(taken);
        const { read } = await to.takenIn(f.creator, file, true);
        for (const { id } of [waiting, taken, over]) await stop(f.creator, id);
        const needed = async () => {
            const { links, ended } = await listDriveAddLinks(f.areaId, f.creator.userId);
            return [links.map(({ id }) => id), ended.map(({ id }) => id).sort()];
        };
        expect(await needed()).toEqual([[live.id], [waiting.id, taken.id].sort()]);
        await closeTaken(f.creator.userId, f.areaId, [read!]);
        expect(await needed()).toEqual([[live.id], [waiting.id]]);
    });

    test('needs one until it has ended, and one that has takes nothing more in', async () => {
        const ended = async () =>
            (await listDriveAddLinks(f.areaId, f.creator.userId)).ended.map(({ id }) => id);
        const [past, stopped] = [await to.made(f.member), await to.made(f.member)];
        const under = await to.sending(stopped);
        // Past its date by one server's clock, and maybe not by another's.
        await db
            .update(driveAddLinks)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .where(eq(driveAddLinks.id, past.id));
        expect(await ended()).toEqual([past.id]);
        // The file on its way through this one is nobody's to open: it doesn't come in any more.
        await stop(f.creator, stopped.id);
        expect(await ended()).toEqual([past.id]);
        expect((await under.finish()).status).not.toBe('received');
        expect(await sentRows()).toEqual([]);
    });

    test('names every one of them in one answer, however many there are', async () => {
        const first = await to.made(f.member);
        const [row] = await db.select().from(driveAddLinks);
        const more = Array.from({ length: 400 }, () => ({
            ...row!,
            id: randomUUID(),
            tokenHash: randomBytes(32),
        }));
        await db.insert(driveAddLinks).values(more);
        const { links } = await listDriveAddLinks(f.areaId, f.creator.userId);
        expect(new Set(links.map(({ id }) => id))).toEqual(
            new Set([first.id, ...more.map(({ id }) => id)]),
        );
    });
});

describe('what was sent to a family', () => {
    test('is any member’s to take in, in its folder, as nobody’s writing and of the day it came', async () => {
        const link = await to.made(f.member);
        const file = await to.sent(link);
        const cameAt = new Date(Date.now() - 5 * 86_400_000);
        await db.update(driveSentFiles).set({ receivedAt: cameAt });
        const plainMember = await to.joined();
        // An app that doesn't know of others' links hears of its own alone, with its maker's record.
        expect(await waits(plainMember, false)).toEqual([]);
        expect(await waits(f.member, false)).toEqual([file.id]);
        const [row] = (await listWaitingFiles(plainMember.userId, null, true)).rows;
        expect(row).toMatchObject({ id: file.id, makerUserId: f.member.userId, record: null });
        expect(
            (await listWaitingFiles(f.member.userId, null, true)).rows[0]!.record!.makerRecord,
        ).toEqual(link.makerRecord);

        const { node } = await to.takenIn(plainMember, file);
        expect(node).toMatchObject({ parentId: f.root.id, createdAt: cameAt });
        const [made] = await db.select().from(driveNodes).where(eq(driveNodes.id, node.id));
        expect(made).toMatchObject({ createdBy: null, createdLink: link.id });
        const [version] = await db
            .select()
            .from(fileVersions)
            .where(eq(fileVersions.nodeId, node.id));
        expect(version).toMatchObject({
            writtenBy: null,
            writerLink: link.id,
            signerId: plainMember.userId,
            readyAt: cameAt,
        });
        // So it isn't theirs to delete for good, as nobody's is but a manager's.
        expect(await purge(plainMember, node.id)).toBe('forbidden');
        expect(await purge(f.creator, node.id)).toBe('ok');
    });

    test('becomes one file when two members’ devices take it in at once, and both are told of it', async () => {
        const file = await to.sent(await to.made(f.member));
        const plainMember = await to.joined();
        const first = await to.asked(f.creator, file);
        // Its ids come from what was sent, so both devices ask for the same ones.
        const second = {
            ...(await to.asked(plainMember, file)),
            version: { ...first.version, contentKeyEnvelope: randomBytes(84) },
        };
        second.node.id = first.node.id;
        const answers = await Promise.all([signed.takeIn(first), signed.takeIn(second)]);
        expect(answers.map(({ status }) => status).sort()).toEqual(['ok', 'taken']);
        for (const input of [first, second])
            expect(await signed.takeIn(input)).toMatchObject({
                status: 'taken',
                node: { id: first.node.id },
            });
        expect(await db.$count(fileVersions)).toBe(1);
        expect(await space()).toEqual({ used: file.object.ciphertextSize, reserved: 0n });
        // Deleted for good, it isn't there for either, and doesn't come back.
        expect(await purge(f.creator, first.node.id)).toBe('ok');
        for (const input of [first, second])
            expect(await signed.takeIn(input)).toEqual({ status: 'gone' });
    });

    test('is out of reach of whoever left, and of somebody the folder is only shared with', async () => {
        const link = await to.made(f.member);
        const [one, two] = [await to.sent(link), await to.sent(link)];
        const { input, read } = await to.takenIn(f.creator, two, true);
        await outsideEditor();
        await removed();
        await later();
        for (const who of [f.member, f.outsider]) {
            expect(await waits(who)).toEqual([]);
            expect(await waits(who, false)).toEqual([]);
            // Their share lets them add files there; what was sent to the family isn't theirs to open.
            for (const asked of [await to.asked(who, one), { ...input, userId: who.userId }]) {
                const answer = await signed.takeIn(asked).catch((error: unknown) => error);
                if (who === f.outsider) expect(answer).toEqual({ status: 'gone' });
                else expect(answer).toBeInstanceOf(drive.AccessEndedError);
            }
            for (const act of [
                () => closeTaken(who.userId, f.areaId, [read!]),
                () => deleteWaitingFile(who.userId, at(one)),
            ]) {
                const answer = await act().catch((error: unknown) => error);
                if (who === f.outsider) expect([0, 'gone']).toContain(answer);
                else expect(answer).toBeInstanceOf(drive.AccessEndedError);
            }
        }
        expect(await waits(f.creator)).toEqual([one.id, two.id].sort());
    });

    test('is listed to a member who is paused, who takes in, closes and deletes none', async () => {
        const link = await to.made(f.creator);
        const [one, two] = [await to.sent(link), await to.sent(link)];
        const { read } = await to.takenIn(f.creator, two, true);
        await to.paused(f.member);
        expect(await waits(f.member)).toEqual([one.id]);
        const asked = await to.asked(f.member, one);
        for (const act of [
            () => signed.takeIn(asked),
            () => closeTaken(f.member.userId, f.areaId, [read!]),
            () => deleteWaitingFile(f.member.userId, at(one)),
        ])
            await expect(act()).rejects.toThrow(drive.AccessEndedError);
        await db.delete(groupHolds);
        expect((await signed.takeIn(asked)).status).toBe('ok');
    });

    test('goes into another folder only where its maker or a manager says so', async () => {
        const link = await to.made(f.member);
        const elsewhere = await f.folder();
        const plainMember = await to.joined();
        const file = await to.sent(link);
        expect(await signed.takeIn(await to.asked(plainMember, file, elsewhere))).toEqual({
            status: 'forbidden',
        });
        for (const [who, sent] of [
            [f.member, file],
            [f.creator, await to.sent(link)],
        ] as const)
            expect(await signed.takeIn(await to.asked(who, sent, elsewhere))).toMatchObject({
                status: 'ok',
                node: { parentId: elsewhere.id },
            });
    });

    test('is deleted instead by the link’s maker or a manager, and by no other member', async () => {
        const link = await to.made(f.member);
        const files = [await to.sent(link), await to.sent(link)];
        const plainMember = await to.joined();
        expect(await deleteWaitingFile(plainMember.userId, at(files[0]!))).toBe('forbidden');
        expect(await deleteWaitingFile(f.member.userId, at(files[0]!))).toBe('deleted');
        expect(await deleteWaitingFile(f.creator.userId, at(files[1]!))).toBe('deleted');
        expect(await deleteWaitingFile(f.creator.userId, at(files[1]!))).toBe('gone');
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('goes with its folder when that is deleted for good', async () => {
        const folder = await f.folder();
        const link = await to.made(f.member, { nodeId: folder.id });
        await to.sent(link);
        expect(await purge(f.creator, folder.id)).toBe('ok');
        expect(await sentRows()).toEqual([]);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('leaves the page of it whole where many links brought many', async () => {
        const link = await to.made(f.member);
        const file = await to.sent(link);
        const [[object], [row]] = [
            await db.select().from(driveObjects),
            await db.select().from(driveSentFiles),
        ];
        const ids = Array.from({ length: WAITING_PAGE }, () => randomUUID());
        await db
            .insert(driveObjects)
            .values(ids.map((id) => ({ ...object!, id, objectKey: `ws/${f.areaId}/${id}` })));
        await db
            .insert(driveSentFiles)
            .values(ids.map((objectId) => ({ ...row!, id: randomUUID(), objectId })));
        const first = await listWaitingFiles(f.creator.userId, null, true);
        expect([first.rows.length, first.more]).toEqual([WAITING_PAGE, true]);
        const rest = await listWaitingFiles(f.creator.userId, first.rows.at(-1)!.objectId, true);
        expect([rest.rows.length, rest.more]).toEqual([1, false]);
        const seen = [...first.rows, ...rest.rows].map(({ objectId }) => objectId);
        expect(new Set(seen)).toEqual(new Set([file.object.id, ...ids]));
    });
});

describe('a file that was taken in and is read back', () => {
    /* One a device took in and hasn't closed, with what any device asks to seal it anew. */
    async function open(who: Who = f.member) {
        const link = await to.made(f.creator);
        const file = await to.sent(link);
        const { input, node, read } = await to.takenIn(who, file, true);
        const mending = async (by: Who, over: Buffer = input.node.envelopes.keyEnvelope) => {
            const anew = await to.asked(by, file);
            return {
                ...anew,
                readBack: true,
                mends: over,
                node: { ...anew.node, id: node.id },
                version: { ...input.version, contentKeyEnvelope: randomBytes(84) },
            };
        };
        return { link, file, input, node, read: read!, mending };
    }
    const nodeRow = async (id: string) =>
        (await db.select().from(driveNodes).where(eq(driveNodes.id, id)))[0]!;

    test('is charged once and waits no more, while what was sent stays until any member closes it', async () => {
        const { link, file, read } = await open();
        const size = file.object.ciphertextSize;
        expect(await sentRows()).toEqual([file.id]);
        expect((await to.row(link.id)).waiting).toBe(0);
        expect((await to.seenBy(f.creator, link.id))!.maker).toMatchObject({
            files: 1,
            bytes: size.toString(),
        });
        expect(await space()).toEqual({ used: size, reserved: 0n });
        expect(await drive.auditUsage()).toEqual([]);
        // It is left to the device that took it in for a while, and then to anybody's.
        expect(await waits(f.creator)).toEqual([]);
        await later();
        expect(await waits(f.creator, false)).toEqual([]);
        const [row] = (await listWaitingFiles(f.creator.userId, null, true)).rows;
        expect(row).toMatchObject({
            id: file.id,
            takenAt: expect.any(Date),
            takenSeq: read.takenSeq,
        });
        const other = await to.joined();
        expect(await closeTaken(other.userId, f.areaId, [read, read])).toBe(1);
        expect(await closeTaken(other.userId, f.areaId, [read])).toBe(0);
        expect(await sentRows()).toEqual([]);
        expect(await db.$count(driveObjects)).toBe(1);
        expect(await space()).toEqual({ used: size, reserved: 0n });
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('goes in with the family’s storage full, as what was sent has counted since it came', async () => {
        const link = await to.made(f.member, { spaceLimit: null });
        const file = await to.sent(link, { size: 1_048_576n });
        const { used } = await space();
        // As when a plan has ended: nothing is left for anything new.
        await db
            .update(workspaceStorage)
            .set({ baseQuotaBytes: used })
            .where(eq(workspaceStorage.workspaceId, f.areaId));
        expect((await drive.getStorage(f.areaId))!.free).toBe(0n);
        await expect(to.sent(link, { size: 1n })).rejects.toThrow('full');
        const { read } = await to.takenIn(f.creator, file, true);
        expect(await closeTaken(f.creator.userId, f.areaId, [read!])).toBe(1);
        expect(await space()).toEqual({ used, reserved: 0n });
    });

    test('counts once towards the space of its link', async () => {
        const size = 1_048_576n;
        const link = await to.made(f.member, { spaceLimit: 2n * size });
        await to.takenIn(f.creator, await to.sent(link, { size }), true);
        await to.sent(link, { size });
        await expect(to.sent(link, { size: 1n })).rejects.toThrow('full');
    });

    test('isn’t let go of by a clean-up that had read it while it was on its way', async () => {
        const link = await to.made(f.member);
        const under = await to.sending(link);
        await db.update(driveSentFiles).set({ completingAt: new Date(Date.now() - 2 * 3_600_000) });
        const [stale] = await listUnfinishedSentFiles(10);
        expect((await under.finish()).status).toBe('received');
        await to.takenIn(f.creator, under.input, true);
        expect(await releaseSentFile(stale!)).toBe(false);
        expect(await sentRows()).toEqual([under.input.id]);
    });

    test('closes only what was taken in, and only that', async () => {
        const link = await to.made(f.creator);
        const file = await to.sent(link);
        const read = to.readOf(file, { takenSeq: 0 });
        expect(await closeTaken(f.creator.userId, f.areaId, [read])).toBe(0);
        expect(await deleteWaitingFile(f.creator.userId, at(file))).toBe('deleted');
        const { file: taken } = await open();
        // Its file has the bytes: there is nothing of it to delete here.
        expect(await deleteWaitingFile(f.creator.userId, at(taken))).toBe('gone');
        expect(await sentRows()).toEqual([taken.id]);
    });

    test('keeps no row for an app that doesn’t read back, nor in My files', async () => {
        const file = await to.sent(await to.made(f.creator));
        // So there is nothing it could close, and it isn't told of any.
        const taken = await signed.takeIn(await to.asked(f.member, file));
        expect(taken).toMatchObject({ status: 'ok', takenSeq: null });
        expect(await sentRows()).toEqual([]);
    });

    test('is sealed anew where it doesn’t open, under the same ids, once for every device that tries', async () => {
        const { file, node, input, mending } = await open();
        const other = await to.joined();
        const [first, second] = [await mending(other), await mending(f.creator)];
        // Not without saying so: a second device that only takes it in is told of the file there is.
        expect((await signed.takeIn({ ...first, mends: undefined })).status).toBe('taken');
        const answers = await Promise.all([signed.takeIn(first), signed.takeIn(second)]);
        expect(answers.map(({ status }) => status).sort()).toEqual(['ok', 'taken']);
        const won = answers[0]!.status === 'ok' ? first : second;
        const row = await nodeRow(node.id);
        expect(row).toMatchObject({
            keyEnvelope: won.node.envelopes.keyEnvelope,
            keyEpoch: won.node.envelopes.keyEpoch,
            metadataSignerId: won.userId,
            createdBy: null,
        });
        const versions = await db
            .select()
            .from(fileVersions)
            .where(eq(fileVersions.nodeId, node.id));
        expect(versions).toHaveLength(1);
        expect(versions[0]).toMatchObject({
            id: input.version.id,
            contentKeyEnvelope: won.version.contentKeyEnvelope,
            objectId: file.object.id,
        });
        expect(await space()).toEqual({ used: file.object.ciphertextSize, reserved: 0n });
        // Read back once more, by whoever sees it does open.
        const again = await signed.takeIn(await mending(other, row.keyEnvelope!));
        if (again.status !== 'ok') throw new Error(again.status);
        const read = to.readOf(file, again);
        expect(await closeTaken(other.userId, f.areaId, [read])).toBe(1);
        const last = await mending(other, (await nodeRow(node.id)).keyEnvelope!);
        expect((await signed.takeIn(last)).status).toBe('taken');
        expect((await nodeRow(node.id)).keyEnvelope).not.toEqual(last.node.envelopes.keyEnvelope);
    });

    test('isn’t closed by whoever read it before it was sealed anew, and is by whoever was told of that', async () => {
        const { file, input, read, mending } = await open();
        const anew = await signed.takeIn(await mending(f.creator));
        if (anew.status !== 'ok') throw new Error(anew.status);
        // The first device's answer comes only now.
        expect(await closeTaken(f.member.userId, f.areaId, [read])).toBe(0);
        expect(await sentRows()).toEqual([file.id]);
        // Asked again, it is told of the file as it is, and what to close that with.
        const told = await signed.takeIn({ ...input, readBack: true });
        expect(told).toMatchObject({ status: 'taken', takenSeq: anew.takenSeq });
        const now = to.readOf(file, anew);
        expect(await closeTaken(f.member.userId, f.areaId, [now])).toBe(1);
        expect(await signed.takeIn(input)).toMatchObject({ status: 'taken', takenSeq: null });
    });

    test('isn’t closed by an answer about an earlier drop of the same id', async () => {
        const { file, input, node, read } = await open();
        expect(await closeTaken(f.member.userId, f.areaId, [read])).toBe(1);
        // Its sender chose the id, and may again.
        const on = {
            id: file.visit.linkId,
            workspaceId: f.areaId,
            tokenHash: file.visit.tokenHash,
        };
        const next = await to.sent(on, { id: file.id });
        const { read: second } = await to.takenIn(f.creator, next, true);
        for (const late of [read, { ...second!, objectId: read.objectId }])
            expect(await closeTaken(f.member.userId, f.areaId, [late])).toBe(0);
        // Asked again for the first, it is told of that file, and of nothing to close it with.
        expect(await signed.takeIn({ ...input, readBack: true })).toMatchObject({
            status: 'taken',
            node: { id: node.id },
            takenSeq: null,
        });
        expect(await sentRows()).toEqual([next.id]);
    });

    test('is closed all the same by whoever read it before it was renamed', async () => {
        const { node, read } = await open();
        await signed.renameNode(
            {
                workspaceId: f.areaId,
                nodeId: node.id,
                userId: f.creator.userId,
                metadataVersion: 1,
                keyEpoch: node.keyEpoch,
                metadataEnvelope: randomBytes(100),
            },
            { name: 'saved' },
        );
        expect((await nodeRow(node.id)).changeSeq).not.toBe(read.takenSeq);
        expect(await closeTaken(f.member.userId, f.areaId, [read])).toBe(1);
    });

    test('goes with the file once that is deleted for good, though a copy keeps the bytes', async () => {
        const { link, node, file } = await open();
        const range = (await drive.allocateKeyEpochs(f.areaId, 1))!;
        const copying = {
            workspaceId: f.areaId,
            userId: f.creator.userId,
            sourceNodeId: node.id,
            sourceVersionId: node.currentVersionId!,
            node: {
                id: randomUUID(),
                parentId: f.root.id,
                envelopes: {
                    keyEpoch: range.from,
                    parentKeyEpoch: f.root.keyEpoch,
                    keyEnvelope: randomBytes(72),
                    metadataEnvelope: randomBytes(100),
                },
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        };
        expect((await signed.copyFile(copying, signed.SAVED)).status).toBe('ok');
        expect(await sentRows()).toEqual([file.id]);
        await stop(f.creator, link.id);
        expect(await purge(f.creator, node.id)).toBe('ok');
        expect(await db.$count(driveObjects)).toBe(1);
        expect(await sentRows()).toEqual([]);
        // So the folder's document needs nothing for it any more.
        expect((await listDriveAddLinks(f.areaId, f.creator.userId)).ended).toEqual([]);
    });

    test('needs a key epoch of its own and the folder it is in', async () => {
        const { node, mending } = await open();
        const good = await mending(f.creator);
        const elsewhere = await f.folder();
        const same = structuredClone(good);
        same.node.envelopes = {
            ...good.node.envelopes,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(100),
            keyEpoch: (await nodeRow(node.id)).keyEpoch!,
        };
        const moved = {
            ...good,
            node: {
                ...good.node,
                parentId: elsewhere.id,
                envelopes: { ...good.node.envelopes, parentKeyEpoch: elsewhere.keyEpoch },
            },
        };
        const mends = good.mends;
        for (const asked of [{ ...same, mends }, moved])
            expect(await signed.takeIn(asked)).toEqual({ status: 'stale' });
        expect((await signed.takeIn(good)).status).toBe('ok');
    });

    test('is nobody’s to seal anew once somebody has renamed it', async () => {
        const { file, node, mending } = await open();
        const renamed = await signed.renameNode(
            {
                workspaceId: f.areaId,
                nodeId: node.id,
                userId: f.creator.userId,
                metadataVersion: 1,
                keyEpoch: node.keyEpoch,
                metadataEnvelope: randomBytes(100),
            },
            { name: 'saved' },
        );
        expect(renamed.status).toBe('ok');
        expect(await signed.takeIn(await mending(f.member))).toEqual({ status: 'changed' });
        expect(await sentRows()).toEqual([file.id]);
    });

    test('is not stuck once a key change found it as it is: the bytes stay, and a manager can delete it', async () => {
        const { file, node, mending } = await open();
        const active = await rotations.startRotation({
            workspaceId: f.areaId,
            nodeId: node.id,
            startedBy: f.creator.userId,
        });
        if (!('rotation' in active) || !active.rotation) throw new Error(active.status);
        const keyEnvelope = randomBytes(72);
        const [result] = await signed.rotateNodes(
            {
                workspaceId: f.areaId,
                rootId: node.id,
                userId: f.creator.userId,
                targetEpoch: active.rotation.targetEpoch,
                nodes: [
                    {
                        id: node.id,
                        changeSeq: (await nodeRow(node.id)).changeSeq!,
                        parentKeyEpoch: f.root.keyEpoch,
                        keyEnvelope,
                        rotated: {
                            metadataEnvelope: randomBytes(100),
                            versions: [
                                {
                                    id: node.currentVersionId!,
                                    contentKeyEnvelope: randomBytes(84),
                                },
                            ],
                            shares: [],
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            },
            { name: 'saved', version: 'saved' },
        );
        expect(result!.status).toBe('ok');
        for (const over of [undefined, keyEnvelope])
            expect(await signed.takeIn(await mending(f.creator, over))).toEqual({
                status: 'changed',
            });
        // It goes on being listed, and nothing the worker looks through has it.
        await later();
        const [row] = (await listWaitingFiles(f.creator.userId, null, true)).rows;
        expect(row).toMatchObject({ id: file.id, takenNodeId: node.id });
        await db.update(driveSentFiles).set({ createdAt: new Date(0) });
        expect(await listUnfinishedSentFiles(10)).toEqual([]);
        await releaseSentFile({
            objectId: file.object.id,
            linkId: file.visit.linkId,
            workspaceId: f.areaId,
        } as Parameters<typeof releaseSentFile>[0]);
        expect(await db.$count(driveObjectDeletions)).toBe(0);
        expect((await db.select().from(driveObjects)).map(({ id }) => id)).toEqual([
            file.object.id,
        ]);

        expect(await purge(f.creator, node.id)).toBe('ok');
        expect(await sentRows()).toEqual([]);
        expect(await db.$count(driveObjects)).toBe(0);
        expect(await db.$count(driveObjectDeletions)).toBe(1);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
        expect(await waits(f.creator)).toEqual([]);
    });

    test('keeps the file and its bytes when its link’s folder is deleted for good after it was moved out', async () => {
        const folder = await f.folder();
        const link = await to.made(f.creator, { nodeId: folder.id });
        const file = await to.sent(link);
        const asked = await to.asked(f.creator, file);
        const taken = await signed.takeIn({ ...asked, readBack: true });
        if (taken.status !== 'ok') throw new Error(taken.status);
        expect(await purge(f.creator, folder.id)).toBe('ok');
        expect(await sentRows()).toEqual([]);
        expect(await db.$count(driveObjects)).toBe(1);
        expect(await space()).toEqual({ used: file.object.ciphertextSize, reserved: 0n });
    });
});

describe('at the same moment', () => {
    test('a removal while an upload completes: the upload finds the link shut', async () => {
        const link = await to.made(f.member);
        const { finish } = await to.sending(link);
        // The removal holds the family's folder, and has shut the link by the time it lets go.
        const answer = await behindRow(
            {
                text: 'select 1 from workspaces where id = $1 for no key update',
                values: [f.areaId],
            },
            finish,
            (other) =>
                other.query(
                    `update drive_add_links set choice = 'removed', choice_since = now() where id = $1`,
                    [link.id],
                ),
        );
        expect(answer).toEqual({ status: 'held' });
        expect(await sentRows()).toEqual([]);
    });

    test('a removal and an upload that both go for it end in one of two ways, and in no deadlock', async () => {
        for (let round = 0; round < 4; round++) {
            await resetDatabase();
            f = await familyOf('everyone');
            to = linksOf(f);
            const link = await to.made(f.member);
            const { input, finish } = await to.sending(link);
            const [{ status }] = await Promise.all([finish(), removed()]);
            expect(await opens(link)).toBe('held');
            if (status === 'received') expect(await waits(f.creator)).toEqual([input.id]);
            else expect([status, await sentRows()]).toEqual(['held', []]);
        }
    });

    test('a member who is removed while their device takes one in: it is refused, and waits for the others', async () => {
        const file = await to.sent(await to.made(f.creator));
        const asked = await to.asked(f.member, file);
        const answer = behindRow(
            {
                text: 'select 1 from workspaces where id = $1 for no key update',
                values: [f.areaId],
            },
            () => signed.takeIn(asked),
            (other) =>
                other.query(
                    `update group_memberships set state = 'left', left_at = now() where group_id = $1 and user_id = $2`,
                    [f.groupId, f.member.userId],
                ),
        );
        await expect(answer).rejects.toThrow(drive.AccessEndedError);
        expect(await waits(f.creator)).toEqual([file.id]);
    });

    test('two links made over the same document: one is asked to read it again', async () => {
        const inputs = [await to.given(f.creator), await to.given(f.member)];
        const statuses = (await Promise.all(inputs.map(createAddLink))).map(({ status }) => status);
        expect(statuses.sort()).toEqual(['ok', 'refused-document']);
        expect(await documentVersion(f.areaId)).toBe(1);
        expect(await listAddLinks(f.areaId, f.root.id, f.creator.userId)).toHaveLength(1);
    });
});
