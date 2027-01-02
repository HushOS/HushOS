import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    addLinkInput,
    addLinkSeal,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    heldByAddLink,
    holdOwnWorkspace,
    resetDatabase,
} from '../test/helpers';
import * as signed from '../test/signed';
import * as links from './add-links';
import { setUserSuspended } from './auth';
import { endExpiredAddLinks } from './add-links-end';
import { db } from './client';
import * as drive from './drive';
import { driveAddLinks, driveNodes } from './schema';

/*
 * Links that let people add files to a folder, in someone's own drive: where one can be made, what a
 * change does to it, what its token opens, and that whatever ends one leaves nothing in its row. A
 * family's rules, and the ways a family ends one, are in family-shares.test.ts and groups.test.ts.
 */

type Folder = { id: string; keyEpoch: number };
let owner: Awaited<ReturnType<typeof createTestAccount>>;
let root: Folder;

const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
    keyEpoch,
    parentKeyEpoch,
    keyEnvelope: randomBytes(72),
    metadataEnvelope: randomBytes(100),
});
/* `depth` folders, each in the one before, the first in `parent`. */
async function nested(parent: Folder, depth: number): Promise<Folder[]> {
    const range = (await drive.allocateKeyEpochs(owner.workspaceId, depth))!;
    const made: Folder[] = [];
    for (let i = 0; i < depth; i++) made.push({ id: randomUUID(), keyEpoch: range.from + i });
    const created = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: made.map((folder, i) => {
            const above = made[i - 1] ?? parent;
            return {
                id: folder.id,
                parentId: above.id,
                envelopes: envelopes(folder.keyEpoch, above.keyEpoch),
            };
        }),
    });
    if (created.status !== 'created') throw new Error(created.status);
    return made;
}
const folder = async (parent = root) => (await nested(parent, 1))[0]!;
const input = (node: Folder, over: Partial<links.CreateAddLink> = {}) =>
    addLinkInput(
        { workspaceId: owner.workspaceId, nodeId: node.id, makerUserId: owner.userId },
        over,
    );
async function made(node: Folder, over: Partial<links.CreateAddLink> = {}) {
    const given = input(node, over);
    const result = await links.createAddLink(given);
    if (result.status !== 'ok') throw new Error(result.status);
    return given;
}
const listed = async (node: Folder) =>
    (await links.listAddLinks(owner.workspaceId, node.id, owner.userId)).map(({ id }) => id);
const opens = async (link: links.CreateAddLink) =>
    (await links.resolveAddLink(link.tokenHash)).link?.id === link.id;
const past = (link: links.CreateAddLink) =>
    db
        .update(driveAddLinks)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(driveAddLinks.id, link.id));

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    await createTestIdentity(owner.userId);
    await holdOwnWorkspace(owner);
    const range = (await drive.allocateKeyEpochs(owner.workspaceId, 1))!;
    const created = await signed.createRoot({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: envelopes(range.from, 1),
    });
    if (created.status !== 'created') throw new Error(created.status);
    root = created.root;
});
afterAll(closeDatabase);

