import { QueryClient, queryOptions } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';

/*
 * Remove earlier versions deletes for good, a batch at a time: once a sign-out starts, no batch more.
 * The server is a stand-in that has 250 of them and takes 100 a time.
 */
const world = vi.hoisted(() => ({
    left: 250,
    /* Of those, the last ones are of files in the Trash, which only a newer server tells of. */
    trashed: 0,
    says: true,
    asked: 0,
    signedIn: true,
    signOutAt: 0,
    refreshed: 0,
    whileRefreshing: () => {},
    /* A family's folders: how much is in each, and which one is refused. */
    folders: {} as Record<string, number>,
    refused: '',
    sent: [] as string[],
}));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => world.signedIn }));
vi.mock('@/lib/billing/queries', () => ({ storageQueryOptions: { queryKey: ['storage'] } }));
vi.mock('@/lib/drive/drive', () => ({
    driveOpenQueryOptions: () => queryOptions({ queryKey: ['open'], queryFn: async () => true }),
    invalidateFolders: async () => {
        world.refreshed++;
        world.whileRefreshing();
    },
    stillWanted: () => () => {},
    driveClient: {
        discardSupersededVersions: async (_check: unknown, upTo?: string, folder?: string) => {
            if (folder) {
                world.sent.push(`${folder} ${upTo}`);
                if (folder === world.refused)
                    throw Object.assign(new Error('Not yours.'), {
                        status: 403,
                        code: 'forbidden',
                    });
                const purged = world.folders[folder]!;
                world.folders[folder] = 0;
                return { purged, remaining: 0, removable: 0 };
            }
            world.asked++;
            const purged = Math.min(100, world.left);
            world.left -= purged;
            if (world.asked === world.signOutAt) world.signedIn = false;
            return {
                purged,
                remaining: Math.max(0, world.left - world.trashed),
                ...(world.says && { removable: world.left }),
            };
        },
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({
    driveApi: {
        storageBreakdown: async (folder: string) => ({
            supersededBytes: '0',
            removableBytes: String(world.folders[folder]! * 10),
            removableUpTo: world.folders[folder] ? '9' : null,
        }),
    },
}));
const { removableVersions, removeEarlierVersions } = await import('./storage');
const own = () => removeEarlierVersions(new QueryClient(), 'me', [{ upTo: 'then' }]);
const all = (purged: number) => ({ purged, failure: null });

test('every batch goes while signed in; a sign-out part way sends no other and says nothing', async () => {
    expect(await own()).toEqual(all(250));
    expect(world.asked).toBe(3);
    Object.assign(world, { left: 250, asked: 0, signOutAt: 1, refreshed: 0 });
    expect(await own()).toBeNull();
    expect(world).toMatchObject({ asked: 1, left: 150, refreshed: 0 });
});

test('it goes on to those of files in the Trash, and by a server that doesn’t count them to where that says', async () => {
    Object.assign(world, { left: 250, trashed: 150, asked: 0, signOutAt: 0, signedIn: true });
    expect(await own()).toEqual(all(250));
    Object.assign(world, { left: 250, says: false, asked: 0 });
    expect(await own()).toEqual(all(100));
    Object.assign(world, { trashed: 0, says: true });
});

test('the size it asks with is all that goes; a server that doesn’t say has only the least it is, and at 0 there may be some', () => {
    const figures = { trashBytes: '9', trashItems: 1, supersededBytes: '5', supersededVersions: 1 };
    const said = (removableBytes: string) => removableVersions({ ...figures, removableBytes });
    expect(said('7')).toEqual({ bytes: 7n, all: true, any: true });
    expect(said('0')).toEqual({ bytes: 0n, all: true, any: false });
    // One restored has the bytes of the file itself: nothing comes back, and it is there all the same.
    const upTo = (removableUpTo: string | null) =>
        removableVersions({ ...figures, removableBytes: '0', removableUpTo });
    expect(upTo('2026-12-01T00:00:00.000Z')).toEqual({ bytes: 0n, all: true, any: true });
    expect(upTo(null)).toEqual({ bytes: 0n, all: true, any: false });
    expect(removableVersions(figures)).toEqual({ bytes: 5n, all: false, any: true });
    const none = { ...figures, supersededBytes: '0', supersededVersions: 0 };
    expect(removableVersions(none)).toEqual({ bytes: 0n, all: false, any: true });
});

test.each([
    ['', () => {}],
    [
        ', one of them failing for it',
        () => {
            throw new Error('You were signed out.');
        },
    ],
])('a sign-out while the figures are read again%s: nothing is said', async (_how, then) => {
    Object.assign(world, { left: 50, signOutAt: 0, signedIn: true });
    world.whileRefreshing = () => {
        world.signedIn = false;
        then();
    };
    expect(await own()).toBeNull();
    expect(world.left).toBe(0);
});

test('a family’s folders: each only up to what was shown, and one that is refused keeps its own and says how much is left', async () => {
    Object.assign(world, { signedIn: true, signOutAt: 0, whileRefreshing: () => {} });
    Object.assign(world, { folders: { a: 3, b: 5, c: 7 }, refused: 'b', sent: [] });
    const gone = await removeEarlierVersions(new QueryClient(), 'me', [
        { folder: 'a', upTo: '1' },
        { folder: 'b', upTo: '2' },
        { folder: 'c', upTo: '3' },
    ]);
    expect(gone).toMatchObject({ purged: 10, failure: { left: { bytes: 50n, any: true } } });
    expect(world.sent).toEqual(['a 1', 'b 2', 'c 3']);
});
