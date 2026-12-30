import { randomBytes, randomUUID } from 'node:crypto';
import {
    afterAll,
    afterEach,
    beforeEach,
    describe,
    expect,
    onTestFinished,
    test,
    vi,
} from 'vitest';
import { GUARD_LATE, GUARD_NOT_KEPT } from '@hushos/crypto/protocol';
import { generateKey } from '../../crypto/src/drive/drive';
import { packRecordSignature } from '../../crypto/src/drive/record-signature';
import { closeDatabase, resetDatabase, setTestMember } from '../../db/test/helpers';
import {
    dropReplacedKeysOf,
    partsOf,
    putPart,
    recordRowsOf,
    repairPassed,
    rowOf,
} from '../../db/test/kept-device';
import type { CryptoResults } from '../../crypto/src/session';
import { family, type Family } from '../test/family';
import { DriveApiError, type NodeView } from './api';
import { looksOfAtMost } from './client';
import { RECORD_UNSURE } from './trust';
import { REPAIRS, type ReplacedOptions, type ReplacedPass } from './replaced';
import type { RestoredItem } from './kept';
import * as server from './server';

/*
 * What a member's batch of a key change replaced in a family folder, settled by its manager's client:
 * the client, the worker with the manager's own keys, the server's functions and the stored files'
 * bytes are the real ones, on Postgres. The member’s batches are the kit's.
 */

vi.mock('./storage', () => ({
    objectKey: (ws: string, id: string) => `ws/${ws}/${id}`,
    primaryStore: () => ({ presignGet: async (key: string) => `https://store.test/${key}` }),
}));

type Item = { id: string };
type Browser = Awaited<ReturnType<Family['browser']>>;
let f: Family;
let plans: NodeView;
/* What was read of the store, and what it answers instead of a file. */
let reads: { key: string; range: string }[];
let refuses: number | null;
beforeEach(async () => {
    await resetDatabase();
    f = await family();
    plans = await f.folder(f.top, 'Plans');
    reads = [];
    refuses = null;
    vi.stubGlobal('fetch', async (url: string, init: { headers: { Range: string } }) => {
        const key = url.replace('https://store.test/', '');
        reads.push({ key, range: init.headers.Range });
        if (refuses) return new Response('', { status: refuses });
        const object = f.stored.get(key);
        if (!object) return new Response('', { status: 404 });
        const [start, end] = init.headers.Range.replace('bytes=', '').split('-').map(Number);
        if (start! >= object.length) return new Response('', { status: 416 });
        return new Response(object.slice(start, end! + 1), { status: 206 });
    });
});
afterEach(() => vi.unstubAllGlobals());
afterAll(closeDatabase);

const start = async ({ id }: Item) =>
    (await server.startRotation(f.manager.userId, f.ws, id)).rotation.targetEpoch;
/* The change that runs, walked to its end by someone who doesn't manage the family. */
async function endsWithoutManager() {
    const { manager, groupId } = f;
    await setTestMember({ groupId, userId: manager.userId, state: 'active', roles: [] });
    const walker = await f.browser(await f.device());
    await walker.client.walkRotation((await f.running())!);
    expect(await f.running()).toBeNull();
    await setTestMember({
        groupId,
        userId: manager.userId,
        state: 'active',
        roles: ['billing', 'guardian', 'members'],
    });
}
/* A device of the manager's that never saw any of it, with the family folder open. */
async function opened() {
    const browser = await f.browser(await f.device());
    await browser.client.listFolder(f.top.id);
    return browser;
}
const restored: RestoredItem[] = [];
beforeEach(() => void restored.splice(0));
const passOf = ({ client }: Browser, options: Partial<ReplacedOptions> = {}) =>
    client.settleReplaced(f.ws, {
        changeKeys: client.changeKeptKeys,
        onRestored: (item) => restored.push(item),
        ...options,
    });
const asked = ({ requests }: Browser, what: string) =>
    requests.filter((request) => request.what === what).map(({ ids }) => ids);
const topKey = () => f.keyOf(f.top.id);
/* Whether a device that never saw any of it opens the file's bytes. */
async function opensFile({ id, objectKey, contentKey }: Awaited<ReturnType<Family['file']>>) {
    expect(f.stored.has(objectKey)).toBe(true);
    return Buffer.from(await f.contentKeyOf(id)).equals(Buffer.from(contentKey));
}
const settled = (more: Partial<ReplacedPass> = {}) =>
    expect.objectContaining({ left: 0, retry: false, more: false, ...more });

