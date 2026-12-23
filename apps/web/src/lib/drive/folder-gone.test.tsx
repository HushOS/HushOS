import type { DriveClient } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import {
    deviceFolderQueryOptions,
    driveKeys,
    folderQueryOptions,
    forgetSpace,
    registerSpace,
} from '@/lib/drive/drive';

/*
 * A family lets somebody go while one of its folders is open: the folder's client goes, then its rows,
 * and the page over it is drawn once more before it closes. Fails if that drawing throws, which takes
 * down the whole app and with it whatever is unsaved in it.
 */
test.each([
    ['the folder page', deviceFolderQueryOptions],
    ['what else lists the folder', folderQueryOptions],
])('%s is still drawn once the family folder is let go of', async (name, options) => {
    const workspaceId = `gone from ${name}`;
    const client = new QueryClient();
    const listing = { folder: { id: 'trip', name: 'Trip' }, children: [], ancestors: [] };
    registerSpace(workspaceId, {
        groupId: 'g1',
        refuseWrite: () => null,
        client: {
            close() {},
            knows: () => true,
            settledListing: () => listing,
            localListing: () => listing,
            listFolder: async () => listing,
        } as unknown as DriveClient,
    });
    function Page() {
        const { data } = useQuery({ ...options('trip', workspaceId), retry: false });
        return <p>{data?.folder.name ?? 'Not here'}</p>;
    }
    const page = (
        <QueryClientProvider client={client}>
            <Page />
        </QueryClientProvider>
    );
    const { rerender } = render(page);
    expect(screen.getByText('Trip')).toBeTruthy();
    await act(async () => {
        forgetSpace(workspaceId);
        client.removeQueries({ queryKey: driveKeys.folder('trip') });
    });
    rerender(
        <QueryClientProvider client={client}>
            <Page />
        </QueryClientProvider>,
    );
    expect(await screen.findByText('Not here')).toBeTruthy();
});
