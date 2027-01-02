import { DriveApiError } from '@hushos/drive/api';
import type { DriveNode, TrashItem } from '@hushos/drive/client';
import { MAX_TRASH_BATCH } from '@hushos/drive/protocol';
import { ROW_UNSETTLED, STILL_CATCHING_UP, WriteRefused } from '@hushos/drive/write-gate';
import { describe, expect, test } from 'vitest';
import { createSpaceRegistry, FAMILY_NOT_ACCEPTED, FOLDER_GONE } from './space-registry';
import {
    emptyPlan,
    emptyResult,
    FAMILY_TRASH_WORDS,
    myTrashWords,
    wholeTrashText,
    drainTrash,
    NOT_IN_TRASH,
    purgeRequests,
    restoreAll,
    restoreRequests,
    RUN_OVER,
    staysLine,
    trashKey,
    trashRun,
    type TrashRefused,
} from './trash-place';

const GROUP = 'group';
const MINE = 'ws-mine';
const FAMILY = 'ws-family';
const PHOTOS = 'ws-photos';

const node = (id: string, over: Partial<DriveNode> = {}) =>
    ({
        id,
        name: id,
        kind: 'file',
        workspaceId: FAMILY,
        parentId: `root-${over.workspaceId ?? FAMILY}`,
        trashedAt: '2026-12-01T10:00:00.000Z',
        ...over,
    }) as DriveNode;
/* A row as a run names it: its folder and its id. */
const key = (id: string, workspaceId = FAMILY) => trashKey({ workspaceId, id });
/* A trashed row; `inside`: folders above it that are in the Trash too. */
const row = (id: string, over: Partial<DriveNode> = {}, inside: string[] = []): TrashItem => {
    const at = node(id, over);
    const root = node(`root-${at.workspaceId}`, {
        workspaceId: at.workspaceId,
        parentId: null,
        kind: 'folder',
        trashedAt: null,
    });
    return {
        node: at,
        ancestors: [
            root,
            ...inside.map((name) => node(name, { workspaceId: at.workspaceId, kind: 'folder' })),
        ],
        parentTrashed: inside.length > 0,
        mayDelete: true,
    };
};

/*
 * Each place's requests against the app's own registry of Drive clients, which are fakes that
 * record what reached them. Delete forever can't be undone, so what matters is which client was
 * asked, for which workspace, and that nothing was when it mustn't be.
 */
