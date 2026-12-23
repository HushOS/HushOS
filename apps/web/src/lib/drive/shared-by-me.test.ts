import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';

/*
 * What this person shares out, in one list. An item in a family folder is sealed under that folder's
 * keys, which this account's own client doesn't hold: it comes back without a name or a kind, and
 * opened from the list as it is, the sharing sheet would take a photo for a file it can't clean, and
 * share it with its location still in it.
 */

const {
    driveClient,
    driveKeys,
    forgetSpace,
    keepDeviceSpace,
    mySharingQueryOptions,
    registerSpace,
    watchOutgoing,
} = await import('./drive');
const { authClient } = await import('@/lib/auth/auth-client');

const unopened = (id: string, workspaceId: string) =>
    ({ id, workspaceId, openError: 'Not readable.', name: '', mime: null }) as unknown as DriveNode;
const opened = (node: object) =>
    ({ ...node, openError: null, name: 'beach.jpg', mime: 'image/jpeg' }) as unknown as DriveNode;

function familyFolder(workspaceId: string, openShared: DriveClient['openShared']) {
    registerSpace(workspaceId, {
        client: {
            openShared,
            open: async () => {},
            close() {},
            knows: () => false,
        } as unknown as DriveClient,
        groupId: 'g1',
        refuseWrite: () => null,
    });
}
afterEach(() => {
    forgetSpace('family-ws');
    vi.restoreAllMocks();
});

async function listed(nodes: DriveNode[]) {
    vi.spyOn(driveClient, 'mySharing').mockResolvedValue({
        shares: nodes.map((node) => ({ id: `share-${node.id}`, node })),
        links: nodes.map((node) => ({ id: `link-${node.id}`, node })),
    } as never);
    return new QueryClient().fetchQuery(mySharingQueryOptions);
}

test('a family folder’s item is opened by that folder’s client, once for its share and its link', async () => {
    const openShared = vi.fn(async (node) => opened(node));
    familyFolder('family-ws', openShared);
    const { shares, links } = await listed([unopened('photo', 'family-ws')]);
    expect(shares[0]!.node).toMatchObject({ name: 'beach.jpg', mime: 'image/jpeg' });
    expect(links[0]!.node).toMatchObject({ name: 'beach.jpg', mime: 'image/jpeg' });
    expect(openShared).toHaveBeenCalledOnce();
});

test('one the folder can’t open stays listed, to be stopped from here, and takes no other with it', async () => {
    familyFolder('family-ws', async (node) => {
        if (node.id === 'broken') throw new Error('No key.');
        return opened(node);
    });
    const { shares } = await listed([
        unopened('broken', 'family-ws'),
        unopened('photo', 'family-ws'),
    ]);
    expect(shares.map(({ node }) => node.openError)).toEqual(['Not readable.', null]);
});

test('a list read before the family’s folder was open here is read again as it opens, and only then', async () => {
    const queryClient = new QueryClient();
    const unwatch = watchOutgoing(queryClient);
    let shared = [unopened('photo', 'kept-ws'), unopened('sealed', 'kept-ws')];
    vi.spyOn(driveClient, 'mySharing').mockImplementation(
        async () => ({ shares: shared.map((node) => ({ id: node.id, node })), links: [] }) as never,
    );
    const read = () => queryClient.fetchQuery({ ...mySharingQueryOptions, staleTime: 0 });
    const stale = () => queryClient.getQueryState(driveKeys.mine)!.isInvalidated;
    const names = (list: Awaited<ReturnType<typeof read>>) =>
        list.shares.map(({ node }) => node.name);
    expect(names(await read())).toEqual(['', '']);

    // Another folder opens: nothing here is in it.
    familyFolder('other-ws', async (node) => opened(node));
    expect(stale()).toBe(false);
    // Drawn from this device's copy first, which can't open it.
    keepDeviceSpace('kept-ws', {
        groupId: 'g1',
        client: { close() {}, knows: () => false } as unknown as DriveClient,
    });
    expect(stale()).toBe(false);
    const open = async (node: object) => {
        if ((node as DriveNode).id === 'sealed') throw new Error('No key.');
        return opened(node);
    };
    familyFolder('kept-ws', open);
    expect(stale()).toBe(true);
    expect(names(await read())).toEqual(['beach.jpg', '']);

    // What it can't open it was asked for: nothing more to read the list again for.
    familyFolder('third-ws', open);
    expect(stale()).toBe(false);
    // Let go of and opened anew, it may.
    forgetSpace('kept-ws');
    familyFolder('kept-ws', async (node) => opened(node));
    expect(stale()).toBe(true);
    shared = [];
    await read();
    unwatch();
    for (const id of ['kept-ws', 'other-ws', 'third-ws']) forgetSpace(id);
});

test('a folder that opens while the list is on its way names its items too', async () => {
    familyFolder('other-ws', async (node) => {
        familyFolder('family-ws', async (late) => opened(late));
        return opened(node);
    });
    const { shares } = await listed([unopened('photo', 'family-ws'), unopened('film', 'other-ws')]);
    expect(shares.map(({ node }) => node.name)).toEqual(['beach.jpg', 'beach.jpg']);
    forgetSpace('other-ws');
});

test('a folder registered and not open yet is opened first', async () => {
    let isOpen = false;
    vi.spyOn(authClient.store, 'getState').mockReturnValue({ unlockedUserId: 'me' } as never);
    registerSpace('family-ws', {
        client: {
            open: async () => void (isOpen = true),
            openShared: async (node: DriveNode) => {
                if (!isOpen) throw new Error('Open Drive first.');
                return opened(node);
            },
            close() {},
            knows: () => false,
        } as unknown as DriveClient,
        groupId: 'g1',
        refuseWrite: () => null,
    });
    const { shares } = await listed([unopened('photo', 'family-ws')]);
    expect(shares[0]!.node.name).toBe('beach.jpg');
});
