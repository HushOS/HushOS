import { openAddLink } from '@hushos/drive/add-links';
import { leave } from '@hushos/groups/server';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { family, type Device } from '@/lib/families/db-testkit';
import { settleAnswers, settleChosen, type Chosen } from '@/lib/families/family-links';
import { removeMember } from '@/lib/groups/removal';

/*
 * Links that let people add files to a family's folder, when whoever made them goes: a real family on
 * the real server (packages/db's family-add-links.test.ts has the server's rules one by one).
 *
 * Read when the domain loads, as departure.db.test.ts sets them.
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
/* The device whose app the links are settled in. */
const app = vi.hoisted(() => ({ client: null as unknown, folder: '' }));
vi.mock('@/lib/drive/drive', async (original) => ({
    ...(await original<object>()),
    clientFor: () => app.client,
    groupOfSpace: (id: string) => (id === app.folder ? 'family' : null),
    stillWanted: () => () => {},
}));
beforeEach(resetDatabase);
afterAll(closeDatabase);

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
/* What somebody with the address sees. */
const opens = (token: string) =>
    openAddLink(token, '203.0.113.7').then(
        ({ link }) => link.id,
        () => null,
    );
const listOf = async (device: Device, ws: string) =>
    (await device.driveApi.document(ws, 'add-links')).document!;

describe('a family’s links once whoever made them was removed', () => {
    test('a new address is made at once, by the folder’s new keys, and the old one is over', async () => {
        const f = await family();
        const bobs = await f.b.open(f.groupId);
        const folder = { id: bobs.rootId, workspaceId: bobs.ws } as Parameters<
            typeof bobs.client.createAddLink
        >[0];
        const old = await bobs.client.createAddLink(folder, {
            title: 'Class photos',
            password: null,
            spaceLimit: 5_000_000_000n,
            expiresAt: inDays(20),
        });
        expect(await opens(old.token)).toBe(old.link.id);
        const before = await listOf(f.b, bobs.ws);

        const { synced } = await f.a.open(f.groupId);
        const confirmed = synced.view.members.find(({ userId }) => userId === f.bob.userId)!;
        expect(await removeMember(f.a.ctx, f.groupId, { confirmed })).toEqual({
            status: 'removed',
        });
        expect(await opens(old.token)).toBeNull();

        const mine = await f.a.open(f.groupId);
        const { links } = await f.a.driveApi.driveAddLinks(mine.ws);
        expect(links).toMatchObject([{ id: old.link.id, choice: { after: 'removed' } }]);
        const made = await mine.client.renewAddLink(mine.ws, links[0]!, {
            title: 'Class photos',
            password: null,
        });
        expect(await opens(made.token)).toBe(made.link.id);
        expect(await opens(old.token)).toBeNull();
        expect(made.link).toMatchObject({
            nodeId: folder.id,
            spaceLimit: '5000000000',
            expiresAt: old.link.expiresAt,
        });
        expect(made.link.choice).toBeUndefined();

        // The list it is on is under keys Bob was never given.
        const row = await listOf(f.a, mine.ws);
        expect(row.workspaceKeyVersion).toBe(before.workspaceKeyVersion! + 1);
        const asked = {
            workspaceId: mine.ws,
            row: { ...row, workspaceKeyVersion: row.workspaceKeyVersion! },
            seen: 0,
        };
        await expect(f.b.call('driveAddLinksRead', asked)).rejects.toThrow();
        // Another member's device has the new address from it.
        const mallorys = await f.m.open(f.groupId);
        const seen = (await f.m.driveApi.driveAddLinks(mallorys.ws)).links.find(
            ({ id }) => id === made.link.id,
        )!;
        const url = await mallorys.client.addLinkUrl(mallorys.ws, seen, 'https://hushos.test');
        expect(url).toContain(made.token);
        expect(url).toContain(made.secret);
    });

    test('what was chosen is done where they were out before, but not to one kept since', async () => {
        const f = await family();
        const bobs = await f.b.open(f.groupId);
        const folder = { id: bobs.rootId, workspaceId: bobs.ws } as Parameters<
            typeof bobs.client.createAddLink
        >[0];
        const link = (title: string) =>
            bobs.client.createAddLink(folder, {
                title,
                password: null,
                spaceLimit: null,
                expiresAt: inDays(20),
            });
        const [off, kept, settled] = [await link('Off'), await link('Kept'), await link('Settled')];
        const late = await link('Late');
        const { synced } = await f.a.open(f.groupId);
        const confirmed = synced.view.members.find(({ userId }) => userId === f.bob.userId)!;
        const chosen = (['stop', 'keep', 'stop'] as const).map(
            (choice, at) =>
                ({
                    entry: { workspaceId: bobs.ws, link: [off, kept, settled][at]!.link },
                    choice,
                    address: { title: '', password: null },
                }) as Chosen,
        );

        await leave(f.bob.userId, f.groupId);
        // Finished by another manager, who was asked nothing of the links.
        await removeMember(f.a.ctx, f.groupId, { confirmed });
        const mine = await f.a.open(f.groupId);
        app.client = mine.client;
        const now = await mine.client.driveLinks(mine.ws);
        expect(now.every(({ choice }) => choice)).toBe(true);
        await mine.client.keepAddLink(
            mine.ws,
            now.find(({ id }) => id === settled.link.id)!,
        );

        expect(await settleChosen(chosen)).toEqual({ made: [], failed: [] });
        // Kept for later, a folder that isn't open here holds up none of the others.
        app.folder = mine.ws;
        const answers = { keep: [late.link.id], stop: [] };
        expect(await settleAnswers(['another', mine.ws], answers)).toEqual(['another']);
        const after = await mine.client.driveLinks(mine.ws);
        const left = [kept, settled, late].map((one) => one.link.id);
        expect(after.map(({ id }) => id).sort()).toEqual(left.sort());
        expect(after.every(({ choice }) => choice === undefined)).toBe(true);
    });

    test('a link kept while the answers go out stays on, and the others of its folder are turned off', async () => {
        const f = await family();
        const bobs = await f.b.open(f.groupId);
        const folder = { id: bobs.rootId, workspaceId: bobs.ws } as Parameters<
            typeof bobs.client.createAddLink
        >[0];
        for (const title of ['One', 'Two'])
            await bobs.client.createAddLink(folder, {
                title,
                password: null,
                spaceLimit: null,
                expiresAt: inDays(20),
            });
        await f.a.open(f.groupId);
        await leave(f.bob.userId, f.groupId);
        const { client, ws } = await f.a.open(f.groupId);
        app.folder = ws;
        // Another manager keeps the one that is answered first, right after the list was read.
        let first = '';
        const driveLinks = async (workspaceId: string) => {
            const read = await client.driveLinks(workspaceId);
            first = read[0]!.id;
            await client.keepAddLink(workspaceId, read[0]!);
            return read;
        };
        app.client = { ...client, driveLinks };
        const stop = (await client.driveLinks(ws)).map(({ id }) => id);
        expect(stop).toHaveLength(2);
        expect(await settleAnswers([ws], { keep: [], stop })).toEqual([]);
        expect((await client.driveLinks(ws)).map(({ id }) => id)).toEqual([first]);
    });
});