function setup(groupId: string | null) {
    const sent: string[] = [];
    const state = {
        refusal: {} as Record<string, string | null>,
        waits: false,
        /* Runs as a request arrives, to change the world between two requests. */
        after: (_request: string) => {},
        refuseRestore: new Set<string>(),
        refusePurge: new Set<string>(),
        failTop: false,
        /* The session the run began in is still the one here. */
        signedIn: true,
        /* Runs while a restore wraps its key for the top folder, before the request goes. */
        whileWrapping: () => {},
        /* How many delete requests are turned away whole (409) before one is taken. */
        busyPurges: 0,
        /*
         * The write gate's wait for the feed, as a batch's client meets it: before the caller's checks
         * at the dispatch boundary (`beforeSend`) and the request itself.
         */
        gateWait: async () => {},
        /* The wait for the feed before a run starts, and what another device changed by the end of it. */
        feed: async (_at: string) => {},
        elsewhere: new Set<string>(),
        /* How often it was asked for. */
        asked: 0,
    };
    const fake = (name: string) => {
        const record = (what: string) => {
            sent.push(`${name} ${what}`);
            state.after(what);
        };
        return {
            close() {},
            knows: () => false,
            awaitFeed: async (at: string) => {
                await state.feed(at);
                return true;
            },
            changedSince: (_at: string, shown: { id: string }[]) => {
                state.asked++;
                return new Set(shown.map(({ id }) => id).filter((id) => state.elsewhere.has(id)));
            },
            // As packages/drive client.ts restore: asked again after the wrap, right before the request.
            restore: async (at: DriveNode, top?: DriveNode, beforeSend?: () => void) => {
                beforeSend?.();
                if (top) state.whileWrapping();
                beforeSend?.();
                record(`restore ${at.id}${top ? ` to ${top.id}` : ''}`);
                return at;
            },
            purge: async (at: DriveNode) => record(`purge ${at.id}`),
            listFolder: async (id: string) => {
                record(`list ${id}`);
                if (state.failTop) throw new Error('offline');
                return { folder: node(id, { kind: 'folder', trashedAt: null }) } as never;
            },
            restoreMany: async (workspaceId: string, ids: string[]) => {
                record(`restoreMany ${workspaceId} ${ids.join(',')}`);
                return {
                    results: ids.map((id) =>
                        state.refuseRestore.has(id)
                            ? {
                                  id,
                                  status: 'refused' as const,
                                  reason: 'parent-trashed' as const,
                                  message: 'Its folder is in the trash.',
                              }
                            : { id, status: 'restored' as const, changeSeq: 2 },
                    ),
                };
            },
            purgeMany: async (workspaceId: string, ids: string[], beforeSend?: () => void) => {
                await state.gateWait();
                beforeSend?.();
                record(`purgeMany ${workspaceId} ${ids.join(',')}`);
                if (state.busyPurges-- > 0)
                    throw new DriveApiError('Try again in a moment.', 'conflict', 409);
                return {
                    results: ids.map((id) =>
                        state.refusePurge.has(id)
                            ? {
                                  id,
                                  status: 'refused' as const,
                                  reason: 'not-trashed' as const,
                                  message: 'It isn’t in the trash any more.',
                              }
                            : { id, status: 'purged' as const },
                    ),
                };
            },
        };
    };
    const personal = fake('personal');
    const spaces = createSpaceRegistry(() => personal);
    for (const [workspaceId, name] of [
        [FAMILY, 'family'],
        [PHOTOS, 'photos'],
    ] as const)
        spaces.register(workspaceId, {
            groupId: GROUP,
            client: fake(name),
            refuseWrite: () => null,
            refuseChange: () => state.refusal[workspaceId] ?? null,
            waitsForKeyChange: () => state.waits,
        });
    const pauses = { onPause: () => {} };
    const run = trashRun(
        spaces as never,
        groupId === null ? { groupId, workspaceId: MINE } : { groupId },
        () => state.signedIn,
        async () => pauses.onPause(),
    );
    const place = {
        top: (item: TrashItem) => ({ id: `root-${item.node.workspaceId}`, name: 'Top' }),
    };
    return { sent, state, spaces, run, place, pauses };
}

describe('a run that starts while the feed is on its way', () => {
    test('what another device changed since it was listed stays, inside a picked folder too; the rest goes', async () => {
        const { sent, state, run } = setup(GROUP);
        // Both put back and trashed again elsewhere meanwhile.
        state.elsewhere = new Set(['b', 'folder']);
        const picked = [
            row('a'),
            row('b'),
            row('folder', { kind: 'folder' }),
            row('in it', {}, ['folder']),
        ];
        const { gone, error } = await run.purge([...picked, row('c', { workspaceId: PHOTOS })]);
        expect(gone).toEqual([key('a'), key('c', PHOTOS)]);
        expect((error as Error).message).toBe(ROW_UNSETTLED);
        expect(sent).toEqual([`family purgeMany ${FAMILY} a`, `photos purgeMany ${PHOTOS} c`]);
    });

    test('it waits once for all it was picked for, before the first request', async () => {
        const { sent, state, run } = setup(GROUP);
        let arrive = () => {};
        state.feed = () => new Promise((resolve) => (arrive = resolve));
        const many = Array.from({ length: MAX_TRASH_BATCH + 1 }, (_, n) => row(`f${n}`));
        const purged = run.purge(many);
        await new Promise((resolve) => setTimeout(resolve));
        expect(sent).toEqual([]);
        // The last of them, which goes in the second request, changed elsewhere.
        state.elsewhere = new Set([`f${MAX_TRASH_BATCH}`]);
        arrive();
        expect((await purged).gone).toHaveLength(MAX_TRASH_BATCH);
        expect(state.asked).toBe(1);
        expect(sent).toHaveLength(1);
    });

    test('put back: those changed elsewhere are named, and the top folder is read after the wait', async () => {
        const { sent, state, run, place } = setup(GROUP);
        state.elsewhere = new Set(['b']);
        state.feed = async () => void sent.push('feed in');
        const picked = [row('a'), row('b'), row('homeless', {}, ['gone'])];
        const { failed } = await restoreAll(picked, place, run);
        expect(failed.map(({ item, error }) => [item.node.id, (error as Error).message])).toEqual([
            ['b', ROW_UNSETTLED],
        ]);
        expect(sent).toEqual([
            'feed in',
            `family restoreMany ${FAMILY} a`,
            `family list root-${FAMILY}`,
            `family restore homeless to root-${FAMILY}`,
        ]);
    });

    test('a folder whose feed doesn’t come in time stays, all of it, though it catches up while the rest goes', async () => {
        const { sent, state, run, place } = setup(GROUP);
        state.feed = async (at) => {
            if (at === PHOTOS) throw new WriteRefused(STILL_CATCHING_UP);
        };
        const picked = () => [row('a'), row('c', { workspaceId: PHOTOS })];
        const { gone, error } = await run.purge(picked());
        expect(gone).toEqual([key('a')]);
        expect((error as Error).message).toBe(STILL_CATCHING_UP);
        const { failed } = await restoreAll(picked(), place, run);
        expect(
            failed.map(({ item, error: why }) => [item.node.id, (why as Error).message]),
        ).toEqual([['c', STILL_CATCHING_UP]]);
        expect(sent).toEqual([`family purgeMany ${FAMILY} a`, `family restoreMany ${FAMILY} a`]);
    });

    test('signed out, or the family refused, while it waits: nothing is sent', async () => {
        for (const ends of [
            (world: ReturnType<typeof setup>) => void (world.state.signedIn = false),
            (world: ReturnType<typeof setup>) => void (world.state.refusal[FAMILY] = 'Read only.'),
        ]) {
            const world = setup(GROUP);
            world.state.feed = async () => ends(world);
            const { gone, error } = await world.run.purge([row('a')]);
            expect(gone).toEqual([]);
            expect(error).not.toBeNull();
            expect(world.sent).toEqual([]);
        }
    });
});

