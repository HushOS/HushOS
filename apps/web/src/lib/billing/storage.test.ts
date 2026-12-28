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
}));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => world.signedIn }));
vi.mock('@/lib/billing/queries', () => ({ storageQueryOptions: { queryKey: ['storage'] } }));
vi.mock('@/lib/drive/drive', () => ({
    driveOpenQueryOptions: () => queryOptions({ queryKey: ['open'], queryFn: async () => true }),
    invalidateFolders: async () => {
        world.refreshed++;
        world.whileRefreshing();
    },
    driveClient: {
        discardSupersededVersions: async () => {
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
const { removableBytes, removeEarlierVersions } = await import('./storage');

test('every batch goes while signed in; a sign-out part way sends no other and says nothing', async () => {
    expect(await removeEarlierVersions(new QueryClient(), 'me')).toBe(250);
    expect(world.asked).toBe(3);
    Object.assign(world, { left: 250, asked: 0, signOutAt: 1, refreshed: 0 });
    expect(await removeEarlierVersions(new QueryClient(), 'me')).toBeNull();
    expect(world).toMatchObject({ asked: 1, left: 150, refreshed: 0 });
});

test('it goes on to those of files in the Trash, and by a server that doesn’t count them to where that says', async () => {
    Object.assign(world, { left: 250, trashed: 150, asked: 0, signOutAt: 0, signedIn: true });
    expect(await removeEarlierVersions(new QueryClient(), 'me')).toBe(250);
    Object.assign(world, { left: 250, says: false, asked: 0 });
    expect(await removeEarlierVersions(new QueryClient(), 'me')).toBe(100);
    Object.assign(world, { trashed: 0, says: true });
});

test('the size it asks with is all that goes; from a server that doesn’t say, what is outside the Trash, never 0', () => {
    const figures = { trashBytes: '9', trashItems: 1, supersededBytes: '5', supersededVersions: 1 };
    expect(removableBytes({ ...figures, removableBytes: '7' })).toBe(7n);
    expect(removableBytes(figures)).toBe(5n);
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
    expect(await removeEarlierVersions(new QueryClient(), 'me')).toBeNull();
    expect(world.left).toBe(0);
});
