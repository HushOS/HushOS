import type { RoomWait } from '@hushos/drive/making-room';
import type { DriveNode } from '@hushos/drive/client';
import { THUMBNAIL_MAX_BYTES } from '@hushos/crypto/drive';
import { plannedSize } from '@hushos/drive/transfers';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * What adding to an album takes of the family's space, which way a photo goes in, and that what goes in is
 * what was said.
 */

const FAMILY = 'family';
const MB = 1024 * 1024;
/* As they were picked. */
const photos = new Map<string, DriveNode>();
type Made = { size?: number; stored?: number; preview?: number; object?: string };
const photo = (id: string, workspaceId: string, made: Made = {}) => {
    const { size = 5000, stored = 9000, preview = 700, object = `object-${id}` } = made;
    const node = {
        id,
        workspaceId,
        trashedAt: null,
        kind: 'file',
        parentId: `folder-of-${workspaceId}`,
        name: `${id}.jpg`,
        metadata: { name: `${id}.jpg`, mime: 'image/jpeg' },
        content: { plaintextSize: size, thumbnailBytes: preview },
        currentVersion: { id: `version-${id}`, objectId: object, ciphertextSize: String(stored) },
    } as unknown as DriveNode;
    if (!photos.has(id)) photos.set(id, node);
    return node;
};
const album = {
    id: 'album',
    name: 'Lake',
    workspaceId: FAMILY,
    kind: 'folder',
} as unknown as DriveNode;
const world = vi.hoisted(() => ({
    inside: [] as unknown[],
    copied: [] as string[],
    queued: [] as string[],
    /* The upload that fails, once. */
    fails: null as string | null,
    /* What the feed has of a file by now, and what a save in this tab made of it; null once it is gone. */
    feed: {} as Record<string, unknown>,
    saved: {} as Record<string, unknown>,
    /* Items in the Trash with a folder above them, which their own rows don't say. */
    trashed: new Set<string>(),
    opened: [] as string[],
    /* What this account sealed of a photo's bytes; one here is another's word. */
    prints: {} as Record<string, { fingerprint: string; own: boolean }>,
    /* What happens while a file is read. */
    reading: null as ((id: string) => void) | null,
    /* One whose writer can't be told now. */
    untold: null as string | null,
    /* What the copies within the album's space were checked by. */
    checkedBy: [] as unknown[],
}));
const CHECKED = vi.hoisted(() => ({ wait: 'the act’s' }));

vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({
        // As the client's: one answer for each file, so the last of two versions has it for both.
        openPhotos: async (nodes: DriveNode[]) => {
            const said = new Map<string, object | null>();
            for (const { id, currentVersion } of nodes) {
                world.opened.push(id);
                const print = world.prints[currentVersion!.id] ?? world.prints[id];
                const open = print && { state: 'open', own: print.own, details: print };
                said.set(id, open ?? null);
            }
            return nodes.map(({ id }) => said.get(id)!);
        },
        catalogued: (id: string) => (id in world.feed ? world.feed[id] : photos.get(id)),
    }),
    copyInto: async (
        _client: unknown,
        nodes: DriveNode[],
        _into: DriveNode,
        said: (done: number) => void,
        rowOf: (node: DriveNode) => Promise<DriveNode>,
        checked: unknown,
        room?: RoomWait,
    ) => {
        world.checkedBy.push(checked);
        for (const [at, node] of nodes.entries()) {
            const row = await rowOf(node);
            // As a drive that makes room is asked again (packages/drive's making-room.ts).
            await room?.still?.();
            world.copied.push(row.currentVersion!.id);
            said(at + 1);
        }
    },
    fileNow: async (node: DriveNode) => world.saved[node.id] ?? node,
    folderQueryOptions: () => ({
        queryKey: ['album'],
        queryFn: () => ({ children: [...world.inside] }),
        // As the app's: a listing this recent is otherwise taken as it is.
        staleTime: 15_000,
    }),
    invalidateFolders: async () => {},
    refuseWrite: () => null,
    trashedNow: ({ id }: DriveNode) =>
        world.trashed.has(id) ||
        Boolean((world.feed as Record<string, DriveNode | null>)[id]?.trashedAt),
}));
vi.mock('@/lib/drive/checked', () => ({
    signedAs: async () => ({}),
    checkedAhead: async (nodes: DriveNode[]) => {
        if (nodes.some(({ id }) => id === world.untold)) throw new Error('Not checked.');
        return CHECKED;
    },
}));
vi.mock('@/lib/drive/save-copy', () => ({
    SAVE_COPY_MAX_BYTES: 256 * 1024 * 1024,
    copyStart: () => ({}),
    queueFileCopy: async (
        _start: unknown,
        _listed: DriveNode,
        resolve: () => Promise<{ node: DriveNode; name: string; still: () => Promise<unknown> }>,
    ) => {
        const { node, name, still } = await resolve();
        world.reading?.(node.id);
        await still();
        if (world.fails === name) {
            world.fails = null;
            throw new Error('Storage refused.');
        }
        world.queued.push(node.currentVersion!.id);
    },
}));

