import {
    RotationOutdatedError,
    RotationRefusedError,
    RotationUnopenedError,
    type DriveNode,
} from '@hushos/drive/client';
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
        workspace: {},
        catalogued: (_id: string): { name: string; openError: string | null } | null => null,
        pendingRotation: (): { nodeId: string } | null => null,
        resumeRotation: async (): Promise<unknown> => null,
        rotate: async (
            _node: unknown,
            _onProgress?: undefined,
            _onStarted?: () => void,
        ): Promise<unknown> => null,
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
const said = vi.hoisted(() => [] as string[]);
const described = vi.hoisted(() => [] as string[]);
vi.mock('@/components/ui/toast', () => ({
    toast: {
        add: ({ title, description }: { title: string; description: string }) => {
            said.push(title);
            described.push(description);
        },
    },
}));
// Moved on by every lock and unlock (lib/account/device-session.ts).
const account = vi.hoisted(() => ({
    session: 1,
    unlocked: 'me' as string | null,
    generation: 0,
    signOuts: [] as (() => void)[],
}));
function signOut() {
    account.session++;
    account.generation++;
    account.unlocked = null;
    for (const told of account.signOuts) told();
}
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: {
        generation: () => account.generation,
        onSignedOut: (told: () => void) => void account.signOuts.push(told),
    },
    sessionNow: () => {
        const held = account.session;
        return () => account.session === held;
    },
}));

vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: account.unlocked }) } },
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
        clients.personal.pendingRotation = () => ({ nodeId: 'another' });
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
        clients.personal.pendingRotation = () => null;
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

/*
 * What is left takes a newer version of the page: an old tab said so once, and doesn't walk the whole
 * change again and again meanwhile, nor promise that it will.
 */
test('a key change only an update can finish is said once, and not tried again from this page', async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let tries = 0;
    described.length = 0;
    clients.personal.rotate = async (_node, _onProgress, onStarted) => {
        onStarted!();
        tries++;
        throw new RotationOutdatedError();
    };
    try {
        void rotateAfterRevoke(queryClient, stale);
        await vi.advanceTimersByTimeAsync(20 * 60_000);
        expect(tries).toBe(1);
        expect(described).toEqual([
            'Some keys haven’t changed yet. Reload the page to update HushOS.',
        ]);
    } finally {
        vi.useRealTimers();
    }
});

