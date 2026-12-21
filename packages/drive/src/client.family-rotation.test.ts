import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { generateKey } from '../../crypto/src/drive/drive';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { rowOf } from '../../db/test/kept-device';
import { family, type Family } from '../test/family';
import type { NodeView } from './api';
import { RotationUnopenedError } from './client';
import * as server from './server';

/*
 * A key change in a family folder, walked by its manager's client with the real worker over the
 * server's own functions, after a member sent what she likes: she may, while she is one. What she
 * leaves can be a key that opens for nobody, and things wrapped under it. None of it may hold the
 * change open, which holds up every other, and nothing that opens may be lost.
 */

vi.mock('./storage', () => ({ objectKey: () => '', primaryStore: () => ({}) }));

type Item = { id: string };
let f: Family;
/* A folder of the manager's, with another in it that no batch of hers reaches. */
let plans: NodeView;
let old: NodeView;
beforeEach(async () => {
    await resetDatabase();
    f = await family();
    plans = await f.folder(f.top, 'Plans');
    old = await f.folder(plans, 'Old');
});
afterAll(closeDatabase);

async function start(node: Item) {
    const { rotation } = await server.startRotation(f.manager.userId, f.ws, node.id);
    return rotation.targetEpoch;
}
type Browser = Awaited<ReturnType<Family['browser']>>;
/* The change that runs, walked: what stopped the walk, if anything did. */
async function walk(browser?: Browser) {
    // A device that never saw any of it: what it needs has to be the server's.
    const { client } = browser ?? (await f.browser(await f.device()));
    return client.walkRotation((await f.running())!).then(
        () => null,
        (error: Error) => error,
    );
}
async function closes() {
    expect(await walk()).toBeNull();
    expect(await f.running()).toBeNull();
}
async function frozen({ id }: Item) {
    const { parentId } = await rowOf(id);
    const { children } = await server.listChildren(f.manager.userId, f.ws, parentId!);
    return children.find((child) => child.id === id)?.frozen === true;
}
const epochOf = async ({ id }: Item) => (await rowOf(id)).keyEpoch;
/* A batch of hers that gives a folder a key that opens, and that key. */
async function gives({ id }: Item, under: Uint8Array) {
    const key = generateKey();
    await f.theirs.rotates(id, { key, under });
    return key;
}
const topKey = () => f.keyOf(f.top.id);
/* What she makes under a key of hers at a fresh epoch, above the change's target. */
async function makesNow(parent: Item, under: Uint8Array) {
    const { from } = await server.allocateEpochs(f.member.userId, f.ws, 1);
    return f.theirs.makes(parent.id, under, from);
}