const { aboutStored, AddingChanged, addToAlbum, lately, sameAdding, versionsOf, whatToAdd } =
    await import('./add-to-album');
const client = new QueryClient();
const alone = (photos: readonly DriveNode[]) => [...photos];
const into = { workspaceId: FAMILY, album };
const none = versionsOf([]);
const stands = async () => {};
beforeEach(() => {
    photos.clear();
    Object.assign(world, { inside: [], copied: [], queued: [], fails: null, feed: {}, saved: {} });
    Object.assign(world, {
        trashed: new Set(),
        prints: {},
        opened: [],
        reading: null,
        untold: null,
    });
});
const went = (...nodes: DriveNode[]) => new Map(nodes.map((node) => [node.id, node]));
/* The same file with another version. */
const again = (node: DriveNode, made: Made = {}) => {
    const { currentVersion, ...others } = photo(node.id, node.workspaceId, made);
    return {
        ...others,
        currentVersion: { ...currentVersion!, id: `edited-${node.id}` },
    } as DriveNode;
};

describe('what goes in, and what it takes', () => {
    test('a copy takes what is stored; one encrypted again what its upload will, preview and all', async () => {
        const those = [photo('near', FAMILY), photo('far', 'own')];
        const again = plannedSize(5000, 700);
        expect((await whatToAdd(client, those, alone, into, none)).bytes).toBe(9000 + again);
        // Its padding and preview count: the file's own size would say too little.
        expect(again).toBeGreaterThan(5700);
    });

    test('one too large to encrypt again stays out, but the server copies it within the family', async () => {
        const most = photo('most', FAMILY, { size: 256 * MB });
        const over = photo('over', FAMILY, { size: 256 * MB + 1 });
        const theirs = [
            photo('mine', 'own', { size: 256 * MB }),
            photo('big', 'own', { size: 256 * MB + 1 }),
        ];
        const sent = await whatToAdd(client, theirs, alone, into, none);
        expect(sent).toMatchObject({ nodes: [theirs[0]], count: 1, large: 1 });
        const kept = await whatToAdd(client, [most, over], alone, into, none);
        expect(kept).toMatchObject({ nodes: [most, over], large: 0 });
    });

    test('a Live Photo whose video is missing there gets its video alone', async () => {
        const [still, video] = [photo('still', FAMILY), photo('video', FAMILY)];
        const whole = () => [still, video];
        world.inside = [photo('copy', FAMILY, { object: 'object-still' })];
        expect(await whatToAdd(client, [still], whole, into, none)).toMatchObject({
            nodes: [video],
            count: 1,
            bytes: 9000,
            there: 0,
        });
        world.inside.push(photo('copied', FAMILY, { object: 'object-video' }));
        expect(await whatToAdd(client, [still], whole, into, none)).toMatchObject({
            nodes: [],
            count: 0,
            there: 1,
        });
    });
});

test('files from this device are never said to take less than they do, whatever their preview', () => {
    for (const size of [1, 700, 5000, 65_000, 3 * MB, 300 * MB])
        for (const preview of [0, 700, THUMBNAIL_MAX_BYTES])
            expect(aboutStored([{ size }, { size }])).toBeGreaterThanOrEqual(
                2 * plannedSize(size, preview),
            );
});