describe('making one', () => {
    test('it is there, opens by its token, and gives a visitor what its page needs', async () => {
        const inbox = await folder();
        const link = await made(inbox);
        expect(await listed(inbox)).toEqual([link.id]);
        expect(await links.resolveAddLink(link.tokenHash)).toEqual({
            status: 'ok',
            link: {
                id: link.id,
                workspaceId: owner.workspaceId,
                nodeId: inbox.id,
                makerUserId: owner.userId,
                titleBy: owner.userId,
                spaceLimit: link.spaceLimit,
                generation: 1,
                hasPassword: true,
                salt: link.salt,
                box: link.box,
                title: link.title,
                passHash: link.passHash,
            },
        });
    });

    test('its maker finds it from one list, until it ends or its folder is in the Trash', async () => {
        const outer = await folder();
        const inner = await folder(outer);
        const [first, second, ended, stopped] = [
            await made(outer),
            await made(inner),
            await made(inner),
            await made(inner),
        ];
        await past(ended);
        await links.stopAddLink(owner.workspaceId, stopped.id, owner.userId, null);
        const mine = async (userId = owner.userId) =>
            (await links.listAddLinksByMaker(userId)).map(({ id, node, maker }) => [
                id,
                node.id,
                maker?.generation,
            ]);
        // Newest first.
        const both = [
            [second.id, inner.id, 1],
            [first.id, outer.id, 1],
        ];
        expect(await mine()).toEqual(both);
        expect(await mine((await createTestAccount()).userId)).toEqual([]);
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: outer.id });
        expect(await mine()).toEqual([]);
        await drive.restoreNode({ workspaceId: owner.workspaceId, nodeId: outer.id });
        expect(await mine()).toEqual(both);
    });

    test('is refused in the Trash, or in something in it, and in someone else’s drive', async () => {
        const outer = await folder();
        const inner = await folder(outer);
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: outer.id });
        for (const node of [outer, inner])
            expect(await links.createAddLink(input(node))).toEqual({ status: 'trashed' });
        const other = await createTestAccount();
        expect(
            await links.createAddLink(
                addLinkInput({
                    workspaceId: other.workspaceId,
                    nodeId: root.id,
                    makerUserId: other.userId,
                }),
            ),
        ).toEqual({ status: 'not-found' });
    });

    test('is refused on a file', async () => {
        const inbox = await folder();
        await db.update(driveNodes).set({ kind: 'file' }).where(eq(driveNodes.id, inbox.id));
        expect(await links.createAddLink(input(inbox))).toEqual({ status: 'not-folder' });
    });

    test('a folder that has no room for a file in it takes none, and one that has keeps the room', async () => {
        const chain = await nested(root, drive.MAX_DEPTH);
        expect(await links.createAddLink(input(chain.at(-1)!))).toEqual({ status: 'too-deep' });
        await made(chain.at(-2)!);

        // At level 64 a folder may stand, but a file sent into it could not.
        const [plain, inbox] = [await folder(), await folder()];
        await made(inbox);
        const under = chain.at(-2)!;
        const move = (node: Folder) =>
            drive.moveNode({
                workspaceId: owner.workspaceId,
                nodeId: node.id,
                parentId: under.id,
                parentKeyEpoch: under.keyEpoch,
                keyEnvelope: randomBytes(72),
            });
        expect((await move(inbox)).status).toBe('too-deep');
        expect((await move(plain)).status).toBe('ok');
    });

    test('a folder holds so many, of which an ended one is none', async () => {
        const inbox = await folder();
        const all = Array.from({ length: links.MAX_ADD_LINKS_PER_NODE }, () => input(inbox));
        await db.insert(driveAddLinks).values(all);
        expect(await links.createAddLink(input(inbox))).toEqual({ status: 'too-many-links' });
        await links.stopAddLink(owner.workspaceId, all[0]!.id, owner.userId, null);
        expect((await links.createAddLink(input(inbox))).status).toBe('ok');
    });

    test('an id or a token already used makes no second link, and leaves the first as it was', async () => {
        const inbox = await folder();
        const link = await made(inbox);
        for (const same of [{ id: link.id }, { tokenHash: link.tokenHash }])
            expect(await links.createAddLink(input(inbox, same))).toEqual({ status: 'conflict' });
        // Nor once it has ended, when the row has nothing left but the id.
        await links.stopAddLink(owner.workspaceId, link.id, owner.userId, null);
        expect(await links.createAddLink(input(inbox, { id: link.id }))).toEqual({
            status: 'conflict',
        });
        expect(await listed(inbox)).toEqual([]);
    });
});

describe('changing one', () => {
    const change = (
        link: links.CreateAddLink,
        over: Partial<Parameters<typeof links.updateAddLink>[0]>,
    ) =>
        links.updateAddLink({
            userId: owner.userId,
            workspaceId: owner.workspaceId,
            linkId: link.id,
            generation: 1,
            ...over,
        });

    test('a new password is a new generation at the same address, with everything sealed again', async () => {
        const link = await made(await folder());
        const seal = { ...addLinkSeal(), hasPassword: false };
        expect(await change(link, { seal })).toMatchObject({
            status: 'ok',
            link: {
                hasPassword: false,
                maker: { generation: 2, makerRecord: seal.makerRecord },
            },
        });
        expect((await links.resolveAddLink(link.tokenHash)).link).toMatchObject({
            id: link.id,
            generation: 2,
            salt: seal.salt,
            box: seal.box,
            title: seal.title,
            passHash: seal.passHash,
        });
        // A title another device sealed under the old password would open for nobody.
        expect(await change(link, { title: randomBytes(442) })).toEqual({ status: 'stale' });
    });

    test('a new password that would put an older title back is refused, and one with the present title isn’t', async () => {
        const link = await made(await folder());
        const [title, seal] = [randomBytes(442), addLinkSeal()];
        await change(link, { title });
        expect(await change(link, { seal, titleWas: link.title })).toEqual({ status: 'stale' });
        expect((await links.resolveAddLink(link.tokenHash)).link).toMatchObject({
            generation: 1,
            title,
        });
        expect(await change(link, { seal, titleWas: title })).toMatchObject({ status: 'ok' });
    });

    test('a title, an end date and the space change alone, with no new generation', async () => {
        const link = await made(await folder());
        const title = randomBytes(442);
        const expiresAt = new Date(Date.now() + 86_400_000);
        await change(link, { title });
        await change(link, { expiresAt });
        expect(await change(link, { spaceLimit: null })).toMatchObject({
            link: { expiresAt, spaceLimit: null, maker: { generation: 1, title, salt: link.salt } },
        });
        expect((await links.resolveAddLink(link.tokenHash)).link).toMatchObject({
            box: link.box,
            title,
        });
    });

    test('one past its end date is over: no new date brings it back', async () => {
        const link = await made(await folder());
        await past(link);
        expect(await change(link, { expiresAt: new Date(Date.now() + 86_400_000) })).toEqual({
            status: 'not-found',
        });
    });
});

