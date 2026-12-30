import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const setting = vi.hoisted(() => ({ on: true }));
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return setting.on;
        },
    },
}));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

import { admission } from '../test/admission';
import { closeDatabase, resetDatabase, sentFileInput, setTestMember } from '../test/helpers';
import { waited } from '../test/keep-versions';
import { familyWith, fileOf, GIB, MIB, person, setStorage } from '../test/space';
import { driveWithInbox } from '../test/taking';
import { getStorageAllowance } from './auth';
import { getMemberUsage, getPoolUsage, poolMustHold } from './billing';
import { db } from './client';
import * as groups from './groups';
import { driveSentFiles, workspaceStorage } from './schema';
import * as sent from './sent-files';

/*
 * What a family's space or a plan has to have room for: files. Earlier versions make room by themselves, so nobody
 * is kept out of a family, or from a plan, for them (docs/version-history-design.md 3).
 */
beforeEach(async () => {
    setting.on = true;
    await resetDatabase();
});
afterAll(closeDatabase);

/* A family of 10 GiB whose folder has 5 GiB of files and 2 of earlier versions. */
async function ofTen() {
    const family = await familyWith(10n * GIB);
    await fileOf(family.folder, [2n * GIB, 5n * GIB]);
    return family;
}

describe('joining a family', () => {
    async function wantsIn(sizes: readonly bigint[]) {
        const { ana, folder, groupId } = await ofTen();
        const newcomer = await person(100n * GIB);
        if (sizes.length) await fileOf(newcomer, sizes);
        await setTestMember({ groupId, userId: newcomer.userId, state: 'accepted' });
        const asked = () => groups.admissionFitsNow(groupId, newcomer.userId);
        const joins = async () =>
            (await groups.appendChain(await admission(groupId, ana.userId, newcomer.userId)))
                .status;
        return { newcomer, folder, asked, joins };
    }

    test('somebody whose files just fit is let in, whatever earlier versions there are on either side', async () => {
        const { asked, joins } = await wantsIn([4n * GIB, 5n * GIB]);
        expect(await asked()).toBe(true);
        // A server that keeps one version makes no room for anybody: all of it counts there.
        setting.on = false;
        expect(await asked()).toBe(false);
        expect(await joins()).toBe('pool-full');
        setting.on = true;
        expect(await joins()).toBe('ok');
    });

    test('files that are a byte too many keep them out, before the chain and in it', async () => {
        const { asked, joins } = await wantsIn([1n * GIB, 5n * GIB + 1n]);
        expect(await asked()).toBe(false);
        expect(await joins()).toBe('pool-full');
    });

    test('one whose files were counted wrongly is counted again before they are kept out', async () => {
        const { newcomer, folder, asked, joins } = await wantsIn([4n * GIB, 5n * GIB]);
        // Not counted apart yet, so all of it is taken for files; and the folder's are said to be more than they are.
        await setStorage(newcomer, { presentBytes: null, countedAt: null });
        await setStorage(folder, { presentBytes: 7n * GIB, countedAt: null });
        expect(await asked()).toBe(true);
        expect(await joins()).toBe('ok');
    });

    test('a file that comes through their link while they wait to be let in counts', async () => {
        const { ana, folder, groupId } = await familyWith(6n * GIB);
        await fileOf(folder, [GIB, 5n * GIB]);
        const inbox = await driveWithInbox();
        const { workspaceId, userId } = inbox.owner;
        await setTestMember({ groupId, userId, state: 'accepted' });
        const size = GIB + 1n;
        const file = sentFileInput(await inbox.link({ spaceLimit: null }), { size });
        expect((await sent.beginSentFile(file)).status).toBe('ok');
        // What was only on its way counts too, or this says nothing.
        expect(await groups.admissionFitsNow(groupId, userId)).toBe(false);
        const call = await admission(groupId, ana.userId, userId);
        let letIn: ReturnType<typeof groups.appendChain> | undefined;
        await db.transaction(async (tx) => {
            // As finishReceiving does: it has arrived, and is no longer on its way.
            await tx
                .update(workspaceStorage)
                .set({
                    usedBytes: sql`${workspaceStorage.usedBytes} + ${size}`,
                    presentBytes: 0n,
                    reservedBytes: 0n,
                })
                .where(eq(workspaceStorage.workspaceId, workspaceId));
            await tx
                .update(driveSentFiles)
                .set({
                    status: 'waiting',
                    ...file.box,
                    receivedAt: new Date(),
                    multipartId: null,
                    expiresAt: null,
                    completingAt: null,
                })
                .where(eq(driveSentFiles.objectId, file.object.id));
            letIn = groups.appendChain(call);
            await waited();
        });
        expect((await letIn!).status).toBe('pool-full');
    });
});