describe('looked at again before they go', () => {
    let [one, two]: DriveNode[] = [];
    beforeEach(() => void ([one, two] = [photo('one', FAMILY), photo('two', FAMILY)]));
    const said = () => whatToAdd(client, [one!, two!], alone, into, none);

    test('one somebody else added meanwhile stays out, and what goes in is no longer what was said', async () => {
        const before = await said();
        expect(sameAdding(before, await said())).toBe(true);
        world.inside = [photo('theirs', FAMILY, { object: 'object-one' })];
        const now = await said();
        expect(now).toMatchObject({ nodes: [two], count: 1, bytes: 9000, there: 1 });
        expect(sameAdding(before, now)).toBe(false);
    });

    /* The rows picked are of the moment they were picked. */
    test.each(['saved', 'feed'] as const)(
        'one with another version since (%s) is said as it is now, with what that takes',
        async (where) => {
            const before = await said();
            world[where] = { one: again(one!, { stored: 12_000 }) };
            const now = await said();
            expect(now).toMatchObject({ count: 2, bytes: 12_000 + 9000 });
            expect(now.nodes[0]!.currentVersion!.id).toBe('edited-one');
            expect(sameAdding(before, now)).toBe(false);
            // Of the same size too: a face made unrecognisable may be.
            world[where] = { one: again(one!) };
            expect(sameAdding(before, await said())).toBe(false);
        },
    );

    /* Nothing was said yet that it could differ from, so it is held against what was picked. */
    test('the first thing said tells one replaced since it was picked, and its video too', async () => {
        const video = photo('video', FAMILY);
        const whole = () => [one!, video];
        const picked = versionsOf(whole());
        const first = (known = picked) => whatToAdd(client, [one!], whole, into, known);
        expect((await first()).changed).toBe(false);
        for (const which of [one!, video]) {
            world.feed = { [which.id]: again(which) };
            const said = await first();
            expect(said.changed).toBe(true);
            // Once that was said, it is what goes in.
            expect((await first(said.versions)).changed).toBe(false);
        }
        // One that is gone was picked too, but what went in already isn't missed.
        world.feed = { one: null };
        expect((await first()).changed).toBe(true);
        const gone = went(one!, video);
        expect((await whatToAdd(client, [one!], whole, into, picked, gone)).changed).toBe(false);
    });

    test('one that is gone since isn’t counted, nor asked for', async () => {
        world.feed = { one: null, two: { ...two!, trashedAt: '2026-12-28T00:00:00.000Z' } };
        expect(await said()).toMatchObject({ nodes: [], count: 0, bytes: 0 });
        // Nor does its video go in without it.
        const video = photo('video', FAMILY);
        const live = await whatToAdd(client, [one!], () => [one!, video], into, none);
        expect(live).toMatchObject({ nodes: [], count: 0, bytes: 0 });
    });

    /* Its own row says nothing of that, and its bytes can still be read. */
    test('one whose folder went to the Trash is gone too', async () => {
        world.trashed = new Set(['one']);
        expect(await said()).toMatchObject({ nodes: [two], count: 1, bytes: 9000 });
    });

    test('what went in before an error is not said again, or counted', async () => {
        const left = await whatToAdd(client, [one!, two!], alone, into, none, went(one!));
        expect(left).toMatchObject({ nodes: [two], count: 1, bytes: 9000, there: 0 });
    });
});

