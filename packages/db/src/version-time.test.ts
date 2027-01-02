import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

import { closeDatabase, resetDatabase, setTestMember } from '../test/helpers';
import { ago, familyPays, personPays, waited } from '../test/keep-versions';
import { DAY, familyWith, GIB, person, type Place } from '../test/space';
import { db } from './client';
import { lockWorkspace } from './drive';
import {
    driveVersionSettings,
    groupHolds,
    groupMemberships,
    groups,
    storageEntitlements,
} from './schema';
import { chooseVersionTime, readVersionTime } from './version-time';

/* Choosing how long earlier versions are kept, and what somebody is told of it (docs/version-history-design.md 1). */
beforeEach(resetDatabase);
afterAll(closeDatabase);

const plan = (days: number, more: object = {}) => ({
    until: new Date(Date.now() + days * DAY),
    quotaBytes: 100n * GIB,
    ...more,
});
const read = async ({ workspaceId }: Place, userId: string) =>
    (await readVersionTime(workspaceId, userId))!;
const settings = () => db.select().from(driveVersionSettings);
/* As if whatever a row says had been written so many days ago. */
const later = (days: number) =>
    db.update(driveVersionSettings).set({
        changedAt: sql`${driveVersionSettings.changedAt} - make_interval(days => ${days})`,
        planGoneAt: sql`${driveVersionSettings.planGoneAt} - make_interval(days => ${days})`,
    });

test('somebody’s own files: a year until they choose, a longer time at once, a shorter one after a day', async () => {
    const ana = await person(GIB);
    await personPays(ana.userId, plan(100));
    const choose = (keep: '30 days' | '1 year' | '10 years') =>
        chooseVersionTime(ana.workspaceId, ana.userId, keep);
    const at = { changesAt: null, goesAt: null, mayChoose: true };
    expect(await read(ana, ana.userId)).toEqual({ chosen: '1 year', now: '1 year', ...at });
    // Nothing written down for having looked.
    expect(await settings()).toEqual([]);

    expect(await choose('10 years')).toBe('ok');
    expect(await read(ana, ana.userId)).toEqual({ chosen: '10 years', now: '10 years', ...at });

    const before = Date.now();
    expect(await choose('30 days')).toBe('ok');
    const now = await read(ana, ana.userId);
    expect(now).toMatchObject({ chosen: '30 days', now: '10 years' });
    expect(Math.abs(now.changesAt! - before - DAY)).toBeLessThan(60_000);
    await later(1);
    expect(await read(ana, ana.userId)).toEqual({ chosen: '30 days', now: '30 days', ...at });
});

describe('a family', () => {
    test('any manager chooses, for all of its folders; the others see it and can’t', async () => {
        const { ana, ben, folder } = await familyWith(10n * GIB);
        expect(await chooseVersionTime(folder.workspaceId, ben.userId, '10 years')).toBe(
            'forbidden',
        );
        expect(await settings()).toEqual([]);
        expect(await read(folder, ben.userId)).toMatchObject({ now: '1 year', mayChoose: false });
        expect(await chooseVersionTime(folder.workspaceId, ana.userId, '10 years')).toBe('ok');
        expect(await read(folder, ben.userId)).toMatchObject({ now: '10 years', mayChoose: false });
        expect(await read(folder, ana.userId)).toMatchObject({ now: '10 years', mayChoose: true });
        // A member's own files have a time of their own.
        expect(await read(ben, ben.userId)).toMatchObject({ chosen: '1 year', mayChoose: true });
    });

    test('a manager whose changes are paused can’t choose, and isn’t told that they can', async () => {
        const { ana, ben, folder, groupId } = await familyWith(10n * GIB);
        const pause = (until: ReturnType<typeof sql>) =>
            db
                .insert(groupHolds)
                .values({
                    groupId,
                    userId: ana.userId,
                    heldBy: ben.userId,
                    expiresAt: until,
                })
                .onConflictDoUpdate({
                    target: [groupHolds.groupId, groupHolds.userId],
                    set: { expiresAt: until },
                });
        await pause(sql`now() + interval '1 hour'`);
        expect((await read(folder, ana.userId)).mayChoose).toBe(false);
        await expect(
            chooseVersionTime(folder.workspaceId, ana.userId, '10 years'),
        ).rejects.toMatchObject({ reason: 'held' });
        // Her own files are no matter of the family's.
        expect((await read(ana, ana.userId)).mayChoose).toBe(true);
        await pause(ago('1 second'));
        expect((await read(folder, ana.userId)).mayChoose).toBe(true);
        expect(await chooseVersionTime(folder.workspaceId, ana.userId, '10 years')).toBe('ok');
    });

    test('whoever stops managing it as they choose has chosen nothing', async () => {
        const { ana, folder, groupId } = await familyWith(10n * GIB);
        let choosing!: Promise<string>;
        await db.transaction(async (tx) => {
            await lockWorkspace(tx, folder.workspaceId);
            await tx
                .update(groupMemberships)
                .set({ roles: [] })
                .where(
                    and(
                        eq(groupMemberships.groupId, groupId),
                        eq(groupMemberships.userId, ana.userId),
                    ),
                );
            choosing = chooseVersionTime(folder.workspaceId, ana.userId, '10 years');
            await waited();
        });
        expect(await choosing).toBe('forbidden');
        expect(await settings()).toEqual([]);
    });

    test('a change to the family beside the first choice there is: both are done', async () => {
        const { ana, folder, groupId } = await familyWith(10n * GIB);
        let choosing!: Promise<string>;
        await db.transaction(async (tx) => {
            await tx.select().from(groups).where(eq(groups.id, groupId)).for('update');
            choosing = chooseVersionTime(folder.workspaceId, ana.userId, '10 years');
            let over = false;
            void choosing.finally(() => (over = true)).catch(() => {});
            await waited(() => over);
            // As a departure does: the family's row, then its folders.
            await lockWorkspace(tx, folder.workspaceId);
        });
        expect(await choosing).toBe('ok');
    });

    test('whose plan can’t be read says so, and nothing is chosen', async () => {
        const { ana, folder, groupId } = await familyWith(10n * GIB);
        await chooseVersionTime(folder.workspaceId, ana.userId, '10 years');
        await familyPays(groupId, plan(100, { unread: true }));
        expect(await read(folder, ana.userId)).toEqual({
            chosen: '10 years',
            now: null,
            changesAt: null,
            goesAt: null,
            mayChoose: false,
        });
        expect(await chooseVersionTime(folder.workspaceId, ana.userId, '30 days')).toBe('unknown');
        expect((await settings())[0]!.keep).toBe('10 years');
    });
});