describe('which client a Trash row’s request goes through', () => {
    test('each family folder’s rows go to its own client, never this person’s own', async () => {
        const { sent, run } = setup(GROUP);
        const { gone } = await run.purge([row('a'), row('b', { workspaceId: PHOTOS })]);
        await run.restoreMany([row('c'), row('d', { workspaceId: PHOTOS })]);
        expect(gone).toEqual([key('a'), key('b', PHOTOS)]);
        expect(sent).toEqual([
            `family purgeMany ${FAMILY} a`,
            `photos purgeMany ${PHOTOS} b`,
            `family restoreMany ${FAMILY} c`,
            `photos restoreMany ${PHOTOS} d`,
        ]);
    });

    test('My files’ rows go to this person’s own client', async () => {
        const { sent, run } = setup(null);
        await run.purge([row('mine', { workspaceId: MINE })]);
        await run.restore(row('back', { workspaceId: MINE }));
        expect(sent).toEqual([`personal purgeMany ${MINE} mine`, 'personal restore back']);
    });

    test('a family left while its Trash is on screen: nothing is sent, and not through another client', async () => {
        const { sent, spaces, run } = setup(GROUP);
        spaces.prune(GROUP, []);
        const { gone, error } = await run.purge([row('a')]);
        expect(gone).toEqual([]);
        expect((error as Error).message).toBe(RUN_OVER);
        await expect(run.restore(row('a'))).rejects.toThrow(RUN_OVER);
        expect(sent).toEqual([]);
        // One begun since finds its folder gone.
        const later = trashRun(
            spaces as never,
            { groupId: GROUP },
            () => true,
            async () => {},
        );
        await expect(later.restore(row('a'))).rejects.toThrow(FOLDER_GONE);
        expect(sent).toEqual([]);
    });

    test('a workspace no family of this device has is never asked for from the family’s Trash', async () => {
        // Never registered, so the registry would hand out this person's own client.
        const { sent, run } = setup(GROUP);
        const stranger = row('x', { workspaceId: 'ws-unknown' });
        expect((await run.purge([stranger])).gone).toEqual([]);
        await expect(run.restore(stranger)).rejects.toThrow(FOLDER_GONE);
        expect(sent).toEqual([]);
        // Nor a family folder's row from My files' Trash.
        const mine = setup(null);
        expect((await mine.run.purge([row('a')])).gone).toEqual([]);
        expect(mine.sent).toEqual([]);
    });

    test('a folder this device stops being able to write halfway keeps what is left', async () => {
        const { sent, state, run } = setup(GROUP);
        state.after = (request) => {
            if (request.startsWith(`purgeMany ${FAMILY}`)) state.refusal[PHOTOS] = 'Keys changed.';
        };
        const seen: string[] = [];
        const { gone, error } = await run.purge(
            [row('a'), row('b', { workspaceId: PHOTOS })],
            (ids) => seen.push(...ids),
        );
        expect(gone).toEqual([key('a')]);
        // The rows that leave the list are only those the server said are gone.
        expect(seen).toEqual([key('a')]);
        expect((error as Error).message).toBe('Keys changed.');
        expect(sent).toEqual([`family purgeMany ${FAMILY} a`]);
    });
});