describe('the same photo picked twice', () => {
    const plan = (picked: DriveNode[], gone?: Map<string, DriveNode>) =>
        whatToAdd(client, picked, alone, into, none, gone);

    test('an original and its copy in another album go in once, and are charged once', async () => {
        const [one, copy] = [photo('one', FAMILY), photo('copy', FAMILY, { object: 'object-one' })];
        const said = await plan([one, copy]);
        expect(said).toMatchObject({ nodes: [one], count: 1, bytes: 9000, twice: 1, there: 0 });
        // Nor at the next try, once the first is in and the album doesn't list it yet.
        const next = await plan([one, copy], went(one));
        expect(next).toMatchObject({ nodes: [], count: 0, twice: 1 });
        // In the album, both are.
        world.inside = [photo('in', FAMILY, { object: 'object-one' })];
        expect(await plan([one, copy])).toMatchObject({ count: 0, twice: 0, there: 2 });
    });

    test('so does one from each space by its fingerprint, but not on somebody else’s word', async () => {
        const [mine, theirs] = [photo('mine', 'own'), photo('theirs', FAMILY)];
        world.prints = {
            mine: { fingerprint: 'same', own: true },
            theirs: { fingerprint: 'same', own: true },
        };
        expect(await plan([mine, theirs])).toMatchObject({ nodes: [mine], twice: 1 });
        world.prints.theirs!.own = false;
        expect(await plan([mine, theirs])).toMatchObject({ nodes: [mine, theirs], twice: 0 });
    });

    /* What went in is a version, not whatever its photo holds by the next try. */
    test.each(['the stored bytes', 'the fingerprint'])(
        'after a try that failed, one replaced since doesn’t stand for its new contents (%s)',
        async (by) => {
            const [first, other, old] = [
                photo('first', FAMILY, { object: 'object-a' }),
                photo('other', FAMILY, { object: by === 'the stored bytes' ? 'object-b' : 'b2' }),
                photo('old', FAMILY, { object: by === 'the stored bytes' ? 'object-a' : 'a2' }),
            ];
            const gone = new Map<string, DriveNode>();
            await addToAlbum(client, [first], album, gone, stands, () => {});
            world.feed = { first: again(first, { object: 'object-b' }) };
            if (by === 'the fingerprint')
                world.prints = Object.fromEntries(
                    Object.entries({
                        'version-first': 'a',
                        'edited-first': 'b',
                        other: 'b',
                        old: 'a',
                    }).map(([id, fingerprint]) => [id, { fingerprint, own: true }]),
                );
            expect(await plan([first, other, old], gone)).toMatchObject({
                nodes: [other],
                count: 1,
                twice: 1,
            });
        },
    );

    test('one that went in, was replaced and then moved there counts in both its versions', async () => {
        const [first, other, old] = [
            photo('first', 'own'),
            photo('other', 'own'),
            photo('old', 'own'),
        ];
        world.prints = Object.fromEntries(
            Object.entries({ 'version-first': 'a', 'edited-first': 'b', other: 'b', old: 'a' }).map(
                ([id, fingerprint]) => [id, { fingerprint, own: true }],
            ),
        );
        world.inside = [again(first, { object: 'object-b' })];
        expect(await plan([other, old], went(first))).toMatchObject({
            nodes: [],
            there: 1,
            twice: 1,
        });
    });

    test('only what could be one of those picked is opened, of an album of thousands', async () => {
        world.inside = [
            ...['a', 'b', 'c'].map((id) => photo(id, FAMILY, { size: 500 })),
            photo('alike', FAMILY, { size: 700 }),
        ];
        await plan([photo('one', FAMILY, { size: 700 }), photo('two', FAMILY, { size: 900 })]);
        expect(world.opened.sort()).toEqual(['alike', 'one']);
    });

    test('of two Live Photos with one picture, the second still brings its video', async () => {
        const [still, other] = [
            photo('still', FAMILY),
            photo('other', FAMILY, { object: 'object-still' }),
        ];
        const video = photo('video', FAMILY);
        const whole = ([first]: readonly DriveNode[]) =>
            first === other ? [other, video] : [still];
        expect(await whatToAdd(client, [still, other], whole, into, none)).toMatchObject({
            nodes: [still, video],
            count: 2,
            twice: 0,
        });
    });
});