describe('what a token opens', () => {
    test('nothing while its folder, or one above it, is in the Trash; put back, it opens again', async () => {
        const outer = await folder();
        const link = await made(await folder(outer));
        const at = { workspaceId: owner.workspaceId, nodeId: outer.id };
        await drive.trashNode(at);
        expect(await opens(link)).toBe(false);
        expect((await drive.restoreNode(at)).status).toBe('ok');
        expect(await opens(link)).toBe(true);
    });

    test('nothing from the moment its end date passes, before anything has swept it', async () => {
        const inbox = await folder();
        const link = await made(inbox);
        await past(link);
        expect(await opens(link)).toBe(false);
        expect(await listed(inbox)).toEqual([]);
        await links.touchAddLink(link.id);
        const [row] = await db.select().from(driveAddLinks).where(eq(driveAddLinks.id, link.id));
        expect(row!.useCount).toBe(0);
    });

    test('nothing while its maker’s account is suspended; when that ends, it opens again', async () => {
        const link = await made(await folder());
        await setUserSuspended(owner.userId, true);
        expect(await opens(link)).toBe(false);
        await setUserSuspended(owner.userId, false);
        expect(await opens(link)).toBe(true);
    });

    test('its opens are counted, once a minute at most', async () => {
        const link = await made(await folder());
        await links.touchAddLink(link.id);
        await links.touchAddLink(link.id);
        const [row] = await db.select().from(driveAddLinks).where(eq(driveAddLinks.id, link.id));
        expect(row).toMatchObject({ useCount: 1, lastUsedAt: expect.any(Date) });
    });
});

describe('whatever ends one, its row holds nothing after', () => {
    /* Two links, on a folder and on one inside it, both opened once, and one elsewhere. */
    async function three() {
        const outer = await folder();
        const inner = await folder(outer);
        const all = {
            outer,
            on: await made(outer),
            inside: await made(inner),
            elsewhere: await made(await folder()),
        };
        await links.touchAddLink(all.on.id);
        return all;
    }
    const at = (node: Folder) => ({ workspaceId: owner.workspaceId, nodeId: node.id });

    test('its maker stops it: once, and a second stop is told so', async () => {
        const { on, elsewhere } = await three();
        expect(await heldByAddLink(on.id)).not.toEqual([]);
        expect(await links.stopAddLink(owner.workspaceId, on.id, owner.userId, null)).toBe('ok');
        expect(await heldByAddLink(on.id)).toEqual([]);
        expect(await opens(on)).toBe(false);
        expect(await links.stopAddLink(owner.workspaceId, on.id, owner.userId, null)).toBe('ended');
        expect(await links.stopAddLink(owner.workspaceId, randomUUID(), owner.userId, null)).toBe(
            'not-found',
        );
        expect(await opens(elsewhere)).toBe(true);
    });

    test('its end date passes', async () => {
        const { on, elsewhere } = await three();
        const [ended] = await past(on).returning({ on: driveAddLinks.expiresAt });
        expect(await endExpiredAddLinks()).toBe(1);
        expect(await heldByAddLink(on.id)).toEqual([]);
        const [row] = await db.select().from(driveAddLinks).where(eq(driveAddLinks.id, on.id));
        // It ended on its date, not when the sweep came by.
        expect(row!.revokedAt).toEqual(ended!.on);
        expect(await opens(elsewhere)).toBe(true);
        expect(await endExpiredAddLinks()).toBe(0);
    });

    test('its folder is deleted for good, by itself or with the one above it', async () => {
        const { outer, on, inside, elsewhere } = await three();
        await drive.trashNode(at(outer));
        expect((await drive.purgeNode(at(outer))).status).toBe('ok');
        expect(await heldByAddLink(on.id)).toEqual([]);
        while (await drive.purgeDescendants());
        expect(await heldByAddLink(inside.id)).toEqual([]);
        expect(await opens(elsewhere)).toBe(true);
    });

    test('an operator removes its folder, or one above it', async () => {
        const { outer, on, inside, elsewhere } = await three();
        // In the Trash by itself already.
        const apart = await folder(outer);
        const trashed = await made(await folder(apart));
        await drive.trashNode(at(apart));
        expect(await drive.removeNode(at(outer))).toEqual({ status: 'ok', shares: 0, links: 3 });
        for (const { id } of [on, inside, trashed]) expect(await heldByAddLink(id)).toEqual([]);
        expect(await opens(elsewhere)).toBe(true);
    });

    test('and the row can’t be made to hold it, or be live, again', async () => {
        const { on } = await three();
        await links.stopAddLink(owner.workspaceId, on.id, owner.userId, null);
        const row = eq(driveAddLinks.id, on.id);
        await db.update(driveAddLinks).set({ box: on.box, title: on.title }).where(row);
        expect(await heldByAddLink(on.id)).toEqual([]);
        await expect(
            db.update(driveAddLinks).set({ revokedAt: null }).where(row),
        ).rejects.toMatchObject({
            cause: { constraint: 'drive_add_links_live' },
        });
    });
});