describe('a Trash run and the write gate', () => {
    test('emptying the Trash asks whether the session stands again where each request leaves', async () => {
        let signedIn = true;
        let sent = 0;
        // The client's request: a sign-out starts while the drive is confirmed, before it leaves.
        const step = async (beforeSend: () => void) => {
            signedIn = false;
            beforeSend();
            sent += 1;
            return { purged: 10, remaining: 0 };
        };
        expect(await drainTrash(step, () => signedIn)).toBeNull();
        expect(sent).toBe(0);
    });

    test('a family refused while a delete waits for the feed sends nothing: its checks are asked where it leaves', async () => {
        const { sent, state, run } = setup(GROUP);
        // The family's latest check went unanswered meanwhile.
        state.gateWait = async () => {
            state.refusal[FAMILY] = FAMILY_NOT_ACCEPTED;
        };
        const { gone, error } = await run.purge([row('a')]);
        expect(gone).toEqual([]);
        expect((error as Error).message).toBe(FAMILY_NOT_ACCEPTED);
        expect(sent).toEqual([]);
    });
});

describe('a run and the session it began in', () => {
    test('a delete waiting to be sent again after a 409 is never sent once a sign-out starts', async () => {
        const { sent, state, run, pauses } = setup(GROUP);
        state.busyPurges = 1;
        // The old cookie still works at this point: only the run itself can stop.
        pauses.onPause = () => (state.signedIn = false);
        const { gone, error } = await run.purge([row('a')]);
        expect(sent).toEqual([`family purgeMany ${FAMILY} a`]);
        expect(gone).toEqual([]);
        expect((error as Error).message).toBe(RUN_OVER);
    });

    test('after a sign-out starts the next folder’s rows stay, in My files as in the family', async () => {
        const { sent, state, run } = setup(GROUP);
        state.after = () => (state.signedIn = false);
        const seen: string[] = [];
        await run.purge([row('a'), row('b', { workspaceId: PHOTOS })], (ids) => seen.push(...ids));
        expect(sent).toEqual([`family purgeMany ${FAMILY} a`]);
        // The answer that came after it changes nothing on screen.
        expect(seen).toEqual([]);
        const mine = setup(null);
        mine.state.signedIn = false;
        await expect(mine.run.restore(row('m', { workspaceId: MINE }))).rejects.toThrow(RUN_OVER);
        expect((await mine.run.purge([row('m', { workspaceId: MINE })])).gone).toEqual([]);
        expect(mine.sent).toEqual([]);
    });

    test('restoring several stops, and reports nothing of the old session', async () => {
        const { sent, state, place, run } = setup(GROUP);
        state.after = (request) => {
            if (request.startsWith('restore first')) state.signedIn = false;
        };
        const strays = [row('first', {}, ['Trips']), row('second', {}, ['Trips'])];
        const { moved, failed } = await restoreAll(strays, place, run);
        expect(sent).toEqual([
            `family list root-${FAMILY}`,
            `family restore first to root-${FAMILY}`,
        ]);
        expect(moved).toEqual([]);
        expect(failed).toEqual([]);
    });

    test('My files’ Empty Trash never asks the server again after a sign-out starts', async () => {
        let signedIn = true;
        let steps = 0;
        const step = async () => {
            steps += 1;
            if (steps === 2) signedIn = false;
            return { purged: 100, remaining: 1000 - steps * 100 };
        };
        const said: number[] = [];
        expect(
            await drainTrash(
                step,
                () => signedIn,
                (n) => said.push(n),
            ),
        ).toBeNull();
        expect(steps).toBe(2);
        expect(said).toEqual([100]);
        // Ended while the listings refresh between two steps, or before the first: nothing more goes.
        signedIn = true;
        steps = 0;
        const more = async () => ((steps += 1), { purged: 1, remaining: 9 });
        expect(
            await drainTrash(
                more,
                () => signedIn,
                async () => (signedIn = false),
            ),
        ).toBeNull();
        expect(await drainTrash(more, () => signedIn)).toBeNull();
        expect(steps).toBe(1);
        // Nor is the refusal that a sign-out causes said to whoever is here next.
        const refused = async () => {
            signedIn = false;
            throw new Error('You were signed out.');
        };
        signedIn = true;
        expect(await drainTrash(refused, () => signedIn)).toBeNull();
        signedIn = true;
        await expect(
            drainTrash(
                async () => Promise.reject(new Error('busy')),
                () => signedIn,
            ),
        ).rejects.toThrow('busy');
    });

    test('a folder that turns read-only while the key is wrapped for its top gets nothing', async () => {
        const { sent, state, place, run } = setup(GROUP);
        state.whileWrapping = () => (state.refusal[FAMILY] = 'Keys changed.');
        const { failed, moved } = await restoreAll([row('beach', {}, ['Trips'])], place, run);
        expect(moved).toEqual([]);
        expect((failed[0]!.error as Error).message).toBe('Keys changed.');
        expect(sent).toEqual([`family list root-${FAMILY}`]);
    });
});