describe('a key change a member’s device walked', () => {
    test('that replaced everything with the same: confirmed, and no file is read', async () => {
        const file = await f.file(plans, 'Will', { thumbnail: 500 });
        await start(plans);
        await endsWithoutManager();
        expect(await partsOf(file.id)).toHaveLength(2);

        const browser = await opened();
        expect(await passOf(browser)).toEqual(settled({ confirmed: 2, restored: 0 }));
        expect(await partsOf(file.id)).toHaveLength(0);
        expect(asked(browser, 'compared')).toEqual([[plans.id, file.id].sort()]);
        expect([reads, asked(browser, 'urls'), asked(browser, 'start')]).toEqual([[], [], []]);
        expect(restored).toEqual([]);
    });

    test('that left a file unreadable: it comes back, as its writer’s, and the person is told', async () => {
        const file = await f.file(plans, 'Will');
        await start(plans);
        await f.theirs.rotates(plans.id, {
            key: generateKey(),
            under: await topKey(),
            name: 'Plans',
        });
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        expect(await f.reads(file)).toEqual([null]);

        const browser = await opened();
        expect(await passOf(browser)).toEqual(settled({ restored: 1 }));
        expect(await f.reads(plans, file)).toEqual(['Plans', 'Will']);
        expect(await opensFile(file)).toBe(true);
        // Nothing opened the record it had: the kept one's signature holds, so the file isn't read.
        expect(reads).toEqual([]);
        expect(restored).toEqual([
            { id: file.id, workspaceId: f.ws, by: f.member.userId, inside: [f.top.id, plans.id] },
        ]);
        const [row] = (await browser.client.listFolder(plans.id)).children;
        expect(row).toMatchObject({
            name: 'Will',
            integrity: { metadata: 'verified', version: 'verified' },
        });
        expect(await partsOf(file.id)).toHaveLength(0);
        expect(await passOf(browser)).toEqual(settled({ confirmed: 0, restored: 0 }));
    });

    test('decides nothing while the members’ keys don’t load: put back by such a check, it would keep a mark', async () => {
        const file = await f.file(plans, 'Will');
        await start(plans);
        await f.theirs.rotates(plans.id, {
            key: generateKey(),
            under: await topKey(),
            name: 'Plans',
        });
        await f.theirs.rotates(file.id);
        await endsWithoutManager();

        const browser = await opened();
        browser.hooks.membersKeys = false;
        const without = await passOf(browser);
        // Left to be looked at again, not remembered as one that can't be helped.
        expect([without.confirmed, without.restored, without.leftAt.size]).toEqual([0, 0, 0]);
        // And with no word from the drive: nothing there changes when the keys load.
        expect(without.retry).toBe(true);
        expect(without.left).toBeGreaterThan(0);
        expect(asked(browser, 'start')).toEqual([]);
        browser.hooks.membersKeys = true;
        expect(await passOf(browser)).toEqual(settled({ restored: 1 }));
        const [row] = (await browser.client.listFolder(plans.id)).children;
        expect(row).toMatchObject({ name: 'Will', integrity: { metadata: 'verified' } });
    });

    test('that left a folder and all in it unreadable: one key change puts all of it back', async () => {
        const deep = await f.folder(plans, 'Deep');
        const files = [await f.file(deep, 'One'), await f.file(deep, 'Two')];
        await start(plans);
        await f.theirs.rotates(plans.id);
        for (const { id } of [deep, ...files]) await f.theirs.rotates(id);
        await endsWithoutManager();

        const browser = await opened();
        await passOf(browser);
        expect(await f.reads(plans, deep, ...files)).toEqual(['Plans', 'Deep', 'One', 'Two']);
        for (const file of files) expect(await opensFile(file)).toBe(true);
        expect(asked(browser, 'start')).toEqual([[plans.id]]);
        expect(await partsOf(files[0]!.id)).toEqual([]);
    });

    test('that made a folder’s key a dead one, whose last item is deleted before the change ends', async () => {
        const last = await f.folder(plans, 'Last');
        await start(plans);
        await f.theirs.rotates(plans.id);
        await server.trashNode(f.manager.userId, f.ws, last.id);
        await server.purgeNode(f.manager.userId, f.ws, last.id);
        await endsWithoutManager();
        expect(await f.reads(plans)).toEqual([null]);

        await passOf(await opened());
        expect(await f.reads(plans)).toEqual(['Plans']);
    });
});

