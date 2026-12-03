import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';

/*
 * What this person shares out, in one list. An item in a family folder is sealed under that folder's
 * keys, which this account's own client doesn't hold: it comes back without a name or a kind, and
 * opened from the list as it is, the sharing sheet would take a photo for a file it can't clean, and
 * share it with its location still in it.
 */

const { driveClient, forgetSpace, mySharingQueryOptions, registerSpace } = await import('./drive');

const unopened = (id: string, workspaceId: string) =>
    ({ id, workspaceId, openError: 'Not readable.', name: '', mime: null }) as unknown as DriveNode;
const opened = (node: object) =>
    ({ ...node, openError: null, name: 'beach.jpg', mime: 'image/jpeg' }) as unknown as DriveNode;

function familyFolder(workspaceId: string, openShared: DriveClient['openShared']) {
    registerSpace(workspaceId, {
        client: { openShared, close() {}, knows: () => false } as unknown as DriveClient,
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