describe('a run and the family it was confirmed for', () => {
    const LIMIT = 10_000;

    test(
        'a check that gets no answer between two batches: the rest stay, and the run says why',
        async () => {
            const { sent, state, spaces, run } = setup(GROUP);
            state.after = () => spaces.checked(GROUP, 'unanswered');
            const { gone, error } = await run.purge([row('a'), row('b', { workspaceId: PHOTOS })]);
            expect(sent).toEqual([`family purgeMany ${FAMILY} a`]);
            expect(gone).toEqual([key('a')]);
            expect((error as Error).message).toBe(FAMILY_NOT_ACCEPTED);
            // The family is still the one on screen: what went is said, and the rows are still listed.
            expect(run.stands()).toBe(true);
            expect(spaces.refuseChange(FAMILY)).toBeNull();
            // Answered again, the same run may go on.
            state.after = () => {};
            spaces.checked(GROUP, 'accepted');
            expect((await run.purge([row('b', { workspaceId: PHOTOS })])).gone).toEqual([
                key('b', PHOTOS),
            ]);
        },
        LIMIT,
    );

    test(
        'no answer while a 409 waits to be sent again, or a key is wrapped for the top folder: not sent',
        async () => {
            const busy = setup(GROUP);
            busy.state.busyPurges = 1;
            // A pass that failed before it asked about any family checked none of them.
            busy.pauses.onPause = () => busy.spaces.checked(null, 'unanswered');
            expect((await busy.run.purge([row('a')])).gone).toEqual([]);
            expect(busy.sent).toEqual([`family purgeMany ${FAMILY} a`]);
            const wrap = setup(GROUP);
            wrap.state.whileWrapping = () => wrap.spaces.checked(GROUP, 'unanswered');
            const stray = row('beach', {}, ['Trips']);
            expect((await restoreAll([stray], wrap.place, wrap.run)).moved).toEqual([]);
            expect(wrap.sent).toEqual([`family list root-${FAMILY}`]);
        },
        LIMIT,
    );

    test.each([
        [
            'let go of and registered again',
            (spaces: ReturnType<typeof setup>['spaces']) => {
                const held = spaces.clientFor(FAMILY);
                spaces.prune(GROUP, []);
                for (const workspaceId of [FAMILY, PHOTOS])
                    spaces.register(workspaceId, {
                        groupId: GROUP,
                        client: held,
                        refuseWrite: () => null,
                    });
            },
        ],
        [
            'refused and accepted again',
            (spaces: ReturnType<typeof setup>['spaces']) => {
                spaces.checked(GROUP, 'refused');
                spaces.checked(GROUP, 'accepted');
            },
        ],
    ])(
        'a family %s while a request is out: its answer says nothing, and nothing more goes',
        async (_how, happens) => {
            const { sent, state, spaces, run } = setup(GROUP);
            state.after = () => {
                state.after = () => {};
                happens(spaces);
            };
            const seen: string[] = [];
            await run.purge([row('a'), row('b', { workspaceId: PHOTOS })], (ids) =>
                seen.push(...ids),
            );
            expect(sent).toEqual([`family purgeMany ${FAMILY} a`]);
            expect(seen).toEqual([]);
            // What the view asks before it says anything: a toast would name a file of that family.
            expect(run.stands()).toBe(false);
            // My files' runs have nothing to do with it.
            const mine = trashRun(
                spaces as never,
                { groupId: null, workspaceId: MINE },
                () => true,
                async () => {},
            );
            expect((await mine.purge([row('m', { workspaceId: MINE })])).gone).toEqual([
                key('m', MINE),
            ]);
            // One begun now is for the family as it is now.
            const now = trashRun(
                spaces as never,
                { groupId: GROUP },
                () => true,
                async () => {},
            );
            expect((await now.purge([row('b', { workspaceId: PHOTOS })])).gone).toEqual([
                key('b', PHOTOS),
            ]);
        },
        LIMIT,
    );
});