describe('a record that opens and says something else', () => {
    /* The file re-keyed by the member, her record of it with another content key. */
    async function swapped(options?: { size?: number; thumbnail?: number }) {
        const file = await f.file(plans, 'Will', options);
        const had = await f.keyOf(file.id);
        await start(plans);
        const key = generateKey();
        await f.theirs.rotates(plans.id, { key, under: await topKey(), name: 'Plans' });
        await f.theirs.rotates(file.id, {
            key: generateKey(),
            under: key,
            name: 'Will',
            versions: 'other',
            had,
        });
        await endsWithoutManager();
        return file;
    }

    test('the stored file decides, by its thumbnail where it has one, and the right one is back', async () => {
        const file = await swapped({ size: 20 * 1024 * 1024, thumbnail: 700 });
        expect(await opensFile(file)).toBe(false);
        await passOf(await opened());
        expect(await opensFile(file)).toBe(true);
        expect(restored.map(({ id }) => id)).toEqual([file.id]);
        // The room a thumbnail has, of the twenty megabytes.
        for (const { range } of reads) {
            const [from, to] = range.replace('bytes=', '').split('-').map(Number);
            expect(to! - from!).toBeLessThan(70_000);
        }
        expect(reads.length).toBeGreaterThan(0);
    });

    test('a kept one that doesn’t open the file is never written over one that does', async () => {
        const file = await f.file(plans, 'Will');
        const key = await f.keyOf(file.id);
        await start(plans);
        await endsWithoutManager();
        // As a server would have it that keeps a record of somebody's who had the key and has left.
        await putPart(file.id, 'version', { envelope: await f.wrongRecord(file.id, key) });
        const before = await recordRowsOf(file.id);

        const browser = await opened();
        await passOf(browser);
        expect(await opensFile(file)).toBe(true);
        expect(await recordRowsOf(file.id)).toEqual(before);
        expect(asked(browser, 'start')).toEqual([]);
        expect(await partsOf(file.id)).toHaveLength(0);
    });

    test('nor over one that nothing opens: the file is asked where the kept one isn’t a member’s own', async () => {
        const file = await f.file(plans, 'Will');
        const key = await f.keyOf(file.id);
        await start(plans);
        await f.theirs.rotates(plans.id, {
            key: generateKey(),
            under: await topKey(),
            name: 'Plans',
        });
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const kept = await f.wrongRecord(file.id, key);
        await putPart(file.id, 'version', { envelope: kept });

        const browser = await opened();
        await passOf(browser);
        expect(reads.length).toBeGreaterThan(0);
        // Its name is back, and its record waits as it is.
        expect(await f.reads(file)).toEqual(['Will']);
        await expect(f.contentKeyOf(file.id)).rejects.toThrow();
        expect(await partsOf(file.id)).not.toHaveLength(0);
    });

    test('one from before signing goes back once it opens the file, and never reads as checked', async () => {
        const file = await f.file(plans, 'Will');
        await start(plans);
        await f.theirs.rotates(plans.id, {
            key: generateKey(),
            under: await topKey(),
            name: 'Plans',
        });
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        await putPart(file.id, 'version', { signerId: null, signature: null });

        const browser = await opened();
        await passOf(browser);
        expect(reads.length).toBeGreaterThan(0);
        expect(await opensFile(file)).toBe(true);
        const [row] = (await browser.client.listFolder(plans.id)).children;
        // What the apps say “Unverified” of.
        expect(row!.integrity).toMatchObject({ metadata: 'verified', version: 'resealed' });
    });

    test('a file that can’t be read now decides nothing, and is asked again', async () => {
        const file = await swapped();
        refuses = 503;
        const browser = await opened();
        const first = await passOf(browser);
        expect(first).toMatchObject({ left: 1, retry: true, restored: 0 });
        expect(first.leftAt.size).toBe(0);
        expect(asked(browser, 'start')).toEqual([]);
        refuses = null;
        expect(
            await passOf(browser, { known: { items: first.leftAt, reach: first.reach } }),
        ).toEqual(settled({ restored: 1 }));
        expect(await opensFile(file)).toBe(true);
    });

    test('a file the server no longer has decides nothing for good, and isn’t asked at every look', async () => {
        const file = await swapped();
        f.stored.delete(file.objectKey);
        const browser = await opened();
        const first = await passOf(browser);
        expect(first).toMatchObject({ left: 1, retry: false, restored: 0 });
        const asks = reads.length;
        const known = { items: first.leftAt, reach: first.reach };
        expect(await passOf(browser, { known })).toMatchObject({ left: 1 });
        expect(reads).toHaveLength(asks);
        // With other keys on this device, what was out of reach may not be.
        await passOf(browser, { known: { ...known, reach: 'another' } });
        expect(reads.length).toBeGreaterThan(asks);
    });

    test('what one left is asked again once this device knows somebody by other keys, and not before', async () => {
        const file = await swapped();
        f.stored.delete(file.objectKey);
        const browser = await opened();
        /* Somebody as this device has them pinned, or not yet, and whose own word of a new key it has or hasn't. */
        const somebody = (userId: string, signingPublicKey?: string, links: [] | null = null) => ({
            userId,
            pinned: signingPublicKey
                ? {
                      keyVersion: 1,
                      encryptionPublicKey: 'A',
                      signingPublicKey,
                      mlDsaPublicKeyHash: 'A',
                      trustedVia: null,
                  }
                : null,
            served: null,
            links,
            personal: null,
        });
        const [bob, carol] = [f.member.userId, randomUUID()];
        browser.hooks.writers = [somebody(bob, 'B'), somebody(carol)];
        const first = await passOf(browser);
        const known = { items: first.leftAt, reach: first.reach };
        /* Whether a pass that knows what the first left reads the file again. */
        const looks = async (writers: typeof browser.hooks.writers) => {
            browser.hooks.writers = writers;
            const asks = reads.length;
            await passOf(browser, { known });
            return reads.length > asks;
        };
        expect(await looks([somebody(bob, 'B'), somebody(carol)])).toBe(false);
        // Nor for the same people in another order.
        expect(await looks([somebody(carol), somebody(bob, 'B')])).toBe(false);
        expect(await looks([somebody(bob, 'C'), somebody(carol)])).toBe(true);
        expect(await looks([somebody(bob), somebody(carol)])).toBe(true);
        expect(await looks([somebody(bob, 'B'), somebody(carol, undefined, [])])).toBe(true);
    });

    test('none is read once the pass is to rest', async () => {
        await swapped();
        const browser = await opened();
        expect(await passOf(browser, { rest: async () => false })).toMatchObject({ left: 1 });
        expect(reads).toEqual([]);
    });
});