describe('a plan of so much', () => {
    test('has to hold the family’s files, part by part in whole GiB, and not their earlier versions', async () => {
        const { ana, groupId } = await ofTen();
        await fileOf(ana, [3n * GIB, 1n * GIB + 1n]);
        const files = 7n * GIB;
        expect(await poolMustHold(groupId, files)).toBe(files);
        expect(await getPoolUsage(groupId)).toMatchObject({ used: 12n * GIB, files });
        setting.on = false;
        expect(await poolMustHold(groupId, files)).toBe(12n * GIB);
        expect(await getPoolUsage(groupId)).toMatchObject({ used: 12n * GIB, files: null });
    });

    test('counts a drive again that is said to hold more than it does, before it is found too small', async () => {
        const { folder, groupId } = await ofTen();
        await setStorage(folder, { presentBytes: 7n * GIB, countedAt: null });
        expect(await poolMustHold(groupId, 5n * GIB)).toBe(5n * GIB);
        // And never again within the hour: it reads every file there is.
        await setStorage(folder, { presentBytes: 7n * GIB });
        expect(await poolMustHold(groupId, 5n * GIB)).toBe(7n * GIB);
    });
});

describe('the account’s own figures', () => {
    test('have what the files take, beside all that is stored', async () => {
        const cleo = await person(100n * GIB);
        await fileOf(cleo, [2n * MIB, 3n * MIB]);
        const own = { usedBytes: String(5n * MIB), filesBytes: String(3n * MIB) };
        expect(await getStorageAllowance(cleo.userId)).toMatchObject({ ...own, own: null });
        const { ben, folder } = await ofTen();
        await fileOf(ben, [2n * MIB, 3n * MIB]);
        const pooled = { usedBytes: String(8n * GIB), filesBytes: String(6n * GIB), own };
        expect(folder.workspaceId).not.toBe(ben.workspaceId);
        expect(await getStorageAllowance(ben.userId)).toMatchObject(pooled);
        setting.on = false;
        for (const who of [cleo, ben]) {
            const said = (await getStorageAllowance(who.userId))!;
            expect(said).not.toHaveProperty('filesBytes');
            expect(said.own ?? {}).not.toHaveProperty('filesBytes');
        }
    });

    test('count earlier versions in what is used where they make no room, and say so', async () => {
        const cleo = await person(100n * GIB);
        await fileOf(cleo, [2n * MIB, 3n * MIB]);
        const free = (used: bigint) => String(100n * GIB - used);
        const makes = { versionsMakeRoom: true, availableBytes: free(3n * MIB) };
        expect(await getStorageAllowance(cleo.userId)).toMatchObject(makes);
        // They left a family whose plan nobody can say the space of.
        await setStorage(cleo, { familyUntil: new Date() });
        const not = { versionsMakeRoom: false, availableBytes: free(5n * MIB) };
        expect(await getStorageAllowance(cleo.userId)).toMatchObject(not);
        setting.on = false;
        expect(await getStorageAllowance(cleo.userId)).not.toHaveProperty('versionsMakeRoom');
    });
});

describe('what each part of a family takes', () => {
    test('is its files where earlier versions make room, and all it stores where there is one version', async () => {
        const { ana, ben, groupId } = await ofTen();
        await fileOf(ben, [2n * MIB, 3n * MIB]);
        const parts = async () => {
            const { members, foldersBytes } = await getMemberUsage(groupId);
            const of = (who: { userId: string }) =>
                members.find(({ userId }) => userId === who.userId)?.usedBytes;
            return { ana: of(ana), ben: of(ben), foldersBytes };
        };
        expect(await parts()).toEqual({ ana: 0n, ben: 3n * MIB, foldersBytes: 5n * GIB });
        setting.on = false;
        expect(await parts()).toEqual({ ana: 0n, ben: 5n * MIB, foldersBytes: 7n * GIB });
    });
});
