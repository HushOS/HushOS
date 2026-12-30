import { randomBytes } from 'node:crypto';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

vi.mock('@hushos/env/versions', () => ({ versionsEnv: { DRIVE_KEEP_VERSIONS_ENABLED: true } }));

import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { familyPays, personPays } from '../../db/test/keep-versions';
import { DAY, familyWith, fileOf, GIB, MIB, person, save, thereIs } from '../../db/test/space';
import * as server from './server';

/*
 * How long earlier versions are kept, and removing just what a question was about, through the routes' domain: who may,
 * and what the others are told.
 */
beforeEach(resetDatabase);
afterAll(closeDatabase);

const plan = (more: object = {}) => ({
    until: new Date(Date.now() + 100 * DAY),
    quotaBytes: 100n * GIB,
    ...more,
});
async function refusal(call: Promise<unknown>) {
    const error = await call.then(
        () => null,
        (failure: unknown) => failure,
    );
    if (!(error instanceof server.DriveError)) throw new Error(`not refused: ${String(error)}`);
    return [error.status, error.message];
}
const NOWHERE = [404, 'This workspace does not exist.'];

test('members see a family’s time, managers choose it, and nobody else learns there is one', async () => {
    const { ana, ben, folder } = await familyWith(10n * GIB);
    const [cleo, own] = [await person(GIB), await person(GIB)];
    // Somebody let into a file is no member of its drive: that isn’t there for them, as for its storage.
    const { item } = await fileOf(own, [MIB]);
    const ws = folder.workspaceId;
    const shared = await driveRepository.createShare({
        workspaceId: own.workspaceId,
        nodeId: item.id,
        granterUserId: own.userId,
        granteeUserId: cleo.userId,
        role: 'viewer',
        keyEpoch: item.epoch,
        shareEnvelope: randomBytes(driveRepository.SHARE_ENVELOPE_BYTES),
    });
    expect(shared.status).toBe('ok');
    for (const drive of [own.workspaceId, ws])
        for (const ask of [
            () => server.versionTime(cleo.userId, drive),
            () => server.storageBreakdown(cleo.userId, drive),
            () => server.chooseVersionTime(cleo.userId, drive, '30 days'),
        ])
            expect(await refusal(ask())).toEqual(NOWHERE);

    expect(await refusal(server.chooseVersionTime(ben.userId, ws, '30 days'))).toEqual([
        403,
        'Only a family manager can choose how long versions are kept.',
    ]);
    const chosen = await server.chooseVersionTime(ana.userId, ws, '30 days');
    expect(chosen).toMatchObject({ chosen: '30 days', now: '1 year', goesAt: null });
    const inADay = Date.parse(chosen.changesAt!) - Date.now();
    expect(Math.abs(inADay - DAY)).toBeLessThan(60_000);
    expect(await server.versionTime(ben.userId, ws)).toEqual({ ...chosen, mayChoose: false });
});

test('only who may choose is told what a shorter time deletes, and how long versions stay goes out as dates', async () => {
    const { ana, ben, folder } = await familyWith(10n * GIB);
    const cleo = await person(GIB);
    const ws = folder.workspaceId;
    const { item } = await fileOf(folder, [2n * MIB, MIB], [100]);
    const shorter = (userId: string) => server.shorterVersionTime(userId, ws, '30 days');
    expect(await refusal(shorter(cleo.userId))).toEqual(NOWHERE);
    expect((await refusal(shorter(ben.userId)))[0]).toBe(403);
    expect(await shorter(ana.userId)).toEqual({ goes: { versions: 1, bytes: String(2n * MIB) } });

    const page = await server.listHistory(ben.userId, ws, item.id, undefined, true);
    expect(page.earlier).toEqual({
        versions: 1,
        mayDelete: false,
        currentVersionId: expect.any(String),
    });
    const [now, before] = page.versions;
    expect(now).toMatchObject({ current: true, stays: null, restoredFromAt: null });
    const inDays = (Date.parse(before!.stays!.until) - Date.now()) / DAY;
    expect(inDays).toBeGreaterThan(260);
    expect(inDays).toBeLessThan(270);
});

test('no plan and one that can’t be read are told apart', async () => {
    const { ana, folder, groupId } = await familyWith(10n * GIB);
    const own = server.chooseVersionTime(ana.userId, ana.workspaceId, '10 years');
    // Her own files go by the family's plan, which is there.
    expect((await own).now).toBe('10 years');
    const cleo = await person(GIB);
    expect(
        await refusal(server.chooseVersionTime(cleo.userId, cleo.workspaceId, '10 years')),
    ).toEqual([409, 'You need a paid plan to choose how long versions are kept.']);
    await familyPays(groupId, plan({ unread: true }));
    expect(
        await refusal(server.chooseVersionTime(ana.userId, folder.workspaceId, '10 years')),
    ).toEqual([503, 'The plan couldn’t be checked. Try again later.']);
});

test('removing what the storage page showed leaves what was saved over since', async () => {
    const ana = await person(GIB);
    await personPays(ana.userId, plan());
    const { item } = await fileOf(ana, [MIB, MIB]);
    const { removableUpTo, removableBytes } = await server.storageBreakdown(
        ana.userId,
        ana.workspaceId,
    );
    expect(Number(removableBytes)).toBeGreaterThan(0);
    await save(ana, item, MIB);
    const remove = (upTo: string) =>
        server.discardSupersededVersions(ana.userId, ana.workspaceId, { upTo });
    // Not a time, or none there is: nothing is removed for it.
    for (const wrong of ['', 'now', '2026-02-30T00:00:00.000000Z', '2026-12-30T10:00:00Z'])
        expect(await refusal(remove(wrong))).toEqual([400, 'That is not a time.']);
    expect(await thereIs(item)).toHaveLength(2);
    expect(await remove(removableUpTo!)).toEqual({ purged: 1, remaining: 0, removable: 0 });
    expect(await thereIs(item)).toHaveLength(1);
});