test('a shorter time chosen just before the plan ended still says when it begins to count', async () => {
    const ana = await person(GIB);
    await personPays(ana.userId, plan(100));
    await chooseVersionTime(ana.workspaceId, ana.userId, '10 years');
    await chooseVersionTime(ana.workspaceId, ana.userId, '30 days');
    const { changesAt } = await read(ana, ana.userId);
    await personPays(ana.userId, null);
    await db.update(driveVersionSettings).set({ planGoneAt: sql`now()` });
    expect(await read(ana, ana.userId)).toMatchObject({ now: '10 years', changesAt });
    // Nothing of it counts any more once the plan is long gone.
    await db
        .update(storageEntitlements)
        .set({ startsAt: ago('100 days'), expiresAt: ago('40 days'), revokedAt: null });
    await db
        .update(driveVersionSettings)
        .set({ planGoneAt: ago('40 days'), toldAt: ago('40 days') });
    expect(await read(ana, ana.userId)).toMatchObject({ now: '30 days', changesAt: null });
});

test('without a plan nothing can be chosen, and what was counts again with the next', async () => {
    const ana = await person(GIB);
    expect(await chooseVersionTime(ana.workspaceId, ana.userId, '10 years')).toBe('no-plan');
    expect(await read(ana, ana.userId)).toMatchObject({ now: '30 days', mayChoose: false });

    await personPays(ana.userId, plan(100));
    await chooseVersionTime(ana.workspaceId, ana.userId, '10 years');
    await personPays(ana.userId, null);
    expect(await chooseVersionTime(ana.workspaceId, ana.userId, '30 days')).toBe('no-plan');
    // The worker saw the end of it, and nobody has been told: nothing says yet when any go.
    await db.update(driveVersionSettings).set({ planGoneAt: ago('11 days') });
    expect(await read(ana, ana.userId)).toMatchObject({ now: '10 years', goesAt: null });
    // Told ten days ago: it goes on as it was for twenty more.
    await db.update(driveVersionSettings).set({ toldAt: ago('10 days') });
    await db
        .update(storageEntitlements)
        .set({ startsAt: ago('100 days'), expiresAt: ago('12 days'), revokedAt: null });
    const ending = await read(ana, ana.userId);
    expect(ending).toMatchObject({ now: '10 years', mayChoose: false });
    expect(Math.abs(ending.goesAt! - Date.now() - 20 * DAY)).toBeLessThan(60_000);
    // And forty days ago.
    await db
        .update(storageEntitlements)
        .set({ startsAt: ago('100 days'), expiresAt: ago('40 days'), revokedAt: null });
    await db
        .update(driveVersionSettings)
        .set({ planGoneAt: ago('40 days'), toldAt: ago('40 days') });
    expect(await read(ana, ana.userId)).toMatchObject({
        chosen: '10 years',
        now: '30 days',
        goesAt: null,
    });

    await personPays(ana.userId, plan(100));
    expect(await read(ana, ana.userId)).toMatchObject({
        chosen: '10 years',
        now: '10 years',
        mayChoose: true,
    });
});

test('a choice made beside another than is chosen by now changes nothing, and one that names none is as before', async () => {
    const ana = await person(GIB);
    await personPays(ana.userId, plan(100));
    type Time = '30 days' | '1 year' | '10 years';
    const choose = (keep: Time, shown?: Time) =>
        chooseVersionTime(ana.workspaceId, ana.userId, keep, shown);
    expect(await choose('10 years', '1 year')).toBe('ok');
    const longer = await settings();
    expect(await choose('30 days', '1 year')).toBe('stale');
    expect(await settings()).toEqual(longer);
    // What is chosen already is no change, whatever they were shown.
    expect(await choose('10 years', '1 year')).toBe('ok');
    // Ten years go on counting for a day after 30 days were chosen, and a year deletes nothing beside that.
    expect(await choose('30 days', '10 years')).toBe('ok');
    // Back at ten years before that day is over, it does, and nobody was asked.
    expect(await choose('10 years', '30 days')).toBe('ok');
    expect(await choose('1 year', '30 days')).toBe('stale');
    expect(await settings()).toMatchObject([{ keep: '10 years' }]);
    expect(await choose('30 days')).toBe('ok');
});

test('somebody who came to manage a family since may choose too', async () => {
    const { ben, folder, groupId } = await familyWith(10n * GIB);
    await setTestMember({ groupId, userId: ben.userId, state: 'active', roles: ['members'] });
    expect(await chooseVersionTime(folder.workspaceId, ben.userId, '30 days')).toBe('ok');
});
