import { randomUUID } from 'node:crypto';
import { contactSuccession } from '@hushos/auth/server';
import { db } from '@hushos/db';
import { createDriveClient, type Rpc } from '@hushos/drive/client';
import { receivedShares } from '@hushos/drive/people';
import * as drive from '@hushos/drive/server';
import * as groups from '@hushos/groups/server';
import { Elysia } from 'elysia';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { deletesAccount, sessionToken } from '../../../../../packages/db/test/accounts';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { sharedWithMeResponse, sharesReceivedResponse } from '@/lib/api/drive-responses.server';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';
import { stageChange } from '@/lib/groups/outbox';
import { runDue } from '@/lib/groups/removal';

/*
 * Read when the domain loads, as packages/groups/test/setup.ts sets them: nothing here reaches
 * Polar, a mail server or the store, whose settings any well-formed values satisfy.
 */
vi.hoisted(() => {
    process.env.STORAGE_ENDPOINT ??= 'http://store.test';
    process.env.STORAGE_BUCKET ??= 'hushos-test';
    process.env.STORAGE_ACCESS_KEY_ID ??= 'test';
    process.env.STORAGE_SECRET_ACCESS_KEY ??= 'test';
    process.env.APP_ORIGIN ??= 'http://localhost:5173';
    process.env.EMAIL_FROM ??= 'HushOS <hushos@hushos.test>';
    process.env.BILLING_PROVIDER = 'none';
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.POLAR_WEBHOOK_SECRET;
    process.env.EMAIL_ADAPTER = 'log';
});
beforeEach(resetDatabase);
afterAll(closeDatabase);

const contact = (who: Person) => ({
    userId: who.userId,
    keyVersion: who.now.identity.keyVersion,
    encryptionPublicKey: who.served.encryptionPublicKey,
    kemPublicKey: who.served.kemPublicKey,
});
type Open = Awaited<ReturnType<Device['open']>>;
async function nodeOn(at: Open, id: string) {
    const { children } = await at.client.listFolder(at.rootId);
    return children.find((node) => node.id === id)!;
}

/*
 * What `who` sees on a device new to all of it: each share with who it is from, whether it opened,
 * and the names in the folder shared, which take its key. Keys are taken as they are served, which is
 * what somebody who sees a person for the first time does.
 */
async function received(who: Person) {
    const opened = await who.device();
    const { people } = await drive.listSharedWithMeByPerson(who.userId);
    const client = createDriveClient(
        opened.call as unknown as Rpc,
        {
            sharedWithMe: async () =>
                receivedShares(
                    JSON.parse(JSON.stringify(await drive.listSharedWithMeByPerson(who.userId))),
                ),
            children: (ws: string, id: string) => drive.listChildren(who.userId, ws, id),
        } as never,
        {
            view: async () => ({
                workspaceId: randomUUID(),
                changeSeq: 0,
                grant: null,
                // Its own drive only has to be there: nothing here reads it.
                root: { id: randomUUID() },
                rotation: null,
            }),
            signers: async () => ({}),
            openIdentity: async () => {},
            trustGranters: async (asked: { granter: Record<string, never> }[]) =>
                asked.map(({ granter }) => ({ keys: granter })),
        } as never,
    );
    await client.open(who.userId);
    const out = [];
    for (const mount of await client.mountShares()) {
        const { folder, children } = mount.error
            ? { folder: null, children: [] }
            : await client.listFolder(mount.node.id);
        out.push({
            id: mount.id,
            from: people.find((person) => person.id === mount.granter.id)!,
            error: mount.error,
            names: [folder?.name, ...children.map((node) => node.name)],
        });
    }
    return out;
}

/* A family with a folder in its folder, "Plans" with "Old" in it, and Bob a manager too. */
async function withPlans() {
    const f = await family();
    expect(
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: f.bob.userId,
            roles: ['members'],
        }),
    ).toMatchObject({ outcome: { status: 'landed' } });
    const a = await f.a.open(f.groupId);
    const { folder } = await a.client.listFolder(a.rootId);
    const [plans] = await a.client.createFolderPath(folder, ['Plans']);
    await a.client.createFolderPath(plans!, ['Old']);
    return { ...f, ws: a.ws, plans: plans!.id };
}
type Family = Awaited<ReturnType<typeof withPlans>>;
/* `by` shares Plans with Carol. */
async function shares(f: Family, by: Device) {
    const at = await by.open(f.groupId);
    const made = await at.client.share(await nodeOn(at, f.plans), contact(f.carol), 'viewer');
    expect(made.listed).toBe(true);
}
/* `by` gives Plans new keys, which makes them the one who sealed its shares last. */
async function rekeys(f: Family, by: Device) {
    const at = await by.open(f.groupId);
    expect(await at.client.rekeyItem(f.ws, f.plans)).toBe('rekeyed');
}
/* What Alice's device does when she next opens HushOS: marks who left, and gives the folder its new keys. */
async function aliceComesBack(f: Family) {
    await f.a.open(f.groupId);
    await runDue(f.a.ctx, f.groupId, { manager: true, areas: [] });
    const at = await f.a.open(f.groupId);
    const run = at.state.view.rotation!;
    await at.client.walkRotation({ nodeId: run.nodeId, targetEpoch: run.targetEpoch });
}
const opens = expect.objectContaining({ error: null, names: ['Plans', 'Old'] });