describe('putting them in', () => {
    let [near, far, last]: DriveNode[] = [];
    beforeEach(
        () =>
            void ([near, far, last] = [
                photo('near', FAMILY),
                photo('far', 'own'),
                photo('last', 'own'),
            ]),
    );

    test('a second try after an error puts nothing in twice', async () => {
        const gone = new Map<string, DriveNode>();
        const nodes = [near!, far!, last!];
        world.fails = 'last.jpg';
        await expect(addToAlbum(client, nodes, album, gone, stands, () => {})).rejects.toThrow(
            'refused',
        );
        await addToAlbum(client, nodes, album, gone, stands, () => {});
        expect(world).toMatchObject({
            copied: ['version-near'],
            queued: ['version-far', 'version-last'],
        });
        // Checked with the others, and once.
        expect(world.checkedBy.every((by) => by === CHECKED)).toBe(true);
    });

    /* Neither the version that was said, which a save may have taken a place out of, nor one that wasn't. */
    test.each(['near', 'last'])(
        'one saved again while the others go (%s) stops there',
        async (id) => {
            const gone = new Map<string, DriveNode>();
            const node = photos.get(id)!;
            world.saved = { [id]: again(node) };
            const adding = addToAlbum(client, [far!, near!, last!], album, gone, stands, () => {});
            await expect(adding).rejects.toBeInstanceOf(AddingChanged);
            expect(
                [...world.copied, ...world.queued].filter((version) => version.endsWith(id)),
            ).toEqual([]);
            expect(gone.has(id)).toBe(false);
        },
    );

    test('one that goes to the Trash with its folder, or whose album does, is not sent', async () => {
        for (const trashed of ['last', 'album']) {
            world.queued = [];
            world.trashed = new Set();
            world.reading = () => world.trashed.add(trashed);
            const adding = addToAlbum(client, [last!], album, new Map(), stands, () => {});
            await expect(adding).rejects.toThrow(
                trashed === 'last' ? 'changed' : 'no longer there',
            );
            expect(world.queued).toEqual([]);
        }
    });

    /* Those before it may take minutes to go up, and it may take minutes to read. */
    test('each is asked about before it goes, and once the answer is no nothing more does', async () => {
        const gone = new Map<string, DriveNode>();
        for (const [allowed, went] of [
            [1, ['near']],
            [1, ['near']],
            [2, ['near', 'far']],
            [0, ['near', 'far']],
            // Read, but not sent: the last file has nobody after it to ask.
            [1, ['near', 'far']],
            [2, ['near', 'far', 'last']],
        ] as const) {
            let left = allowed;
            const stands = async () => {
                if (!left--) throw new Error('Somebody new.');
            };
            const adding = addToAlbum(client, [near!, far!, last!], album, gone, stands, () => {});
            if (went.length < 3) await expect(adding).rejects.toThrow('Somebody new.');
            else await adding;
            expect([...gone.keys()]).toEqual(went);
            expect([...world.copied, ...world.queued]).toEqual(went.map((id) => `version-${id}`));
        }
    });

    test('one that waited for room goes in only if who sees the album is still what was said', async () => {
        const room = { making: () => {}, signal: new AbortController().signal };
        let looks = 0;
        const stands = async () => {
            if (++looks === 2) throw new Error('Somebody new.');
        };
        const adding = addToAlbum(client, [near!], album, new Map(), stands, () => {}, room);
        await expect(adding).rejects.toThrow('Somebody new.');
        expect(world.copied).toEqual([]);
    });

    test('hundreds in a row are one question, one after a wait another, and a no is asked again', async () => {
        const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
        const ask = vi.fn(async () => {});
        const stands = lately(ask);
        for (let photo = 0; photo < 300; photo++) await stands();
        expect(ask).toHaveBeenCalledTimes(1);
        clock.mockReturnValue(5_000);
        ask.mockRejectedValueOnce(new Error('Somebody new.'));
        await expect(stands()).rejects.toThrow('Somebody new.');
        await stands();
        expect(ask).toHaveBeenCalledTimes(3);
        clock.mockRestore();
    });

    test('none goes in, by either way, while who wrote the last can’t be told', async () => {
        world.untold = last!.id;
        await expect(
            addToAlbum(client, [near!, far!, last!], album, new Map(), stands, () => {}),
        ).rejects.toThrow('Not checked.');
        expect(world).toMatchObject({ copied: [], queued: [] });
    });

    test('a new name or new details of the same version go along as they are now', async () => {
        world.feed = { near: { ...near!, name: 'Lake.jpg' } };
        await addToAlbum(client, [near!], album, new Map(), stands, () => {});
        expect(world.copied).toEqual(['version-near']);
    });
});