describe('a name', () => {
    /* The folder re-keyed by the member with a key that opens and a name of hers. */
    async function renamedByBatch() {
        await start(plans);
        await f.theirs.rotates(plans.id, { key: generateKey(), under: await topKey() });
        await endsWithoutManager();
        expect(await f.reads(plans)).toEqual(['Hers']);
    }

    test('its writer didn’t give goes, and theirs is back', async () => {
        await renamedByBatch();
        const browser = await opened();
        await passOf(browser);
        const [row] = (await browser.client.listFolder(f.top.id)).children;
        expect(row).toMatchObject({
            name: 'Plans',
            integrity: { metadata: 'verified', version: null },
        });
    });

    test('of somebody who has left is never put over one its writer’s signature holds on', async () => {
        const key = await f.keyOf(plans.id);
        await start(plans);
        await endsWithoutManager();
        const { metadataVersion } = await rowOf(plans.id);
        await putPart(plans.id, 'name', {
            envelope: await f.sealName(plans.id, 'Theirs', metadataVersion, key),
            signerId: randomUUID(),
        });
        const browser = await opened();
        expect(await passOf(browser)).toEqual(settled({ confirmed: 1, restored: 0 }));
        expect(asked(browser, 'start')).toEqual([]);
        expect(await f.reads(plans)).toEqual(['Plans']);
    });

    test('given since stands, and nothing is written over it', async () => {
        await renamedByBatch();
        const browser = await opened();
        await browser.client.open(f.manager.userId);
        const [row] = (await browser.client.listFolder(f.top.id)).children;
        await browser.client.rename(row!, 'Holidays');
        const { metadataVersion } = await rowOf(plans.id);
        expect(await passOf(browser)).toEqual(settled({ confirmed: 1, restored: 0 }));
        expect(await f.reads(plans)).toEqual(['Holidays']);
        expect((await rowOf(plans.id)).metadataVersion).toBe(metadataVersion);
    });

    test.each([
        ['as its writer’s, where that can be checked', null, 'verified'],
        [
            'as nobody’s, from before names were signed',
            { signerId: null, signature: null },
            'resealed',
        ],
    ])('given since that nothing opens: the one before is back, %s', async (_, by, reads) => {
        await start(plans);
        await f.theirs.rotates(plans.id);
        await endsWithoutManager();
        await f.theirs.renames(plans.id);
        if (by) await putPart(plans.id, 'name', by);
        const { metadataVersion } = await rowOf(plans.id);

        const browser = await opened();
        await passOf(browser);
        const [row] = (await browser.client.listFolder(f.top.id)).children;
        expect(row).toMatchObject({ name: 'Plans', integrity: { metadata: reads } });
        // A name of its own, over the one that nobody could read.
        expect((await rowOf(plans.id)).metadataVersion).toBe(metadataVersion + 1);
    });
});

test('an item whose key from before is out of reach is compared once, not at every look', async () => {
    await start(plans);
    await f.theirs.rotates(plans.id);
    await endsWithoutManager();
    await dropReplacedKeysOf(plans.id);
    const browser = await opened();
    let judged = 0;
    browser.hooks.answered = (operation, answer) => {
        if (operation === 'driveJudgeReplaced') judged++;
        return answer;
    };
    const first = await passOf(browser);
    expect(first).toMatchObject({ left: 1, retry: false });
    const known = { items: first.leftAt, reach: first.reach };
    expect(await passOf(browser, { known })).toMatchObject({ left: 1, leftAt: first.leftAt });
    expect(judged).toBe(1);
    // It has changed since: it is compared once more.
    await server.trashNode(f.manager.userId, f.ws, plans.id);
    await passOf(browser, { known });
    expect(judged).toBe(2);
    expect(await partsOf(plans.id)).not.toHaveLength(0);
});

