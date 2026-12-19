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
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: 'me' }) } },
}));

const {
    CHANGED_SINCE_SHOWN,
    currentNode,
    resumePendingRotation,
    rotateAfterRevoke,
    rotationSettled,
} = await import('./rotation');

describe('the item as it is now', () => {
    test('is read from its own family folder’s listing, at its current key', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        expect(await currentNode(queryClient, stale)).toMatchObject({ id: 'item', keyEpoch: 7 });
    });

    /*
     * The sheet still shows the old name, or stands over the old contents. Fails if the share or link
     * it makes quietly goes to what someone put there since.
     */
    test.each([
        ['a new name', { name: 'Everything.zip' }],
        ['new contents', { currentVersion: { id: 'v-2' } }],
    ])('is refused when it has %s since the sheet showed it', async (_what, changed) => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const listed = vi
            .spyOn(clients.family, 'listFolder')
            .mockResolvedValue({ children: [{ ...stale, keyEpoch: 7, ...changed }] });
        await expect(currentNode(queryClient, stale)).rejects.toThrow(CHANGED_SINCE_SHOWN);
        listed.mockRestore();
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
            await vi.waitFor(() => expect(endResumed).toBeTypeOf('function'));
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
            // Drive opened again later (a lock, then an unlock), with another change pending:
            // the queue emptied when the last one ended, so this one is taken up.
            await opensAgain(queryClient);
        } finally {
            clients.epoch = 7;
        }
    });

    test('a change tried again after it stopped empties the queue too, for the next opening', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        let tries = 0;
        clients.personal.pendingRotation = () => false;
        clients.personal.rotate = async () => {
            if (++tries === 1) throw new Error('The people you trust could not be loaded.');
            return { rotated: 1 };
        };
        try {
            void rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(tries).toBe(1);
            // Tried again after its first pause, from the queue.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(tries).toBe(2);
        } finally {
            vi.useRealTimers();
        }
        await opensAgain(queryClient);
    });
});

/* Drive opens again with a key change pending: it is taken up once nothing else is walking. */
async function opensAgain(queryClient: QueryClient) {
    let resumed = 0;
    clients.personal.pendingRotation = () => true;
    clients.personal.resumeRotation = async () => {
        resumed++;
        return null;
    };
    await vi.waitFor(async () => {
        await rotationSettled();
        resumePendingRotation(queryClient);
        expect(resumed).toBe(1);
    });
    await rotationSettled();
    clients.personal.pendingRotation = () => false;
}