test('My files’ Trash deletes nothing in another workspace, a share’s or a family folder’s', async () => {
    const { sent, run } = setup(null);
    const { gone, error } = await run.purge([row('theirs', { workspaceId: 'ws-someone-else' })]);
    expect(gone).toEqual([]);
    expect((error as Error).message).toBe(NOT_IN_TRASH);
    await expect(run.restore(row('a'))).rejects.toThrow(FOLDER_GONE);
    expect(sent).toEqual([]);
});

test('a run’s requests are counted per folder, as they are sent', async () => {
    const items = [row('a'), row('b', { workspaceId: PHOTOS }), row('stray', {}, ['Trips'])];
    expect(restoreRequests(items)).toBe(3);
    const trips = row('Trips', { kind: 'folder' });
    const inside = row('beach', { parentId: 'Trips' }, ['Trips']);
    const picked = [trips, inside, row('b', { workspaceId: PHOTOS })];
    expect(purgeRequests(picked)).toBe(2);
    const { sent, run } = setup(GROUP);
    await run.purge(picked);
    expect(sent).toHaveLength(2);
});

/*
 * An id is unique only within a folder: a server listing the same one in two family folders must not
 * have the person delete a row they didn't pick, or see one leave the list that is still there.
 */
describe('two family folders’ rows with the same id', () => {
    const trips = row('same', { kind: 'folder' });
    const photo = row('same', { workspaceId: PHOTOS, name: 'other' });
    const inTrips = row('beach', { parentId: 'same' }, ['same']);
    const elsewhere = row('tree', { workspaceId: PHOTOS, parentId: 'same' }, ['same']);

    test('each is deleted on its own, and only what went leaves the list', async () => {
        const { sent, state, run } = setup(GROUP);
        state.after = () => (state.refusal[PHOTOS] = 'Keys changed.');
        const seen: string[] = [];
        // In Photos, `tree` is inside a folder of that id that isn't picked: it isn't covered by Trips.
        const { gone } = await run.purge([trips, inTrips, elsewhere], (keys) => seen.push(...keys));
        expect(sent).toEqual([`family purgeMany ${FAMILY} same`]);
        expect(gone).toEqual([trashKey(trips.node), trashKey(inTrips.node)]);
        expect(seen).toEqual(gone);
        expect(purgeRequests([trips, inTrips, elsewhere])).toBe(2);
    });

    test('a failure is told of the row it happened to', async () => {
        const { state, place, run } = setup(GROUP);
        state.refusal[PHOTOS] = 'Keys changed.';
        const back: string[] = [];
        const { failed } = await restoreAll([trips, photo], place, run, {
            back: (keys) => back.push(...keys),
        });
        expect(failed.map(({ item }) => item)).toEqual([photo]);
        expect(back).toEqual([trashKey(trips.node)]);
    });
});