describe('a repair', () => {
    test('that is undone again and again is left after a few, and the first record is still kept', async () => {
        const file = await f.file(plans, 'Will');
        const browser = await opened();
        const breaks = async () => {
            await start(file);
            await f.theirs.rotates(file.id);
            expect(await f.running()).not.toBeNull();
            await endsWithoutManager();
        };
        await breaks();
        const changes = () => asked(browser, 'start').length;
        for (let round = 1; round <= REPAIRS; round++) {
            await passOf(browser);
            expect(changes()).toBe(round);
            expect(await opensFile(file)).toBe(true);
            await breaks();
        }
        const last = await passOf(browser);
        expect(last).toMatchObject({ left: 1, restored: 0 });
        expect([...last.leftAt.keys()]).toEqual([file.id]);
        expect(changes()).toBe(REPAIRS);
        // Kept all the same: another device, or this one opened again, puts it back.
        await passOf(await opened());
        expect(await opensFile(file)).toBe(true);
    });

    test('goes in first, however early another device sends its batch', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const browser = await opened();
        const refusals: string[] = [];
        browser.hooks.beforeBatch = () =>
            f.theirs.rotates(file.id).catch((error: Error) => void refusals.push(error.message));
        expect(await passOf(browser)).toEqual(settled({ restored: 1 }));
        expect(refusals).toEqual(['repair']);
        expect(await opensFile(file)).toBe(true);
    });

    test('that never gets to send its batch is started a few times, and then left', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const browser = await opened();
        browser.hooks.beforeBatch = () => {
            throw new DriveApiError('This batch is too large.', 'too-large', 413);
        };
        for (let round = 1; round <= REPAIRS; round++) {
            await expect(passOf(browser)).rejects.toThrow('This batch is too large.');
            await repairPassed();
        }
        const last = await passOf(browser);
        // Remembered as it is: not even looked at again until something of it changes.
        expect([...last.leftAt.keys()]).toEqual([file.id]);
        expect(asked(browser, 'start')).toHaveLength(REPAIRS);
        expect(await partsOf(file.id)).toHaveLength(2);
    });

    test('is made however many outages and late guards came before it', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const browser = await opened();
        const outages = [
            new TypeError('The network is gone.'),
            new DriveApiError('The server is away.', 'unavailable', 503),
            new Error(GUARD_NOT_KEPT),
            new Error(GUARD_LATE),
            new Error(RECORD_UNSURE),
        ];
        for (const outage of [...outages, ...outages]) {
            browser.hooks.beforeBatch = () => {
                throw outage;
            };
            await expect(passOf(browser)).rejects.toThrow(outage.message);
            await repairPassed();
        }
        browser.hooks.beforeBatch = () => undefined;
        expect(await passOf(browser)).toEqual(settled({ restored: 1 }));
        expect(await opensFile(file)).toBe(true);
    });

    test('is made however often another key change was running', async () => {
        const [file, other] = [await f.file(plans, 'Will'), await f.folder(f.top, 'Other')];
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        await start(other);
        const browser = await opened();
        // Another look is due though nothing in the folder changes: that change may end with nothing done.
        for (let round = 0; round <= REPAIRS; round++)
            expect(await passOf(browser)).toMatchObject({ left: 1, restored: 0, retry: true });
        await endsWithoutManager();
        expect(await passOf(browser)).toEqual(settled({ restored: 1 }));
        expect(await opensFile(file)).toBe(true);
    });

    test('left half way is refused to a member’s browser, which finishes it later', async () => {
        const file = await f.file(plans, 'Will');
        await start(plans);
        await f.theirs.rotates(plans.id, {
            key: generateKey(),
            under: await topKey(),
            name: 'Hers',
        });
        await endsWithoutManager();
        const browser = await opened();
        let sent = 0;
        browser.hooks.beforeBatch = () => {
            if (sent++) throw new TypeError('The network is gone.');
        };
        await expect(passOf(browser)).rejects.toThrow('The network is gone.');
        await expect(endsWithoutManager()).rejects.toMatchObject({ code: 'rotating', status: 409 });
        await repairPassed();
        await endsWithoutManager();
        await passOf(await opened());
        expect(await f.reads(plans, file)).toEqual(['Plans', 'Will']);
        expect(await partsOf(file.id)).toHaveLength(0);
    });

    test('that isn’t right after its key change either is told to nobody, and looked at again', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const browser = await opened();
        const pass = await passOf(browser, {
            changeKeys: async (node) => {
                const outcome = await browser.client.changeKeptKeys(node);
                await start(file);
                await f.theirs.rotates(file.id);
                await endsWithoutManager();
                return outcome;
            },
        });
        expect(pass).toMatchObject({ restored: 0, left: 1 });
        expect(restored).toEqual([]);
        // Not as one that nothing can be done about.
        expect(pass.leftAt.size).toBe(0);
        await passOf(browser);
        expect(restored.map(({ id }) => id)).toEqual([file.id]);
        expect(await opensFile(file)).toBe(true);
    });

    test('that fails before its key change ends keeps everything for the next look', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const browser = await opened();
        browser.hooks.beforeBatch = () => {
            throw new TypeError('The network is gone.');
        };
        await expect(passOf(browser)).rejects.toThrow('The network is gone.');
        expect(await partsOf(file.id)).toHaveLength(2);
        expect(restored).toEqual([]);
        const other = await opened();
        await other.client.walkRotation((await f.running())!);
        await passOf(other);
        expect(await opensFile(file)).toBe(true);
    });
});