describe('a folder a member’s batch gave a dead key', () => {
    test('what the same batch wrapped under that key gets another too, from the one it had', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        const target = await start(plans);
        await f.theirs.rotates(plans.id);
        // A key of its own, wrapped under the one nobody else has.
        await gives(drafts, generateKey());

        await closes();
        const all = [plans, drafts, old, deep];
        expect(await f.reads(...all)).toEqual(['Plans', 'Drafts', 'Old', 'Deep']);
        for (const each of all) expect(await epochOf(each)).toBeGreaterThanOrEqual(target);
    });

    test('and taken up by another device, once only the folder has its new one', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        await start(plans);
        await f.theirs.rotates(plans.id);
        await gives(drafts, generateKey());

        const first = await f.browser();
        first.hooks.beforeBatch = (ids) => {
            if (!ids.includes(plans.id)) throw new TypeError('The network is gone.');
        };
        expect(await walk(first)).toBeInstanceOf(TypeError);
        expect(await epochOf(plans)).toBeGreaterThan(await epochOf(drafts));

        // One of a member who doesn't manage the family says what is left, for someone who does.
        const theirs = await f.browser(await f.device());
        theirs.hooks.holder = false;
        const stopped = await walk(theirs);
        expect(stopped).toBeInstanceOf(RotationUnopenedError);
        expect((stopped as RotationUnopenedError).items.map(({ id }) => id)).toEqual([drafts.id]);

        await closes();
        expect(await f.reads(plans, drafts, old, deep)).toEqual(['Plans', 'Drafts', 'Old', 'Deep']);
    });

    test('one in another in another: each from the one it had', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        const last = await f.folder(deep, 'Last');
        await start(plans);
        for (const { id } of [plans, drafts, deep]) await f.theirs.rotates(id);

        await closes();
        expect(await f.reads(plans, drafts, deep, last)).toEqual([
            'Plans',
            'Drafts',
            'Deep',
            'Last',
        ]);
    });

    test('what she then makes in it is set aside, and nobody is told it is lost for certain', async () => {
        await start(plans);
        await f.theirs.rotates(plans.id);
        const noise = await f.theirs.makes(plans.id);
        const hers = await f.theirs.makes(plans.id, generateKey());

        const browser = await f.browser(await f.device());
        expect(await walk(browser)).toBeNull();
        expect(await f.running()).toBeNull();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
        for (const { id } of [noise, hers]) {
            expect(await frozen({ id })).toBe(true);
            const { children } = await browser.client.listFolder(plans.id);
            const row = children.find((child) => child.id === id)!;
            // Whether Delete forever is offered: only what this device tried everything for.
            expect(browser.client.opensNowhere(row)).toBe(false);
        }
    });

    test('an older item she then moves into it, with noise for its key, gets new keys', async () => {
        const other = await f.folder(f.top, 'Other');
        const inside = await f.folder(other, 'Inside');
        const target = await start(plans);
        await f.theirs.rotates(plans.id);
        await f.theirs.moves(other.id, plans.id);

        await closes();
        expect(await f.reads(plans, other, inside)).toEqual(['Plans', 'Other', 'Inside']);
        expect(await epochOf(other)).toBeGreaterThanOrEqual(target);
    });

    test('an item made since the change began, moved there with noise, gets another key', async () => {
        const good = await f.folder(plans, 'Good');
        const dead = await f.folder(plans, 'Dead');
        const last = await f.folder(dead, 'Last');
        await start(plans);
        const goodKey = await gives(good, await gives(plans, await topKey()));
        await f.theirs.rotates(dead.id);
        const fresh = await makesNow(good, goodKey);
        await f.theirs.moves(fresh.id, dead.id);

        await closes();
        expect(await f.reads(dead, last, fresh)).toEqual(['Dead', 'Last', 'Made by her']);
        expect(await epochOf(fresh)).toBeGreaterThan(fresh.keyEpoch);
    });

    test('takes its name from the record her batch replaced, its writer’s own being older', async () => {
        await start(plans);
        await closes();
        // From before that change, and under the key it had then.
        const was = await rowOf(plans.id);
        expect(was.metadataOriginSignerId).toBe(f.manager.userId);
        await start(plans);
        await f.theirs.rotates(plans.id);

        await closes();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
        const now = await rowOf(plans.id);
        expect(now.metadataUnopened).toBe(false);
        // Still its writer's, and the record it was sealed from is let go of.
        expect(now.metadataOriginEnvelope).toEqual(was.metadataOriginEnvelope);
        expect(now.metadataOriginSignerId).toBe(f.manager.userId);
        expect(now.prevMetadataEnvelope).toBeNull();
    });
});

describe('a folder a member’s batch gave a key that opens', () => {
    test('and that opened for nobody before: what is in it is set aside', async () => {
        const hers = await f.theirs.makes(plans.id);
        const inside = await f.theirs.makes(hers.id, generateKey());
        await start(plans);
        await gives(hers, await gives(plans, await topKey()));

        await closes();
        expect(await frozen(inside)).toBe(true);
        expect(await frozen(hers)).toBe(false);
    });

    test('and something made in it, moved out with noise before it is deleted, takes older items', async () => {
        const gone = await f.folder(plans, 'Gone');
        const older = await f.folder(f.top, 'Older');
        const target = await start(plans);
        const goneKey = await gives(gone, await gives(plans, await topKey()));
        const fresh = await makesNow(gone, goneKey);
        await f.theirs.moves(older.id, fresh.id, await f.keyOf(fresh.id));
        await f.theirs.moves(fresh.id, plans.id);
        await server.trashNode(f.member.userId, f.ws, gone.id);
        await server.purgeNode(f.member.userId, f.ws, gone.id);

        await closes();
        expect(await f.reads(fresh, older)).toEqual(['Made by her', 'Older']);
        expect(await epochOf(older)).toBe(target);
    });
});