describe('putting several back', () => {
    test('an item whose folder stays in the Trash goes to the top of its own place', async () => {
        const { sent, place, run } = setup(GROUP);
        const beach = row('beach', { workspaceId: PHOTOS }, ['Trips']);
        const recipe = row('recipe', {}, ['Food']);
        const { failed, moved } = await restoreAll([row('list'), beach, recipe], place, run);
        expect(failed).toEqual([]);
        expect(moved).toEqual([beach, recipe]);
        expect(sent).toEqual([
            `family restoreMany ${FAMILY} list`,
            `photos list root-${PHOTOS}`,
            `photos restore beach to root-${PHOTOS}`,
            `family list root-${FAMILY}`,
            `family restore recipe to root-${FAMILY}`,
        ]);
    });

    test('with its folder picked too it goes back inside, and to the top if the folder can’t', async () => {
        const trips = row('Trips', { kind: 'folder' });
        const inside = row('beach', { parentId: 'Trips' }, ['Trips']);
        const both = setup(GROUP);
        expect((await restoreAll([inside, trips], both.place, both.run)).moved).toEqual([]);
        expect(both.sent).toEqual([`family restoreMany ${FAMILY} Trips,beach`]);

        const stuck = setup(GROUP);
        stuck.state.refuseRestore = new Set(['beach']);
        const { moved } = await restoreAll([inside, trips], stuck.place, stuck.run);
        expect(moved).toEqual([inside]);
        expect(stuck.sent.at(-1)).toBe(`family restore beach to root-${FAMILY}`);
    });

    test('a key change that hasn’t reached the top folder: nothing is wrapped, and it says to wait', async () => {
        const { sent, state, place, run } = setup(GROUP);
        state.waits = true;
        const { failed } = await restoreAll([row('beach', {}, ['Trips'])], place, run);
        expect((failed[0]!.error as Error).message).toBe(
            'This folder is being updated. Try again in a moment.',
        );
        expect(sent).toEqual([`family list root-${FAMILY}`]);
        // Back in its own place no key moves, so the key change holds nothing up.
        const home = await restoreAll([row('list')], place, run);
        expect(home.failed).toEqual([]);
    });

    test('a folder that loses its write state while its top is read gets nothing', async () => {
        const { sent, state, place, run } = setup(GROUP);
        state.after = (request) => {
            if (request.startsWith('list')) state.refusal[FAMILY] = 'Keys changed.';
        };
        const { failed, moved } = await restoreAll([row('beach', {}, ['Trips'])], place, run);
        expect(moved).toEqual([]);
        expect(failed).toHaveLength(1);
        expect(sent).toEqual([`family list root-${FAMILY}`]);
    });

    test('one that fails leaves the others restored, each failure with its own reason', async () => {
        const { state, place, run } = setup(GROUP);
        state.failTop = true;
        const home = row('list');
        const stray = row('beach', {}, ['Trips']);
        const back: string[] = [];
        const { failed, moved } = await restoreAll([stray, home], place, run, {
            back: (ids) => back.push(...ids),
        });
        expect(back).toEqual([key('list')]);
        expect(moved).toEqual([]);
        expect(failed.map(({ item }) => item)).toEqual([stray]);
        expect(failed[0]!.error).not.toBeInstanceOf(DriveApiError);
    });
});

/*
 * Empty Trash on the family folders' tab once said "Trash emptied" while items in folders this
 * device can't change stayed behind, unsaid, and while folders it couldn't open weren't listed.
 */
