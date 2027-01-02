import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    behindRow,
    closeDatabase,
    heldByAddLink,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import { driveWithInbox, MB } from '../test/taking';
import * as links from './add-links';
import { deleteWaitingFile } from './take-in';
import { db } from './client';
import { recordLinkNotices } from './link-notices';
import * as notifications from './notifications';
import { accountDevices, driveAddLinks, notificationEvents } from './schema';
import * as sent from './sent-files';

/*
 * What somebody hears of a link that lets people add files, in their own drive of 100 GB: each thing
 * when it is so and not again. Who hears it in a family is in family-shares.test.ts.
 */

const GB = 1024n * MB;
let d: Awaited<ReturnType<typeof driveWithInbox>>;
let userId: string;
beforeEach(async () => {
    await resetDatabase();
    d = await driveWithInbox();
    ({ userId } = d.owner);
});
afterAll(closeDatabase);

/* What is said now, by kind. */
const said = async () => (await recordedNow()).map(({ kind }) => kind).sort();
const removed = (file: sent.BeginSentFile) =>
    deleteWaitingFile(userId, {
        workspaceId: d.owner.workspaceId,
        linkId: file.visit.linkId,
        id: file.id,
    });
/* A link of its own limit or none, whose files of today have been told of. */
async function quiet(spaceLimit: bigint | null = null) {
    const on = await d.link({ spaceLimit });
    await d.waiting(on);
    expect(await said()).toEqual(['link-files']);
    return on;
}

async function recordedNow() {
    const events: (notifications.RecordedEvent & { kind: string })[] = [];
    await recordLinkNotices(async (some) => events.push(...some));
    return events;
}
/* As if everything so far had been a day ago. */
const aDayOn = () =>
    db
        .update(driveAddLinks)
        .set({ filesToldAt: sql`${driveAddLinks.filesToldAt} - interval '24 hours'` });

describe('new files', () => {
    test('are told of once a day for each link, to its maker, with its ids and no more', async () => {
        const [on, other] = [await d.link(), await d.link()];
        const begun = sentFileInput(on);
        await sent.beginSentFile(begun);
        expect(await said()).toEqual([]);
        await d.waiting(on);
        await d.waiting(on);
        await d.waiting(other);
        expect(await said()).toEqual(['link-files', 'link-files']);
        await d.waiting(on);
        expect(await said()).toEqual([]);

        const events = await db.select().from(notificationEvents);
        expect(events.map((event) => [event.userId, event.data])).toEqual(
            expect.arrayContaining(
                [on, other].map(({ id }) => [
                    userId,
                    { workspaceId: d.owner.workspaceId, nodeId: d.inbox.id, linkId: id },
                ]),
            ),
        );
        // A day later the next file is news again; that a day went by alone isn't.
        await aDayOn();
        expect(await said()).toEqual([]);
        await d.waiting(on);
        expect(await said()).toEqual(['link-files']);
    });

    test('are not told of with notices about shares off, which uses no day up; what fills the storage is', async () => {
        await notifications.putSettings(userId, { shared: false, family: false });
        const on = await d.link({ spaceLimit: null });
        await d.waiting(on, 30n * GB);
        expect(await said()).toEqual(['link-quarter']);
        await notifications.putSettings(userId, { shared: true });
        await d.waiting(on);
        expect(await said()).toEqual(['link-files']);
    });

    test('told of late are told of again a day after that, not a day after they came', async () => {
        const on = await d.link();
        await d.waiting(on);
        await aDayOn();
        expect(await said()).toEqual(['link-files']);
        await d.waiting(on);
        expect(await said()).toEqual([]);
    });

    test('are told of though the link ended meanwhile, for as long as they wait', async () => {
        const [on, emptied] = [await d.link(), await d.link()];
        await d.waiting(on);
        const file = await d.waiting(emptied);
        for (const { id } of [on, emptied])
            expect(await links.stopAddLink(d.owner.workspaceId, id, userId, null)).toBe('ok');
        expect(await removed(file)).toBe('deleted');
        expect((await recordedNow()).map(({ kind, id }) => [kind, id])).toEqual([
            ['link-files', expect.any(String)],
        ]);
        const [event] = await db.select().from(notificationEvents);
        expect(event!.data).toMatchObject({ linkId: on.id });
        expect(await heldByAddLink(on.id)).toEqual(['makerRecord', 'waiting']);
    });
});