/* What is to go back of `id` is gone from the server by the time a batch is there, with the item as it was. */
function refusesBack({ hooks }: Browser, { id }: Item) {
    const refused = { times: 0 };
    hooks.answered = (operation, answer) => {
        if (operation !== 'driveRotateNodes') return answer;
        const { nodes, ...rest } = answer as CryptoResults['driveRotateNodes'];
        return {
            ...rest,
            nodes: nodes.map((node) => {
                if (node.error !== undefined || node.id !== id) return node;
                const back = node.versions.some((version) => version.fromReplaced);
                if (!node.metadataFromReplaced && !back) return node;
                refused.times++;
                return { ...node, metadataFromReplaced: 1000 };
            }),
        };
    };
    return refused;
}

describe('a manager’s device that walks the change itself', () => {
    test('puts back what a member’s batch replaced, and nothing is set aside or given up on', async () => {
        const deep = await f.folder(plans, 'Deep');
        const file = await f.file(deep, 'Will');
        await start(plans);
        for (const { id } of [plans, deep, file]) await f.theirs.rotates(id);
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(asked(browser, 'freeze')).toEqual([]);
        await passOf(browser);
        expect(await f.reads(plans, deep, file)).toEqual(['Plans', 'Deep', 'Will']);
        expect(await opensFile(file)).toBe(true);
    });

    test('ends though who wrote one name can’t be told, and has new keys on the rest', async () => {
        const [untold, ...others] = [
            await f.file(plans, 'Untold'),
            await f.file(plans, 'Will'),
            await f.file(plans, 'Deeds'),
        ];
        await start(plans);
        const [key, under] = [generateKey(), await topKey()];
        const had = new Map<string, Uint8Array>();
        for (const { id } of [untold, ...others]) had.set(id, await f.keyOf(id));
        await f.theirs.rotates(plans.id, { key, under, name: 'Plans' });
        // One has another name now, which opens; nothing opens the others.
        await f.theirs.rotates(untold.id, {
            key: generateKey(),
            under: key,
            had: had.get(untold.id),
        });
        for (const { id } of others) await f.theirs.rotates(id);
        // The name it had, in version 2, by keys nothing here says are its writer's.
        const signature = packRecordSignature({
            form: 'written',
            writer: 'account',
            version: 1,
            linkId: null,
            originVersion: null,
            held: false,
            signature: randomBytes(64),
        });
        await putPart(untold.id, 'name', { signature: Buffer.from(signature) as never });

        const { targetEpoch } = (await f.running())!;
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(asked(browser, 'freeze')).toEqual([]);
        for (const { id } of [plans, untold, ...others])
            expect((await rowOf(id)).keyEpoch).toBeGreaterThanOrEqual(targetEpoch);
        const pass = await passOf(browser);
        expect(await f.reads(plans, untold, ...others)).toEqual(['Plans', 'Hers', 'Will', 'Deeds']);
        // Neither name is chosen. The other is kept, and asked again at the next look, which nothing hurries.
        expect((await partsOf(untold.id)).map(({ kind }) => kind)).toContain('name');
        expect(pass).toMatchObject({ left: 1, retry: false });
        expect(pass.leftAt.size).toBe(0);
        const looks = asked(browser, 'replaced').length;
        await passOf(browser, { known: { items: pass.leftAt, reach: pass.reach } });
        expect(asked(browser, 'replaced').length).toBeGreaterThan(looks);
    });

    test('puts it back once two batches in a row have replaced it', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        await start(plans);
        await f.theirs.rotates(plans.id);
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(asked(browser, 'freeze')).toEqual([]);
        expect(await f.reads(plans, file)).toEqual(['Plans', 'Will']);
        expect(await opensFile(file)).toBe(true);
    });

    test('of an item in a folder that opens for nobody: that one comes first, and both are back', async () => {
        const deep = await f.folder(plans, 'Deep');
        const file = await f.file(deep, 'Will');
        await start(plans);
        for (const { id } of [plans, deep, file]) await f.theirs.rotates(id);
        await endsWithoutManager();
        // A change of what is in it alone.
        await start(deep);
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!).catch(() => {});
        // It writes nothing of the folder above, which isn't the change's to give keys.
        expect(asked(browser, 'rotate').flat()).not.toContain(plans.id);
        const later = await opened();
        await passOf(later);
        const left = await f.running();
        if (left) await later.client.walkRotation(left);
        await passOf(later);
        expect(await f.reads(plans, deep, file)).toEqual(['Plans', 'Deep', 'Will']);
        expect(await opensFile(file)).toBe(true);
    });

    test('says what is the same as well, so that nothing waits for it any more', async () => {
        const [same, lost] = [await f.folder(plans, 'Same'), await f.folder(plans, 'Lost')];
        await start(plans);
        const key = generateKey();
        await f.theirs.rotates(plans.id, { key, under: await topKey(), name: 'Plans' });
        await f.theirs.rotates(lost.id);
        await endsWithoutManager();
        await start(plans);
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!);
        expect(await f.reads(plans, same, lost)).toEqual(['Plans', 'Same', 'Lost']);
        expect(asked(browser, 'freeze')).toEqual([]);
    });

    test('of more than one look takes, in a folder in the Trash that opens for nobody', async () => {
        looksOfAtMost(2);
        onTestFinished(() => looksOfAtMost(200));
        const bin = await f.folder(plans, 'Bin');
        const many: NodeView[] = [];
        for (let n = 0; n < 5; n++) many.push(await f.folder(bin, `F${n}`));
        await start(plans);
        const [outer, inner] = [generateKey(), generateKey()];
        await f.theirs.rotates(plans.id, { key: outer, under: await topKey(), name: 'Plans' });
        await f.theirs.rotates(bin.id, { key: inner, under: outer, name: 'Bin' });
        for (const { id } of many) await f.theirs.rotates(id);
        await endsWithoutManager();
        await server.trashNode(f.manager.userId, f.ws, bin.id);
        await start(plans);
        await f.theirs.rotates(plans.id, { key: outer, under: await topKey(), name: 'Plans' });
        // No work names it any more and no listing does, so only the look at what is in it finds it.
        await f.theirs.rotates(bin.id);
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(asked(browser, 'freeze')).toEqual([]);
        // One new key for the folder, however many looks asked of it.
        const given = asked(browser, 'items').flat();
        expect(given.filter((id) => id === bin.id)).toHaveLength(1);
        await server.restoreNode(f.manager.userId, f.ws, bin.id);
        const names = await f.reads(plans, bin, ...many);
        expect(names).toEqual(['Plans', 'Bin', ...many.map((_, n) => `F${n}`)]);
    });

    test('and one moved since, into a folder a move left with no key, is back after the change', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const epoch = await start(plans);
        const key = generateKey();
        await f.theirs.rotates(plans.id, { key, under: await topKey(), name: 'Plans' });
        // Made since, so it is no work of the change, and in the Trash, so nothing lists it.
        const made = await f.theirs.makes(plans.id, key, epoch);
        await f.theirs.moves(file.id, made.id);
        await f.theirs.moves(made.id, plans.id);
        await server.trashNode(f.manager.userId, f.ws, made.id);
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        await server.restoreNode(f.manager.userId, f.ws, made.id);
        await passOf(browser);
        expect(await f.reads(plans, made, file)).toEqual(['Plans', 'Made by her', 'Will']);
    });

    test('waits while the members’ keys don’t load, and is put back by the walk that has them', async () => {
        const file = await f.file(plans, 'Will');
        await start(plans);
        await f.theirs.rotates(plans.id);
        const browser = await f.browser(await f.device());
        browser.hooks.membersKeys = false;
        await expect(browser.client.walkRotation((await f.running())!)).rejects.toThrow(
            RECORD_UNSURE,
        );
        expect(await f.running()).not.toBeNull();
        browser.hooks.membersKeys = true;
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(await f.reads(plans, file)).toEqual(['Plans', 'Will']);
        expect(await opensFile(file)).toBe(true);
    });

    test('and can’t be compared here holds no change up, and is still kept', async () => {
        const file = await f.file(plans, 'Will');
        await start(plans);
        // What is in the folder is still to have new keys, so the walk meets its dead one.
        await f.theirs.rotates(plans.id);
        const browser = await f.browser(await f.device());
        let compared = 0;
        browser.hooks.answered = (operation, answer) => {
            if (operation !== 'driveJudgeReplaced') return answer;
            compared++;
            throw new Error('Not this page.');
        };
        await browser.client.walkRotation((await f.running())!);
        expect(compared).toBe(1);
        expect(await f.running()).toBeNull();
        // Another of their devices puts it back.
        await passOf(await opened());
        expect(await f.reads(plans)).toEqual(['Plans']);
        expect(await opensFile(file)).toBe(true);
    });

    test('and the server doesn’t take goes on as if nothing were kept, and is kept for a later pass', async () => {
        const deep = await f.folder(plans, 'Deep');
        const file = await f.file(deep, 'Will');
        await start(plans);
        await f.theirs.rotates(plans.id, {
            key: generateKey(),
            under: await topKey(),
            name: 'Plans',
        });
        for (const { id } of [deep, file]) await f.theirs.rotates(id);
        await endsWithoutManager();
        await start(plans);
        const browser = await f.browser(await f.device());
        const refused = refusesBack(browser, deep);
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(refused.times).toBe(1);
        expect(await partsOf(deep.id)).not.toHaveLength(0);
        // Another of their devices puts it back, with what is in it.
        const later = await opened();
        await passOf(later);
        await passOf(later);
        expect(await f.reads(plans, deep, file)).toEqual(['Plans', 'Deep', 'Will']);
        expect(await opensFile(file)).toBe(true);
    });

    test('nor takes for a file whose key opens: that one goes along as it is', async () => {
        const file = await f.file(plans, 'Will');
        await start(plans);
        const key = generateKey();
        await f.theirs.rotates(plans.id, { key, under: await topKey(), name: 'Plans' });
        await f.theirs.rotates(file.id, {
            key: generateKey(),
            under: key,
            name: 'Will',
            versions: 'noise',
        });
        await endsWithoutManager();
        await start(plans);
        const browser = await f.browser(await f.device());
        const refused = refusesBack(browser, file);
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(refused.times).toBe(1);
        expect(asked(browser, 'freeze')).toEqual([]);
        await passOf(await opened());
        expect(await opensFile(file)).toBe(true);
    });

    test('nor in a change that was only to put it back: that one ends too, and a later one does', async () => {
        const file = await f.file(plans, 'Will');
        await start(file);
        await f.theirs.rotates(file.id);
        await endsWithoutManager();
        const browser = await opened();
        const refused = refusesBack(browser, file);
        await passOf(browser);
        expect(refused.times).toBeGreaterThan(0);
        expect(await f.running()).toBeNull();
        expect(await partsOf(file.id)).not.toHaveLength(0);
        await passOf(await opened());
        expect(await f.reads(file)).toEqual(['Will']);
        expect(await opensFile(file)).toBe(true);
    });

    /* A change that meets a folder a member's batch left with a dead key, and a server that answers so when asked for what it replaced. */
    async function answeredWith(answer: DriveApiError) {
        const file = await f.file(plans, 'Will');
        await start(plans);
        await f.theirs.rotates(plans.id);
        const browser = await f.browser(await f.device());
        browser.hooks.beforeReplaced = async () => {
            throw answer;
        };
        return {
            file,
            browser,
            walk: async () => browser.client.walkRotation((await f.running())!),
        };
    }
    test.each([
        ['forbidden', 403],
        ['not-found', 404],
        ['unsupported', 501],
    ] as const)(
        'goes on without where the server says %s (%i): not theirs, or not there',
        async (code, status) => {
            const { walk } = await answeredWith(new DriveApiError('No.', code, status));
            await walk();
            expect(await f.running()).toBeNull();
        },
    );
    test.each([
        ['invalid', 400],
        ['held', 403],
        // The session is over (drive-api.ts).
        ['forbidden', 401],
        // A proxy's page.
        ['unavailable', 403],
        ['unavailable', 404],
        ['unavailable', 501],
        ['unavailable', 500],
    ] as const)(
        'stops at any other answer (%s, %i), and the next walk puts it back',
        async (code, status) => {
            const answer = new DriveApiError('No.', code, status);
            const { file, browser, walk } = await answeredWith(answer);
            await expect(walk()).rejects.toBe(answer);
            expect(asked(browser, 'freeze')).toEqual([]);
            browser.hooks.beforeReplaced = async () => {};
            await walk();
            expect(await f.running()).toBeNull();
            expect(await f.reads(plans, file)).toEqual(['Plans', 'Will']);
        },
    );

    test('and one of which nothing that is kept opens either holds no change up', async () => {
        const noise = await f.theirs.makes(plans.id);
        await start(plans);
        await f.theirs.rotates(plans.id, {
            key: generateKey(),
            under: await topKey(),
            name: 'Plans',
        });
        await f.theirs.rotates(noise.id);
        await endsWithoutManager();
        expect(await partsOf(noise.id)).not.toHaveLength(0);
        await start(plans);
        const browser = await f.browser(await f.device());
        await browser.client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        expect(asked(browser, 'freeze').flat()).toEqual([noise.id]);
        expect(await partsOf(noise.id)).toHaveLength(0);
        expect(await f.reads(plans)).toEqual(['Plans']);
    });
});
