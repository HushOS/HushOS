import {
    RotationOutdatedError,
    RotationRefusedError,
    RotationUnopenedError,
    type DriveNode,
} from '@hushos/drive/client';
import { QueryClient, queryOptions } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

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
        workspace: { workspaceId: 'mine' },
        catalogued: (_id: string): { name: string; openError: string | null } | null => null,
        pendingRotation: (): { nodeId: string; targetEpoch?: number } | null => null,
        resumeRotation: async (): Promise<unknown> => null,
        /* As the client's: what the server names now, or nothing when it runs no more. */
        resumeRotationOf: async (_workspaceId: string, id: string): Promise<unknown> =>
            clients.personal.pendingRotation()?.nodeId === id
                ? clients.personal.resumeRotation()
                : null,
        rotate: async (
            _node: unknown,
            _onProgress?: undefined,
            _onStarted?: () => void,
        ): Promise<unknown> => null,
        /* As the client's: whatever runs is finished first, and the stop's own is started after it. */
        rotateSince: async (node: { id: string }, stop: { started: boolean }): Promise<unknown> => {
            const running = clients.personal.pendingRotation();
            if (stop.started)
                return running?.nodeId === node.id ? clients.personal.resumeRotation() : null;
            if (running) await clients.personal.resumeRotation();
            return clients.personal.rotate(node, undefined, () => (stop.started = true));
        },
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
    changeKeysInTurn,
    CHANGED_SINCE_SHOWN,
    currentNode,
    resumePendingRotation,
    rotateAfterRevoke,
    rotationSettled,
} = await import('./rotation');
const { folderWalkLock } = await import('./folder-walk-lock');
const { sessionNow } = await import('@/lib/account/device-session');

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
        let pending: { nodeId: string } | null = { nodeId: 'another' };
        clients.personal.pendingRotation = () => pending;
        clients.personal.resumeRotation = () =>
            new Promise((resolve) => (endResumed = () => resolve((pending = null))));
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
    const stops = async () => {
        tries++;
        throw new RotationOutdatedError(stale.id, 8);
    };
    clients.personal.rotate = async (_node, _onProgress, onStarted) => {
        onStarted!();
        clients.personal.pendingRotation = () => ({ nodeId: stale.id, targetEpoch: 8 });
        return stops();
    };
    clients.personal.resumeRotation = stops;
    try {
        void rotateAfterRevoke(queryClient, stale);
        await vi.advanceTimersByTimeAsync(20 * 60_000);
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('online'));
        // Drive opens again in the same page: in this session, and after a lock and an unlock.
        for (const locked of [0, 2]) {
            account.session += locked;
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(60 * 60_000);
        }
        expect(tries).toBe(1);
        expect(described).toEqual([
            'Some keys haven’t changed yet. Reload the page to update HushOS.',
        ]);
    } finally {
        clients.personal.pendingRotation = () => null;
        vi.useRealTimers();
    }
});

/*
 * The server starts no change beside one that runs. Fails if a stop behind one that only an update
 * finishes walks that one again and again, or is forgotten though another device finishes it.
 */