describe('the storage', () => {
    test('a quarter and a half of it are each told of once, also when it was emptied and filled again', async () => {
        const on = await quiet();
        const files = [await d.waiting(on, 24n * GB)];
        // On its way it takes space and is nobody's news yet.
        await sent.beginSentFile(sentFileInput(on, { size: 30n * GB }));
        expect(await said()).toEqual([]);
        files.push(await d.waiting(on, GB));
        expect(await said()).toEqual(['link-quarter']);
        // Taken in, it still counts as what the link brought.
        await d.takenIn(files.shift()!);
        files.push(await d.waiting(on, 25n * GB));
        expect(await said()).toEqual(['link-half']);
        for (const file of files) expect(await removed(file)).toBe('deleted');
        await d.waiting(on, 30n * GB);
        expect(await said()).toEqual([]);
    });

    test('past half at once, only that is said', async () => {
        const on = await quiet();
        const large = await d.waiting(on, 60n * GB);
        expect(await said()).toEqual(['link-half']);
        await removed(large);
        await d.waiting(on, 30n * GB);
        expect(await said()).toEqual([]);
    });

    test('two links that take a third each are each told of as what they are', async () => {
        for (const on of [await quiet(), await quiet()]) await d.waiting(on, 30n * GB);
        expect(await said()).toEqual(['link-quarter', 'link-quarter']);
    });
});

describe('no room for a file', () => {
    const refused = async (on: links.CreateAddLink, size: bigint) =>
        expect(await sent.beginSentFile(sentFileInput(on, { size }))).toEqual({ status: 'full' });

    test('in what the link may use is told of once, and again once it was given other room', async () => {
        const on = await quiet(GB);
        const file = await d.waiting(on, GB - MB);
        await refused(on, MB);
        await refused(on, MB);
        expect(await said()).toEqual(['link-full']);
        await removed(file);
        await d.waiting(on, GB - MB);
        await refused(on, MB);
        expect(await said()).toEqual([]);

        const allow = async (spaceLimit: bigint) => {
            const at = { workspaceId: d.owner.workspaceId, linkId: on.id, generation: 1 };
            const changed = await links.updateAddLink({ ...at, userId, spaceLimit });
            expect(changed.status).toBe('ok');
        };
        // Saved with the limit it had, nothing about its room is new.
        await allow(GB);
        await refused(on, 2n * GB);
        expect(await said()).toEqual([]);
        await allow(2n * GB);
        await refused(on, 2n * GB);
        expect(await said()).toEqual(['link-full']);
    });

    test('in the drive is told of too', async () => {
        const on = await quiet();
        await refused(on, 95n * GB);
        expect(await said()).toEqual(['link-full']);
    });

    test('as one ends, its room taken away meanwhile, is told of', async () => {
        const on = await quiet(GB);
        const input = sentFileInput(on, { size: 500n * MB });
        await sent.beginSentFile(input);
        const started = await sent.startReceiving(
            input.visit,
            input.id,
            input.object.id,
            input.box,
        );
        if (started.status !== 'ok') throw new Error(started.status);
        await db
            .update(driveAddLinks)
            .set({ spaceLimit: 200n * MB })
            .where(eq(driveAddLinks.id, on.id));
        expect(await sent.finishReceiving(started.row, 500n * MB)).toEqual({ status: 'full' });
        expect(await said()).toEqual(['link-full']);
    });
});

test('what another process said meanwhile is not said again', async () => {
    const on = await d.link();
    await d.waiting(on);
    const link = {
        text: 'select 1 from drive_add_links where id = $1 for update',
        values: [on.id],
    };
    const recorded = await behindRow(link, recordedNow, (other) =>
        other.query(`update drive_add_links set notices_due = '{}' where id = $1`, [on.id]),
    );
    expect(recorded).toEqual([]);
    expect(await db.$count(notificationEvents)).toBe(0);
});

test('one that fails takes nothing with it that others have to say, and is said the next time', async () => {
    const all = [await d.link(), await d.link(), await d.link()].sort((a, b) =>
        a.id < b.id ? -1 : 1,
    );
    for (const on of all) await d.waiting(on);
    const heard: number[] = [];
    const say = async (events: unknown[]) => heard.push(events.length);
    await db.execute(
        sql.raw(`alter table notification_events add constraint refused_in_test
                 check (data ->> 'linkId' <> '${all[1]!.id}')`),
    );
    try {
        await expect(recordLinkNotices(say)).rejects.toThrow();
    } finally {
        await db.execute(sql`alter table notification_events drop constraint refused_in_test`);
    }
    expect(heard).toEqual([1, 1]);
    await recordLinkNotices(say);
    expect(heard).toEqual([1, 1, 1]);
});

test('a browser is pushed each of them, however close together; an app looks for the rest itself', async () => {
    const devices = await db
        .insert(accountDevices)
        .values([{ userId }, { userId }])
        .returning({ id: accountDevices.id });
    const [browser, phone] = devices.map(({ id }) => id);
    const keys = { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) };
    const webPush = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', ...keys };
    await notifications.putRegistration({ userId, deviceId: browser!, target: { webPush } });
    const handle = 'A'.repeat(43);
    await notifications.putRegistration({ userId, deviceId: phone!, target: { handle } });
    const on = await d.link({ spaceLimit: MB });
    await d.waiting(on);
    await sent.beginSentFile(sentFileInput(on));
    const pushed = await recordedNow();
    expect(pushed.map((event) => [event.kind, event.webPush.length, event.handles.length])).toEqual(
        [
            ['link-files', 1, 1],
            ['link-full', 1, 0],
        ],
    );
});