describe('emptying the family folders’ Trash', () => {
    const refusedIn =
        (workspaceId: string, why: TrashRefused) =>
        (item: TrashItem): TrashRefused =>
            item.node.workspaceId === workspaceId ? why : null;
    const words = FAMILY_TRASH_WORDS;

    test('an item in a folder this device can’t change is never asked for, and is said to stay', () => {
        const writable = row('a');
        const locked = row('b', { workspaceId: PHOTOS });
        const plan = emptyPlan([writable, locked], refusedIn(PHOTOS, 'read-only'));
        expect(plan.going).toEqual([writable]);
        expect(words.emptyText(plan)).toBe(
            '1 item is deleted for everyone in the family. 1 item this device can’t change stays. This can’t be undone.',
        );
        expect(staysLine(plan)).toBe('Items this device can’t change stay up to 30 days.');
    });

    test('what isn’t this person’s to delete is never asked for, and is said to wait', () => {
        const mine = row('a');
        const plan = emptyPlan(
            [mine, { ...row('b'), mayDelete: false }, row('c', { workspaceId: PHOTOS })],
            refusedIn(PHOTOS, 'read-only'),
        );
        expect(plan).toMatchObject({ going: [mine], others: 1, stays: 1 });
        expect(staysLine(plan)).toContain(
            'Only a family manager can delete what others added or changed.',
        );
    });

    test('a folder whose keys changed points to Check again, which this device can do', () => {
        const plan = emptyPlan(
            [row('a'), row('b', { workspaceId: PHOTOS })],
            refusedIn(PHOTOS, 'keys-changed'),
        );
        const again = 'If a folder’s keys changed, check it again.';
        expect(words.emptyText(plan)).toContain(again);
        expect(staysLine(plan)).toContain(again);
        expect(emptyResult({ ...plan, asked: 1, gone: 1, why: '' }).description).toBe(
            `1 item this device can’t change is still there. ${again}`,
        );
    });

    test('with nothing skipped it says all, and a folder takes what is inside it, asked for once', async () => {
        const top = row('Trips', { kind: 'folder' });
        const inside = row('beach', { parentId: 'Trips' }, ['Trips']);
        const loose = row('loose');
        const plan = emptyPlan([top, inside, loose], () => null);
        expect(words.emptyText(plan)).toBe(
            'All 3 items are deleted for everyone in the family. What’s inside a folder goes with it. This can’t be undone.',
        );
        expect(staysLine(plan)).toBeNull();
        const { sent, run } = setup(GROUP);
        const { gone } = await run.purge(plan.going);
        expect(sent).toEqual([`family purgeMany ${FAMILY} Trips,loose`]);
        expect(gone).toHaveLength(3);
    });

    test('a folder that isn’t deleted counts what stayed inside it', async () => {
        const top = row('Trips', { kind: 'folder' });
        const plan = emptyPlan(
            [top, row('beach', { parentId: 'Trips' }, ['Trips']), row('loose')],
            () => null,
        );
        const { state, run } = setup(GROUP);
        state.refusePurge = new Set(['Trips']);
        const { gone } = await run.purge(plan.going);
        expect(gone).toEqual([key('loose')]);
        expect(
            emptyResult({ ...plan, asked: 3, gone: gone.length, why: 'It isn’t in the Trash.' }),
        ).toMatchObject({
            type: 'error',
            description: '2 of 3 items couldn’t be deleted. It isn’t in the Trash.',
        });
    });

    test('family folders this device couldn’t open: never “all”, never “Trash emptied”', () => {
        const plan = emptyPlan([row('a'), row('b')], () => null, true);
        expect(words.emptyText(plan)).not.toContain('All ');
        expect(words.emptyText(plan)).toContain(
            'Trash in family folders that couldn’t be opened stays.',
        );
        // Even with nothing listed at all, the page explains rather than calling it empty.
        expect(staysLine(emptyPlan([], () => null, true))).toBe(
            'Some family folders couldn’t be opened, so their Trash isn’t shown.',
        );
        expect(emptyResult({ ...plan, asked: 2, gone: 2, why: '' })).toMatchObject({
            type: 'warning',
            description: 'Trash in family folders that couldn’t be opened is still there.',
        });
    });

    test('“Trash emptied” only when nothing is left, and a failure still says what stays', () => {
        const plan = { stays: 0, keysChanged: false, unopened: false };
        expect(emptyResult({ ...plan, asked: 2, gone: 2, why: '' }).title).toBe('Trash emptied');
        expect(emptyResult({ ...plan, asked: 2, gone: 2, why: '', changed: true }).title).toBe(
            'Trash emptied, except for what changed meanwhile',
        );
        expect(emptyResult({ ...plan, stays: 2, asked: 3, gone: 2, why: 'Why.' })).toMatchObject({
            type: 'error',
            description:
                '1 of 3 items couldn’t be deleted. Why. 2 items this device can’t change are still there.',
        });
    });
});

test('Empty Trash names only its own list: My files’ beside the family’s, and for everyone only there', () => {
    expect(myTrashWords(true).emptyTitle).toBe('Empty My files’ Trash?');
    expect(wholeTrashText(1, '9 KB')).toBe('1 item (9 KB) is deleted. This can’t be undone.');
    // Someone in no family has one Trash, and reads nothing about another.
    expect(myTrashWords(false).emptyTitle).not.toContain('My files');
    for (const items of [[row('a')], [row('a'), row('b')], [row('f', { kind: 'folder' })]]) {
        expect(FAMILY_TRASH_WORDS.deleteText(items)).toContain('for everyone in the family');
        expect(myTrashWords(true).deleteText(items)).not.toContain('family');
    }
});