/* What the manager's app does as it opens about what is kept: puts keys back, and gives new ones. */
async function mend() {
    const { client } = await f.browser(await f.device());
    await client.listFolder(f.top.id);
    await client.settleKept(f.ws, { changeKeys: client.changeKeptKeys });
}

describe('a folder above the change’s own item', () => {
    test('that opens for nobody: the item is set aside, and the change closes', async () => {
        const dead = await f.theirs.makes(f.top.id);
        const inside = await f.theirs.makes(dead.id, generateKey());
        await start(inside);
        await closes();
        expect(await frozen(inside)).toBe(true);
    });

    test('that opens for nobody, a good item moved into it: set aside, then out of there with new keys', async () => {
        const dead = await f.theirs.makes(f.top.id);
        await f.theirs.moves(plans.id, dead.id);
        const target = await start(plans);
        await closes();

        await mend();
        expect(await f.running()).toBeNull();
        expect((await rowOf(plans.id)).parentId).toBe(f.top.id);
        expect(await epochOf(plans)).toBeGreaterThan(target);
        expect(await frozen(plans)).toBe(false);
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
    });

    test('whose key only a folder re-keyed since leads to: set aside, and then both get new keys', async () => {
        const project = await f.folder(plans, 'Project');
        const task = await f.folder(project, 'Task');
        await f.theirs.moves(project.id, f.top.id);
        await start(plans);
        await closes();
        // No ordinary move puts that key back, as whoever had the folder's old one may know it: it
        // needs a change of its own, which waits for this one.
        const target = await start(task);
        await closes();

        await mend();
        await mend();
        expect(await f.running()).toBeNull();
        expect(await f.reads(project, task)).toEqual(['Project', 'Task']);
        expect([await frozen(project), await frozen(task)]).toEqual([false, false]);
        expect(await epochOf(task)).toBeGreaterThan(target);
    });

    test('whose key goes back by an ordinary move: left to that, and nothing is set aside', async () => {
        await f.theirs.moves(plans.id, f.top.id);
        const target = await start(old);
        expect(await walk()).not.toBeNull();
        expect(await frozen(old)).toBe(false);

        await mend();
        await closes();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
        expect(await epochOf(old)).toBe(target);
    });

    test('stays where it is while the change runs, but for a manager', async () => {
        const other = await f.folder(f.top, 'Other');
        await start(old);
        for (const to of [other, f.top])
            await expect(f.theirs.moves(plans.id, to.id)).rejects.toMatchObject({
                code: 'rotating',
            });
        const { client } = await f.browser();
        const { folder: into } = await client.listFolder(other.id);
        await client.move((await client.listFolder(plans.id)).folder, into);

        await closes();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
    });
});

describe('a change’s own item in the Trash', () => {
    test.each([
        ['by itself', ['item']],
        ['and the folder it is in too', ['item', 'folder']],
        ['with the folder it is in', ['folder']],
    ])('%s, given a dead key or not: the change closes', async (_, trashed) => {
        for (const dead of [true, false]) {
            const project = await f.folder(plans, `Project ${dead}`);
            const task = await f.folder(project, 'Task');
            await start(project);
            if (dead) await f.theirs.rotates(project.id);
            const put = trashed.map((each) => (each === 'item' ? project : plans));
            for (const { id } of put) await server.trashNode(f.member.userId, f.ws, id);

            await closes();
            for (const { id } of put.reverse())
                await server.restoreNode(f.manager.userId, f.ws, id);
            expect(await f.reads(project, task)).toEqual([`Project ${dead}`, 'Task']);
        }
    });

    test('a folder in it given a dead key and put in the Trash: the change closes', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        const noise = await f.theirs.makes(f.top.id);
        await start(plans);
        await gives(plans, await topKey());
        await f.theirs.rotates(drafts.id);
        // Looked at first while the folder has its dead key still, which decides nothing of it.
        await f.theirs.moves(noise.id, drafts.id);
        await server.trashNode(f.member.userId, f.ws, drafts.id);

        await closes();
        await server.restoreNode(f.manager.userId, f.ws, drafts.id);
        expect(await f.reads(drafts, deep)).toEqual(['Drafts', 'Deep']);
        expect(await frozen(noise)).toBe(true);
    });
});