test('a stop behind another item’s change that only an update can finish asks for it once, and goes once that one is over', async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tries = { ahead: 0, own: 0 };
    said.length = described.length = 0;
    clients.personal.catalogued = (id) =>
        id === stale.id ? { name: 'Money', openError: null } : null;
    clients.personal.pendingRotation = () => ({ nodeId: 'notes', targetEpoch: 8 });
    clients.personal.resumeRotation = async () => {
        tries.ahead++;
        throw new RotationOutdatedError('notes', 8);
    };
    clients.personal.rotate = async (_node, _onProgress, onStarted) => {
        onStarted!();
        tries.own++;
        return { rotated: 1 };
    };
    const opened = async () => {
        account.session += 2;
        resumePendingRotation(queryClient);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
    };
    try {
        void rotateAfterRevoke(queryClient, stale);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        await opened();
        expect(tries).toEqual({ ahead: 1, own: 0 });
        expect(said).toEqual(['Stopping access to “Money” didn’t finish']);
        expect(described).toEqual([
            'Some keys haven’t changed yet. Reload the page to update HushOS.',
        ]);
        // A newer app elsewhere finished it.
        clients.personal.pendingRotation = () => null;
        await opened();
        expect(tries).toEqual({ ahead: 1, own: 1 });
        await opened();
        expect(tries.own).toBe(1);
    } finally {
        clients.personal.catalogued = () => null;
        clients.personal.pendingRotation = () => null;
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
            throw new RotationUnopenedError(items, stale.id);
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

    /* Else somebody looks for what to delete forever in a folder where everything is fine. */
    test('stopped by items of another change, finished first, says which folder those are in', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        stopping();
        const names: Record<string, string> = { notes: 'Notes', [stale.id]: 'Money' };
        clients.personal.catalogued = (id) =>
            names[id] ? { name: names[id], openError: null } : null;
        clients.personal.pendingRotation = () => ({ nodeId: 'notes' });
        clients.personal.resumeRotation = async () => {
            const items = ['x', 'y'].map((id) => ({ id, parentId: id, what: 'key' as const }));
            throw new RotationUnopenedError(items, 'notes');
        };
        said.length = described.length = 0;
        try {
            await rotateAfterRevoke(queryClient, stale);
            expect(said).toEqual(['2 items in “Notes” don’t open']);
            expect(described).toEqual([
                'Delete them forever so HushOS can finish securing “Notes”.',
            ]);
        } finally {
            clients.personal.catalogued = () => null;
            clients.personal.pendingRotation = () => null;
            account.session += 2;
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

    test('is finished and followed by another, when the server’s answer to its start was lost', async () => {
        vi.useFakeTimers();
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const server = stopping();
        server.loseAnswer = true;
        try {
            void rotateAfterRevoke(queryClient, stale);
            await vi.advanceTimersByTimeAsync(1_000);
            server.loseAnswer = false;
            account.session += 2;
            // The drive opened names it as running, and nothing here says it began after the stop.
            resumePendingRotation(queryClient);
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(server.rekeyed).toBe(2);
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

/*
 * Someone was stopped, and holds the old keys until everything beneath has new ones. A drive refused
 * for an hour, say, outlasts every pause: a page left open must still finish it, without being reopened.
 */
describe('a key change that goes on failing on a page left open', () => {
    const MINUTE = 60_000;
    const page = { shown: true, online: true };
    beforeEach(() => {
        vi.useFakeTimers();
        account.session += 2;
        page.shown = page.online = true;
        vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
            page.shown ? 'visible' : 'hidden',
        );
        vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => page.online);
        said.length = described.length = 0;
    });
    afterEach(async () => {
        // Whatever still waits belongs to a session that is over.
        account.session += 2;
        account.unlocked = 'me';
        page.shown = page.online = true;
        await vi.advanceTimersByTimeAsync(20 * MINUTE);
        clients.personal.pendingRotation = () => null;
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });
    function lock() {
        account.session++;
        account.unlocked = null;
    }
    /* A server that holds the change once it was started, and refuses the drive until it is `served`. */
    function refusing() {
        const server = { served: false, started: 0, asked: 0, running: false, rekeyed: 0 };
        const answer = async () => {
            server.asked++;
            if (!server.served) throw new Error('Not found.');
            server.running = false;
            server.rekeyed++;
            return { rotated: 1 };
        };
        clients.personal.rotate = async (_node, _onProgress, onStarted) => {
            server.started++;
            server.running = true;
            onStarted!();
            return answer();
        };
        clients.personal.pendingRotation = () => (server.running ? { nodeId: stale.id } : null);
        clients.personal.resumeRotation = answer;
        return server;
    }
    const queryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
    /* The first try and the three pauses, all refused. */
    async function pausesUsedUp(client: QueryClient) {
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(13 * MINUTE);
    }

    test('is finished once the server takes it again, and said twice at most', async () => {
        const server = refusing();
        await pausesUsedUp(queryClient());
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(said).toHaveLength(2);
        expect(described.every((words) => words.endsWith('HushOS tries again shortly.'))).toBe(
            true,
        );
        server.served = true;
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
        expect(server).toMatchObject({ rekeyed: 1, started: 1 });
        // Through: nothing is asked any more.
        const asked = server.asked;
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(server.asked).toBe(asked);
    });

    test.each([
        ['hidden', 'shown', () => document.dispatchEvent(new Event('visibilitychange'))],
        ['offline', 'online', () => window.dispatchEvent(new Event('online'))],
    ] as const)(
        'asks nothing while the page is %s, and goes on as it isn’t',
        async (_is, on, tell) => {
            const server = refusing();
            await pausesUsedUp(queryClient());
            const asked = server.asked;
            page[on] = false;
            server.served = true;
            await vi.advanceTimersByTimeAsync(60 * MINUTE);
            expect(server.asked).toBe(asked);
            page[on] = true;
            tell();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(server.rekeyed).toBe(1);
        },
    );

    test('asks nothing once the account is locked', async () => {
        const server = refusing();
        await pausesUsedUp(queryClient());
        const asked = server.asked;
        server.served = true;
        lock();
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(server.asked).toBe(asked);
    });

    test('is tried by one wait alone, however often Drive is opened meanwhile', async () => {
        const server = refusing();
        const client = queryClient();
        await pausesUsedUp(client);
        for (let opened = 0; opened < 5; opened++) {
            resumePendingRotation(client);
            await vi.advanceTimersByTimeAsync(13 * MINUTE);
        }
        const asked = server.asked;
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(server.asked - asked).toBeLessThanOrEqual(6);
    });

    /* The browser's locks, one of them held by another tab until `free`: whoever asks waits for it. */
    function otherTab() {
        let free!: () => void;
        const over = new Promise<void>((resolve) => (free = resolve));
        const held = { asked: 0, free };
        vi.stubGlobal('navigator', {
            get onLine() {
                return page.online;
            },
            locks: {
                request: async (name: string, work: (lock: object) => Promise<unknown>) => {
                    held.asked++;
                    if (name.endsWith(FAMILY) || name.endsWith('mine')) await over;
                    return work({});
                },
            },
        });
        return held;
    }
    const counted = () => Number(document.documentElement.dataset.keyRotations ?? 0);

    /* Two walks at once each stop at what the other has begun. And e2e waits on what was counted. */
    test.each([
        ['a page left open', false],
        ['a page opened meanwhile', true],
    ])(
        '%s leaves the keys to the tab walking them, and is over once that one is through',
        async (_what, opened) => {
            const server = refusing();
            if (opened) server.running = true;
            else await pausesUsedUp(queryClient());
            const tab = otherTab();
            const [asked, started, before] = [server.asked, server.started, counted()];
            said.length = 0;
            server.served = true;
            if (opened) resumePendingRotation(queryClient());
            await vi.advanceTimersByTimeAsync(30 * MINUTE);
            expect(tab.asked).toBeGreaterThan(0);
            expect(server.asked).toBe(asked);
            server.running = false;
            tab.free();
            await vi.advanceTimersByTimeAsync(60 * MINUTE);
            expect(server).toMatchObject({ asked, started });
            expect(said).toEqual([]);
            expect(counted()).toBe(before);
        },
    );

    test.each([
        ['a page left open', false],
        ['a page opened meanwhile', true],
    ])('%s soon finishes what the tab walking it left behind', async (_what, opened) => {
        const server = refusing();
        if (opened) server.running = true;
        else void rotateAfterRevoke(queryClient(), stale);
        await vi.advanceTimersByTimeAsync(1_000);
        server.served = true;
        const tab = otherTab();
        if (opened) resumePendingRotation(queryClient());
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(server.rekeyed).toBe(0);
        // Closed half way.
        tab.free();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(server.rekeyed).toBe(1);
    });

    /*
     * An item put right in the session before still waits for the other tab as Drive opens again, and
     * comes to nothing. Fails if the change that tab leaves half way then waits for the next opening.
     */
    test.each([
        ['is finished in the session it was found in', false],
        ['is left alone once that session is over too', true],
    ])('what another tab left behind while this one waited %s', async (_what, lockedAgain) => {
        const server = refusing();
        server.running = server.served = true;
        const client = queryClient();
        const tab = otherTab();
        const stands = sessionNow();
        const ahead = changeKeysInTurn(() =>
            folderWalkLock('mine', async () => {
                if (!stands()) throw new Error('Unlock your account first.');
            }),
        );
        const refused = expect(ahead).rejects.toThrow('Unlock your account first.');
        await vi.advanceTimersByTimeAsync(MINUTE);
        lock();
        account.session++;
        account.unlocked = 'me';
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server.asked).toBe(0);
        if (lockedAgain) lock();
        tab.free();
        await refused;
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server).toMatchObject({ asked: lockedAgain ? 0 : 1, rekeyed: lockedAgain ? 0 : 1 });
    });

    /* Else a share made meanwhile is sealed under a key that is about to go, and ends with it. */
    test('found as Drive opens behind something else, it is through before a share made meanwhile goes', async () => {
        const server = refusing();
        server.running = server.served = true;
        const client = queryClient();
        let through!: () => void;
        void changeKeysInTurn(() => new Promise<void>((done) => (through = done)));
        resumePendingRotation(client);
        let shared = -1;
        void currentNode(client, stale).then(() => (shared = server.rekeyed));
        await vi.advanceTimersByTimeAsync(1_000);
        expect([shared, server.asked]).toEqual([-1, 0]);
        through();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(shared).toBe(1);
    });

    /* Else every opening of Drive asks once more, and says once more what was said already. */
    test('is left to the try that waits for it, when Drive opens again in the same session', async () => {
        const server = refusing();
        const client = queryClient();
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(1_000);
        for (let opened = 0; opened < 5; opened++) {
            resumePendingRotation(client);
            await vi.advanceTimersByTimeAsync(5_000);
        }
        expect(server.asked).toBe(1);
        // While something else is under way too.
        void changeKeysInTurn(() => new Promise<void>((done) => setTimeout(done, 1_000)));
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(server.asked).toBe(1);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(server.asked).toBe(2);
        expect(said).toHaveLength(1);
    });

    test('of another item, it is left to the stop that waits here, which finishes it first', async () => {
        const server = refusing();
        const client = queryClient();
        const ahead = { nodeId: 'another', asked: 0, over: false };
        clients.personal.pendingRotation = () => (ahead.over ? null : ahead);
        clients.personal.resumeRotation = async () => {
            if (++ahead.asked < 2) throw new Error('Failed to fetch');
            ahead.over = true;
            return { rotated: 1 };
        };
        server.served = true;
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(1_000);
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(ahead.asked).toBe(1);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect([ahead.asked, server.started]).toEqual([2, 1]);
        expect(said).toHaveLength(1);
    });

    test('one that never reached the server outlives a lock that came while the page was hidden', async () => {
        const server = refusing();
        const { rotate } = clients.personal;
        const client = queryClient();
        clients.personal.rotate = async () => Promise.reject(new Error('Failed to fetch'));
        await pausesUsedUp(client);
        const tab = otherTab();
        await vi.advanceTimersByTimeAsync(11 * MINUTE);
        page.shown = false;
        tab.free();
        await vi.advanceTimersByTimeAsync(MINUTE);
        lock();
        clients.personal.rotate = rotate;
        server.served = page.shown = true;
        account.session++;
        account.unlocked = 'me';
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server).toMatchObject({ started: 1, rekeyed: 1 });
    });

    test.each([
        ['hidden', 'shown', () => document.dispatchEvent(new Event('visibilitychange'))],
        ['offline', 'online', () => window.dispatchEvent(new Event('online'))],
    ] as const)(
        'asks nothing if the page is %s when another tab lets it go, and goes on as it isn’t',
        async (_is, on, tell) => {
            const server = refusing();
            const client = queryClient();
            await pausesUsedUp(client);
            const tab = otherTab();
            await vi.advanceTimersByTimeAsync(11 * MINUTE);
            expect(tab.asked).toBe(1);
            // Nothing is stale yet: a refetch would ask for every folder shown.
            const refetched = vi.spyOn(client, 'invalidateQueries');
            const asked = server.asked;
            said.length = 0;
            server.served = true;
            page[on] = false;
            tab.free();
            await vi.advanceTimersByTimeAsync(60 * MINUTE);
            expect(server.asked).toBe(asked);
            expect(refetched).not.toHaveBeenCalled();
            page[on] = true;
            tell();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(server.rekeyed).toBe(1);
            expect(said).toEqual([]);
        },
    );

    /* A share made here meanwhile would be sealed under the key that goes, and end with it. */
    test('a stop made while another tab is walking waits for it, starts its own at once then, and a share after that', async () => {
        const server = refusing();
        server.served = true;
        const tab = otherTab();
        void rotateAfterRevoke(queryClient(), stale);
        let shared = 0;
        void currentNode(queryClient(), stale).then(() => (shared = server.rekeyed));
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(server.started).toBe(0);
        expect(said).toEqual([]);
        tab.free();
        await vi.advanceTimersByTimeAsync(1);
        expect(server).toMatchObject({ started: 1, rekeyed: 1 });
        expect(shared).toBe(1);
    });

    test('is tried again though another change of this tab, ahead of it, came to nothing', async () => {
        const server = refusing();
        void rotateAfterRevoke(queryClient(), stale);
        await vi.advanceTimersByTimeAsync(1_000);
        server.served = true;
        let fails!: () => void;
        const ahead = changeKeysInTurn(
            () => new Promise((_, reject) => (fails = () => reject(new Error('Failed to fetch')))),
        );
        const refused = expect(ahead).rejects.toThrow('Failed to fetch');
        // Nor is a share that waits for it refused with its words.
        const shared = currentNode(queryClient(), stale);
        shared.catch(() => {});
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server.rekeyed).toBe(0);
        fails();
        await refused;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(server.rekeyed).toBe(1);
        expect((await shared).keyEpoch).toBe(clients.epoch);
    });

    /* The browser answers a moment after it was asked, and the account may be locked by then. */
    test('sends nothing if the account was locked before the browser gave its turn, and goes after the unlock', async () => {
        const server = refusing();
        server.served = true;
        const client = queryClient();
        otherTab().free();
        const { request } = navigator.locks as unknown as {
            request: typeof navigator.locks.request;
        };
        vi.stubGlobal('navigator', {
            onLine: true,
            locks: {
                request: async (name: string, work: () => Promise<unknown>) => {
                    if (account.unlocked) lock();
                    return request(name, work);
                },
            },
        });
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server).toMatchObject({ started: 0, asked: 0 });
        otherTab().free();
        account.session++;
        account.unlocked = 'me';
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server).toMatchObject({ started: 1, rekeyed: 1 });
    });

    /*
     * What runs may have given the item's new key to whoever is stopped next, before they were. So each
     * stop has a change started after it, whatever became of the one running then.
     */
    describe('a change begun before a stop doesn’t answer for it', () => {
        async function stoppedTwice() {
            const server = refusing();
            const client = queryClient();
            void rotateAfterRevoke(client, stale);
            await vi.advanceTimersByTimeAsync(1_000);
            void rotateAfterRevoke(client, stale);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(server.started).toBe(1);
            return { server, client };
        }

        test('which is finished first, once the server takes it', async () => {
            const { server } = await stoppedTwice();
            await vi.advanceTimersByTimeAsync(60 * MINUTE);
            server.served = true;
            await vi.advanceTimersByTimeAsync(10 * MINUTE);
            expect(server).toMatchObject({ started: 2, rekeyed: 2 });
            await vi.advanceTimersByTimeAsync(60 * MINUTE);
            expect(server.started).toBe(2);
        });

        test('though another tab finishes it', async () => {
            const { server } = await stoppedTwice();
            server.running = false;
            server.served = true;
            await vi.advanceTimersByTimeAsync(MINUTE);
            expect(server).toMatchObject({ started: 2, rekeyed: 1 });
        });

        test('nor after a lock and an unlock, when the drive opens with it running', async () => {
            const { server, client } = await stoppedTwice();
            lock();
            await vi.advanceTimersByTimeAsync(20 * MINUTE);
            account.session++;
            account.unlocked = 'me';
            server.served = true;
            resumePendingRotation(client);
            await vi.advanceTimersByTimeAsync(MINUTE);
            expect(server).toMatchObject({ started: 2, rekeyed: 2 });
        });

        test('nor when an item in it doesn’t open, which is seen to before the drive opens again', async () => {
            const { server, client } = await stoppedTwice();
            const resume = clients.personal.resumeRotation;
            clients.personal.resumeRotation = async () => {
                throw new RotationUnopenedError(
                    [{ id: 'a', parentId: 'a', what: 'key' }],
                    stale.id,
                );
            };
            await vi.advanceTimersByTimeAsync(MINUTE);
            // What it says is worked out in real time, whatever the clock here shows.
            await rotationSettled();
            clients.personal.resumeRotation = resume;
            server.served = true;
            resumePendingRotation(client);
            await rotationSettled();
            expect(server).toMatchObject({ started: 2, rekeyed: 2 });
        });
    });

    test('one that never reached the server outlives a lock that came while another tab was walking', async () => {
        const server = refusing();
        const { rotate } = clients.personal;
        clients.personal.rotate = async () => Promise.reject(new Error('Failed to fetch'));
        const client = queryClient();
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(1_000);
        const tab = otherTab();
        await vi.advanceTimersByTimeAsync(MINUTE);
        lock();
        clients.personal.rotate = rotate;
        server.served = true;
        tab.free();
        account.session++;
        account.unlocked = 'me';
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server.rekeyed).toBe(1);
    });

    describe('while another walk of this tab is ahead of it', () => {
        /* That walk, until `through`. */
        function ahead() {
            let through!: () => void;
            void changeKeysInTurn(() => new Promise<void>((resolve) => (through = resolve)));
            return { through: () => through() };
        }

        /*
         * Someone is stopped, then someone else, of the same item. The second stop never reached the
         * server, and the first is finished by another tab: the second must still be made.
         */
        test('gives way to a newer stop of the item, whose own next try goes through', async () => {
            const server = refusing();
            const client = queryClient();
            await pausesUsedUp(client);
            const walk = ahead();
            await vi.advanceTimersByTimeAsync(1_000);
            const { rotate } = clients.personal;
            clients.personal.rotate = async () => Promise.reject(new Error('Failed to fetch'));
            void rotateAfterRevoke(client, stale);
            // The first one's pause ends, behind the second.
            await vi.advanceTimersByTimeAsync(11 * MINUTE);
            server.running = false;
            server.served = true;
            walk.through();
            await vi.advanceTimersByTimeAsync(1_000);
            clients.personal.rotate = rotate;
            await vi.advanceTimersByTimeAsync(MINUTE);
            expect(server).toMatchObject({ started: 2, rekeyed: 1 });
        });

        test('asks nothing if the page is hidden as its turn comes, and goes on as it is shown', async () => {
            const server = refusing();
            await pausesUsedUp(queryClient());
            const walk = ahead();
            await vi.advanceTimersByTimeAsync(11 * MINUTE);
            const asked = server.asked;
            server.served = true;
            page.shown = false;
            walk.through();
            await vi.advanceTimersByTimeAsync(60 * MINUTE);
            expect(server.asked).toBe(asked);
            page.shown = true;
            document.dispatchEvent(new Event('visibilitychange'));
            await vi.advanceTimersByTimeAsync(1_000);
            expect(server.rekeyed).toBe(1);
        });
    });

    /* Else everything is re-keyed once more at the next unlock. */
    test('one that never reached the server is done with once a newer stop of the item is through', async () => {
        const server = refusing();
        const { rotate } = clients.personal;
        const client = queryClient();
        clients.personal.rotate = async () => Promise.reject(new Error('Failed to fetch'));
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(1_000);
        clients.personal.rotate = rotate;
        server.served = true;
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(server.rekeyed).toBe(1);
        account.session += 2;
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(server).toMatchObject({ started: 1, rekeyed: 1 });
    });

    /* The one taken up may have gone past what was shared before the stop: the stop needs its own. */
    test('one that never reached the server isn’t done with by an earlier one taken up', async () => {
        const server = refusing();
        const { rotate } = clients.personal;
        const client = queryClient();
        clients.personal.rotate = async () => Promise.reject(new Error('Failed to fetch'));
        void rotateAfterRevoke(client, stale);
        await vi.advanceTimersByTimeAsync(1_000);
        clients.personal.rotate = rotate;
        server.served = server.running = true;
        resumePendingRotation(client);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(server).toMatchObject({ started: 1, rekeyed: 2 });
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
