import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { useSavePlace } from '@/lib/editor/save-place';

const own = { workspaceId: 'mine', rootId: 'top' };
const top = { id: 'top', workspaceId: 'mine', kind: 'folder' } as DriveNode;
const file = { id: 'doc', workspaceId: 'theirs', parentId: 'trip', kind: 'file' } as DriveNode;

function placeAnswered(folder: DriveNode) {
    const client = new QueryClient();
    vi.spyOn(client, 'fetchQuery').mockResolvedValue({ folder, children: [] });
    return renderHook(() => useSavePlace(own, true), {
        wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    }).result.current;
}

/*
 * What a share that ended leaves unsaved goes into the person's own top folder and no other, whatever
 * the server answers with. Fails if the text would be sealed into the folder it names.
 */
test.each([
    ['another folder', { ...top, id: 'trip' }],
    ['a folder of another drive', { ...top, workspaceId: 'theirs' }],
    ['a file', { ...top, kind: 'file' as const }],
])('%s is never taken for My files', async (_, folder) => {
    await expect(placeAnswered(folder).copyFolder(file, true)).rejects.toThrow('different item');
    expect((await placeAnswered(top).copyFolder(file, true)).folder).toEqual(top);
});
