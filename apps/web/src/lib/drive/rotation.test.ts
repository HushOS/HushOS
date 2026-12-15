import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, queryOptions } from '@tanstack/react-query';
import { describe, expect, test, vi } from 'vitest';

/*
 * The item a share sheet seals under is read back from its folder's listing
 * (currentNode), which must come from the client of the folder the item is
 * in: a family folder's item is not in My files, whose client answers 404 for
 * its parent, and sharing anything below a family folder's top level failed.
 * The listing query's shape is the app's; the clients stand in for the server.
 */

const FAMILY = 'f0f0f0f0-0000-4000-8000-000000000001';
const parent = 'parent-folder';
const stale = {
    id: 'item',
    workspaceId: FAMILY,
    parentId: parent,
    keyEpoch: 3,
    name: 'Taxes.pdf',
} as DriveNode;

const clients = vi.hoisted(() => ({
    /* The key the family folder's item is at, as its listing says. */
    epoch: 7,
    family: { listFolder: async (_id: string): Promise<unknown> => null },
    personal: {
        listFolder: async (_id: string): Promise<unknown> => {
            throw new Error('This folder no longer exists.');
        },
        pendingRotation: (): boolean => false,
        resumeRotation: async (): Promise<unknown> => null,
        rotate: async (_node: DriveNode): Promise<unknown> => null,
    },
}));
clients.family.listFolder = async () => ({ children: [{ ...stale, keyEpoch: clients.epoch }] });

vi.mock('@/lib/drive/drive', () => {
    const clientFor = (workspaceId?: string | null) =>
        workspaceId === FAMILY ? clients.family : clients.personal;
    return {
        driveClient: clients.personal,
        driveError: (error: Error) => error.message,
        driveKeys: { all: ['drive'] },
        folderQueryOptions: (folderId: string, workspaceId?: string | null) =>
            queryOptions({
                queryKey: ['drive', 'folder', folderId],
                queryFn: () => clientFor(workspaceId).listFolder(folderId),
            }),
    };
});
vi.mock('@/components/ui/toast', () => ({ toast: { add: vi.fn() } }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { getState: () => ({}) } } }));

const { currentNode, resumePendingRotation, rotateAfterRevoke } = await import('./rotation');

describe('the item as it is now', () => {
    test('is read from its own family folder’s listing, at its current key', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        expect(await currentNode(queryClient, stale)).toMatchObject({ id: 'item', keyEpoch: 7 });
    });
});

describe('a key change queued behind one resumed on opening Drive', () => {
    /*
     * The tab resumes a key change left unfinished, and a link stopped meanwhile queues its own
     * behind it. A link made once the first has ended must wait for the second: sealed under the
     * key the second replaces, the second revokes it, and the link never opens.
     */
    test('is waited for before a link is sealed, which then takes the key it set', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        let endResumed!: () => void;
        let endQueued!: () => void;
        let queuedStarted = false;
        clients.personal.pendingRotation = () => true;
        clients.personal.resumeRotation = () =>
            new Promise((resolve) => (endResumed = () => resolve(null)));
        clients.personal.rotate = async () => {
            queuedStarted = true;
            await new Promise<void>((resolve) => (endQueued = resolve));
            clients.epoch = 9;
            return { rotated: 1 };
        };
        try {
            resumePendingRotation(queryClient);
            void rotateAfterRevoke(queryClient, stale);
            endResumed();
            await vi.waitFor(() => expect(queuedStarted).toBe(true));
            let sealedUnder: DriveNode | null = null;
            const reading = currentNode(queryClient, stale).then((node) => (sealedUnder = node));
            // Time enough for a read that does not wait to land.
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(sealedUnder).toBeNull();
            endQueued();
            await reading;
            expect(sealedUnder).toMatchObject({ id: 'item', keyEpoch: 9 });
        } finally {
            clients.epoch = 7;
        }
    });
});