describe('a key change that stopped, with a lock and an unlock before it is tried again', () => {
    /* The server's side: what it still holds of the change, and how often everything was re-keyed. */
    function stopping() {
        const server = { pending: false, rekeyed: 0, unreachable: false, loseAnswer: false };
        let tries = 0;
        clients.personal.rotate = async (_node, _onProgress, onStarted) => {
            if (server.unreachable) throw new Error('Failed to fetch');
            server.pending = true;
            if (server.loseAnswer) throw new Error('Failed to fetch');
            onStarted!();
            if (++tries === 1) throw new Error('The people you trust could not be loaded.');
            server.pending = false;
            server.rekeyed++;
            return { rotated: 1 };
        };
        clients.personal.pendingRotation = () => (server.pending ? { nodeId: stale.id } : null);
        clients.personal.resumeRotation = async () => {
            server.pending = false;
            server.rekeyed++;
            return { rotated: 1 };
        };
        return server;
    }

    test('is finished once, by the opening that resumes it', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const server = stopping();
        try {
            void rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(1_000);
            // Locked, and unlocked by the same person: Drive opens, and resumes it.
            account.session += 2;
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(server.rekeyed).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('waits for this account’s next opening when it never reached the server, however long it is locked', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const server = stopping();
        server.unreachable = true;
        try {
            void rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(1_000);
            server.unreachable = false;
            // Locked as every pause ends.
            account.session++;
            account.unlocked = null;
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            // Someone else's drive opens here: it is none of theirs.
            account.session++;
            account.unlocked = 'someone-else';
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(server.rekeyed).toBe(0);
            account.session += 2;
            account.unlocked = 'me';
            resumePendingRotation(queryClient);
            // Stopping the share is only half done until everything beneath it has new keys.
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(server.rekeyed).toBe(1);
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(server.rekeyed).toBe(1);
        } finally {
            account.unlocked = 'me';
            vi.useRealTimers();
        }
    });

    test('is forgotten by a sign-out, under way or waiting, though the same person signs in again', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        try {
            for (const underWay of [false, true]) {
                const server = stopping();
                let fail!: () => void;
                const given: unknown[] = [];
                clients.personal.rotate = async (node) => {
                    given.push(node);
                    if (underWay) await new Promise<void>((resolve) => (fail = resolve));
                    throw new Error('Failed to fetch');
                };
                void rotateAfterRevoke(queryClient, stale);
                await vi.advanceTimersByTimeAsync(1_000);
                signOut();
                if (underWay) fail();
                await vi.advanceTimersByTimeAsync(1_000);
                account.session++;
                account.unlocked = 'me';
                resumePendingRotation(queryClient);
                await vi.advanceTimersByTimeAsync(20 * 60_000);
                // Asked once, by what finds it, its name never among that.
                expect(given).toEqual([
                    { id: stale.id, workspaceId: FAMILY, kind: undefined, parentId: parent },
                ]);
                expect(server.rekeyed).toBe(0);
            }
        } finally {
            account.unlocked = 'me';
            vi.useRealTimers();
        }
    });

    test('is dropped once the server refuses it for good, with nothing said of it, then or at a later opening', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        let asked = 0;
        stopping();
        clients.personal.rotate = async () => {
            asked++;
            throw new RotationRefusedError(new Error('This item no longer exists.'));
        };
        said.length = 0;
        try {
            void rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            account.session += 2;
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(asked).toBe(1);
            expect(said).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    test('stopped by items that don’t open is said once, resumed or not, with the way out, and never tried again from here', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const server = stopping();
        const stored = new Map<string, string>();
        vi.stubGlobal('localStorage', {
            getItem: (key: string) => stored.get(key) ?? null,
            setItem: (key: string, value: string) => void stored.set(key, value),
        });
        clients.personal.catalogued = (id) =>
            id === stale.id ? { name: 'Project', openError: null } : null;
        let tries = 0;
        let items = ['a', 'b'].map((id) => ({ id, parentId: id, what: 'key' as const }));
        const stops = async () => {
            tries++;
            throw new RotationUnopenedError(items);
        };
        clients.personal.rotate = async (_node, _onProgress, onStarted) => {
            server.pending = true;
            onStarted!();
            return stops();
        };
        clients.personal.resumeRotation = stops;
        said.length = described.length = 0;
        const opened = async () => {
            account.session += 2;
            resumePendingRotation(queryClient);
            await rotationSettled();
            await vi.advanceTimersByTimeAsync(20 * 60_000);
        };
        try {
            await rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(tries).toBe(1);
            expect(said).toEqual(['2 items in “Project” don’t open']);
            expect(described).toEqual([
                'Delete them forever so HushOS can finish securing “Project”.',
            ]);
            await opened();
            expect([tries, said.length]).toEqual([2, 1]);
            // One of them gone and another come: news, placed by the item the server names.
            items = ['b', 'c'].map((id) => ({ id, parentId: id, what: 'key' as const }));
            await opened();
            expect(said.slice(1)).toEqual(['2 items in “Project” don’t open']);
            expect(tries).toBe(3);
        } finally {
            clients.personal.catalogued = () => null;
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    });

    test('names the item as the catalogue has it now', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        stopping();
        clients.personal.catalogued = (id) =>
            id === stale.id ? { name: 'Renamed.pdf', openError: null } : null;
        said.length = 0;
        try {
            void rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(said).toEqual(['Stopping access to “Renamed.pdf” didn’t finish']);

            // Found running at the next opening, it may be of an item put right after someone's move,
            // with nobody stopped: it isn't said that anyone was.
            account.session += 2;
            said.length = 0;
            clients.personal.pendingRotation = () => ({ nodeId: stale.id });
            clients.personal.resumeRotation = () => Promise.reject(new Error('Failed to fetch'));
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(said).toEqual(['Securing “Renamed.pdf” didn’t finish']);
            account.session += 2;
            await vi.advanceTimersByTimeAsync(20 * 60_000);
        } finally {
            clients.personal.catalogued = () => null;
            vi.useRealTimers();
        }
    });

    test('is resumed, not started over, when only the server’s answer to its start was lost', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const server = stopping();
        server.loseAnswer = true;
        try {
            void rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(1_000);
            server.loseAnswer = false;
            account.session += 2;
            // The drive opened names it as running.
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(server.rekeyed).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('is resumed though Drive opened again before the try the lock broke off had ended', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const server = stopping();
        let breakOff!: () => void;
        clients.personal.rotate = async (_node, _onProgress, onStarted) => {
            server.pending = true;
            onStarted!();
            await new Promise<void>((resolve) => (breakOff = resolve));
            throw new Error('Your account was locked. Please try again.');
        };
        const tried = rotateAfterRevoke(queryClient, stale);
        await vi.waitFor(() => expect(breakOff).toBeTypeOf('function'));
        account.session += 2;
        // Drive opens: one is still walking, as far as this tab knows.
        resumePendingRotation(queryClient);
        expect(server.rekeyed).toBe(0);
        breakOff();
        await tried;
        await vi.waitFor(() => expect(server.rekeyed).toBe(1));
        await rotationSettled();
        expect(server.pending).toBe(false);
    });
});

/* Drive opens again with a key change pending: it is taken up once nothing else is walking. */
async function opensAgain(queryClient: QueryClient) {
    let resumed = 0;
    clients.personal.pendingRotation = () => ({ nodeId: 'another' });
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
    clients.personal.pendingRotation = () => null;
}