// Whole families with real keys, and every envelope sealed and opened: longer than a unit test has.
const LONG = { timeout: 180_000 };
describe(
    'a folder shared from a family’s folder goes on opening for who it is shared with',
    LONG,
    () => {
        test('when the person who shared it deletes their account', async () => {
            const f = await withPlans();
            await shares(f, f.m);
            const [before] = await received(f.carol);
            expect(before).toEqual(opens);
            expect(await deletesAccount(f.mallory.userId)).toBe(true);
            const [after] = await received(f.carol);
            // The same share under the same keys, from nobody it can name.
            expect(after).toEqual({
                ...before,
                from: { ...before!.from, name: 'Someone', email: '' },
            });
            // The key change their departure owes seals it anew, under somebody who is there.
            await aliceComesBack(f);
            expect(await received(f.carol)).toEqual([opens]);
            expect((await received(f.carol))[0]!.from.id).toBe(f.alice.userId);
            const { rows } = await db.$client.query('select former_sealer_id from drive_shares');
            expect(rows).toEqual([{ former_sealer_id: null }]);
        });

        test('to the apps of 1.16.0 the answer is as it was, but for the name and the address', async () => {
            const f = await withPlans();
            await shares(f, f.m);
            const answers = new Elysia()
                .get('/shares', { response: { 200: sharedWithMeResponse } }, () =>
                    drive.listSharedWithMe(f.carol.userId),
                )
                .get('/shares/received', { response: { 200: sharesReceivedResponse } }, () =>
                    drive.listSharedWithMeByPerson(f.carol.userId),
                );
            const answer = async (path: string) => {
                const response = await answers.handle(new Request(`http://hushos.test${path}`));
                expect(response.status).toBe(200);
                return response.json();
            };
            const [phones, web] = [await answer('/shares'), await answer('/shares/received')];
            expect(await deletesAccount(f.mallory.userId)).toBe(true);
            const nobody = { name: 'Someone', email: '' };
            // Sealed anew at every answer.
            const cursor = expect.any(String);
            const [share] = phones.shares;
            expect(await answer('/shares')).toEqual({
                shares: [
                    {
                        ...share,
                        cursor,
                        granter: { ...share.granter, ...nobody },
                        family: { ...share.family, sharedBy: null },
                    },
                ],
            });
            const [row] = web.shares;
            expect(await answer('/shares/received')).toEqual({
                shares: [{ ...row, cursor, family: { ...row.family, sharedById: null } }],
                people: [{ ...web.people[0], ...nobody }],
            });
        });

        test('when the manager whose device sealed it last does', async () => {
            const f = await withPlans();
            await shares(f, f.m);
            await rekeys(f, f.b);
            expect((await received(f.carol))[0]!.from.id).toBe(f.bob.userId);
            expect(await deletesAccount(f.bob.userId)).toBe(true);
            expect(await received(f.carol)).toEqual([opens]);
            await aliceComesBack(f);
            expect(await received(f.carol)).toEqual([opens]);
        });

        test('when both do, and the family still ends it', async () => {
            const f = await withPlans();
            await shares(f, f.m);
            await rekeys(f, f.b);
            expect(await deletesAccount(f.mallory.userId)).toBe(true);
            expect(await deletesAccount(f.bob.userId)).toBe(true);
            expect(await received(f.carol)).toEqual([opens]);
            await aliceComesBack(f);
            expect(await received(f.carol)).toEqual([opens]);
            const { shares: listed } = await groups.familyShares(f.alice.userId, f.groupId);
            expect(listed.map((share) => share.sharedBy)).toEqual([null]);
            await drive.revokeShare(f.alice.userId, f.ws, listed[0]!.id);
            expect(await received(f.carol)).toEqual([]);
        });

        test('when they had moved to version 3 keys, which come with the link to them', async () => {
            const f = await withPlans();
            await f.mallory.upgradeKeys(f.m);
            await shares(f, await deviceOf(f.mallory, []));
            const [before] = await received(f.carol);
            expect(before!.from).toMatchObject({ upgrade: { kind: 'upgrade' } });
            expect(await deletesAccount(f.mallory.userId)).toBe(true);
            const [after] = await received(f.carol);
            expect(after).toEqual(opens);
            expect(after!.from).toEqual({ ...before!.from, name: 'Someone', email: '' });
            // An app that knows them by keys from before asks for the link by itself, as 1.16.0 does.
            const link = { kind: 'upgrade', oldKeyVersion: 1, newKeyVersion: 2 };
            const asks = async (who: Person) =>
                contactSuccession(
                    await sessionToken(who.userId),
                    f.mallory.userId,
                    1,
                    '203.0.113.7',
                );
            expect((await asks(f.carol)).links).toEqual([expect.objectContaining(link)]);
            await expect(asks(f.dave)).rejects.toMatchObject({ status: 404 });
        });
    },
);
