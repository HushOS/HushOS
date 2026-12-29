import type { DriveNode } from '@hushos/drive/client';
import type { EnqueueInput } from '@hushos/drive/transfers';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { putListed } from '@/lib/drive/listing-cache';
import { sharedRoles, type Grant } from '@/lib/drive/shared-folder';

/*
 * Where a drop goes in a folder Maya shares with this person, "A", as her drive has it now, which
 * may be other than the rows on screen. The drop's own logic and the role rule are the app's; the
 * server, the queue and the dialog are stood in for.
 */
const MAYAS = 'mayas';
type Asked = { fileName: string; replaceable: boolean; remaining: number };
type Answer = { action: 'replace' | 'keep' | 'skip'; all: boolean; name?: string };
const world = vi.hoisted(() => ({
    /* Every folder's children, as the server lists them. */
    now: {} as Record<string, unknown[]>,
    grants: [] as unknown[],
    queued: [] as unknown[],
    made: [] as string[],
    /* Settles once the place takes writes (DriveClient.admitQueued). */
    admitted: Promise.resolve() as Promise<void>,
    asked: [] as unknown[],
    answers: [] as unknown[],
    /* What the family's check answers now; null while its folder isn't open here. */
    check: null as unknown,
    checks: 0,
    /* Whether the drive that lists the folder is open yet, and whether it is somebody else's. */
    drive: true,
    shared: true,
    /* Told of a sign-out in another tab, which locks nothing here by itself. */
    elsewhere: () => {},
    /* What happens while a shared folder's listing is on its way. */
    meanwhile: async () => {},
    account: new Set<(now: object, before: object) => void>(),
}));
const folderNode = (id: string, name = id, parentId = 'A') =>
    ({ id, name, parentId, workspaceId: MAYAS, kind: 'folder', keyEpoch: 1 }) as DriveNode;
const fileNode = (name: string, parentId = 'A') =>
    ({ ...folderNode(`file-${name}`, name, parentId), kind: 'file' }) as DriveNode;

vi.mock('@/lib/drive/drive', () => ({
    inShare: () => world.shared,
    refuseWrite: () => null,
    refusedNow: async () => {
        world.checks++;
        return world.check;
    },
    listFolderNow: async (id: string) => ({
        folder: folderNode(id),
        ancestors: [],
        children: world.now[id],
    }),
    spaceEntries: () => [],
    waitsForKeyChange: () => false,
    invalidateFolders: async () => {},
    nextName: (name: string, taken: Set<string>) => {
        for (let n = 2, next = name; ; n++) {
            if (!taken.has(next.toLowerCase())) return next;
            next = name.replace('.', ` (${n}).`);
        }
    },
    folderQueryOptions: (id: string) => ({
        queryKey: ['drive', 'folder', id],
        queryFn: async () => ({ folder: folderNode(id), ancestors: [], children: world.now[id] }),
        // As the app's: a listing this recent is otherwise taken as it is.
        staleTime: 15_000,
    }),
    clientFor: () => ({
        drawnWorkspace: world.drive ? {} : undefined,
        createFolderPath: async (parent: DriveNode, [name]: string[]) => {
            world.made.push(`${parent.id}/${name}`);
            return [folderNode(`made-${name}`, name!, parent.id)];
        },
    }),
}));
vi.mock('@/lib/drive/queued-writes', () => ({ placeTakesWrites: () => world.admitted }));
vi.mock('@/lib/account/device-data', () => ({
    onSignedOutElsewhere: (listener: () => void) => void (world.elsewhere = listener),
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        store: {
            subscribe: (listener: (now: object, before: object) => void) => {
                world.account.add(listener);
                return () => void world.account.delete(listener);
            },
            getState: () => ({ unlockedUserId: 'ada' }),
        },
    },
}));
vi.mock('@/lib/drive/transfers/collisions', () => ({
    askCollision: async (prompt: Asked) => {
        world.asked.push(prompt);
        return world.answers.shift();
    },
}));
vi.mock('@/lib/drive/transfers/transfers', () => ({
    transfers: {
        enqueue: (inputs: EnqueueInput[]) => {
            world.queued.push(...inputs);
            return inputs.map(() => 'id');
        },
    },
    sharedFolderNow: async ({ folderId }: { folderId: string }) => {
        const children = world.now[folderId];
        await world.meanwhile();
        return {
            parent: folderNode(folderId),
            listing: { folder: folderNode(folderId), ancestors: [], children },
            roles: sharedRoles(world.grants as Grant[], [{ id: folderId, workspaceId: MAYAS }]),
        };
    },
}));

const { enqueueDropped, enqueueOnceReady } = await import('./uploads');
const grant = (id: string, role: 'viewer' | 'editor'): Grant => ({
    workspaceId: MAYAS,
    node: { id },
    role,
});
const dropped = (...paths: string[]) => ({
    files: paths.map((path) => {
        const parts = path.split('/');
        return { file: new File(['x'], parts.pop()!), path: parts };
    }),
    folders: [],
});
const went = () =>
    (world.queued as EnqueueInput[]).map(
        ({ parent, name, file, replaces }) =>
            `${parent.id}/${name ?? file.name}${replaces ? ' over ' + replaces.id : ''}`,
    );

beforeEach(() => {
    Object.assign(world, {
        now: { A: [] },
        grants: [grant('A', 'editor')],
        queued: [],
        made: [],
        asked: [],
        answers: [],
        admitted: Promise.resolve(),
        check: { refused: null },
        checks: 0,
        drive: true,
        shared: true,
        meanwhile: async () => {},
    });
    // Signed in, whatever the last test left.
    for (const listener of world.account)
        listener({ unlockedUserId: 'ada' }, { unlockedUserId: null });
});

describe('a folder dropped into someone else’s', () => {
    test('makes its folders once the place takes writes, rather than fail on news or a key change that moment', async () => {
        let admit!: () => void;
        world.admitted = new Promise<void>((resolve) => (admit = resolve));
        const dropping = enqueueDropped(
            new QueryClient(),
            folderNode('A'),
            dropped('Trip/report.pdf'),
            [],
        );
        await new Promise((resolve) => setTimeout(resolve));
        expect(world.made).toEqual([]);
        admit();
        await dropping;
        expect(world.made).toEqual(['A/Trip']);
        expect(went()).toEqual(['made-Trip/report.pdf']);
    });

    test('never follows a folder of its name that moved to another audience since it was drawn', async () => {
        const receipts = folderNode('receipts', 'Receipts');
        const queryClient = new QueryClient();
        // The page's listing, moments old and still fresh to the cache: Maya has moved Receipts to B.
        queryClient.setQueryData(['drive', 'folder', 'A'], {
            folder: folderNode('A'),
            ancestors: [],
            children: [receipts],
        });
        await enqueueDropped(queryClient, folderNode('A'), dropped('Receipts/report.pdf'), [
            receipts,
        ]);
        expect(went()).toEqual(['made-Receipts/report.pdf']);
        expect(world.made).toEqual(['A/Receipts']);
    });

    test('merges into one that is there now, and not into one listed there whose folder is another', async () => {
        world.now = {
            A: [folderNode('receipts', 'Receipts'), folderNode('stray', 'Photos', 'B')],
            receipts: [],
        };
        await enqueueDropped(
            new QueryClient(),
            folderNode('A'),
            dropped('Receipts/report.pdf', 'Photos/one.jpg'),
            [],
        );
        expect(went()).toEqual(['receipts/report.pdf', 'made-Photos/one.jpg']);
    });
});

describe('files given to a folder still being checked', () => {
    const place = { folderId: 'A', family: true, workspaceId: MAYAS };
    const give = (queryClient = new QueryClient(), ...paths: string[]) =>
        enqueueOnceReady(
            queryClient,
            place,
            Promise.resolve(dropped(...(paths.length ? paths : ['report.pdf']))),
        );
    afterEach(() => void vi.useRealTimers());
    const turns = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
    /* Whether the browser asks before the page is left. */
    const asksToLeave = () => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
    };

    test('go into it by its names as they are then', async () => {
        // Added by someone since this device drew the folder: asked about, not doubled.
        world.now.A = [fileNode('report.pdf')];
        world.answers = [{ action: 'replace', all: false }];
        await give();
        expect(went()).toEqual(['A/report.pdf over file-report.pdf']);
    });

    test('never by a listing the page asked for before they were, whose answer comes after', async () => {
        world.shared = false;
        const queryClient = new QueryClient();
        let answer!: (listing: unknown) => void;
        void queryClient.fetchQuery({
            queryKey: ['drive', 'folder', 'A'],
            queryFn: () => new Promise((resolve) => (answer = resolve)),
        });
        world.now.A = [fileNode('report.pdf'), folderNode('trip', 'Trip')];
        world.now.trip = [];
        world.answers = [{ action: 'skip', all: false }];
        const file = give(queryClient);
        // One of a folder looks for the folder of its name there too.
        const folder = give(queryClient, 'Trip/map.png');
        await turns();
        answer({ folder: folderNode('A'), ancestors: [], children: [] });
        await Promise.all([file, folder]);
        expect(world.asked).toMatchObject([{ fileName: 'report.pdf' }]);
        expect(went()).toEqual(['trip/map.png']);
        expect(world.made).toEqual([]);
    });

    test('know what was written here while someone else’s folder was being listed', async () => {
        const queryClient = new QueryClient();
        world.meanwhile = async () => {
            world.meanwhile = async () => {};
            await putListed(queryClient, 'A', [fileNode('report.pdf')]);
        };
        world.answers = [{ action: 'skip', all: false }];
        await give(queryClient);
        expect(world.asked).toMatchObject([{ fileName: 'report.pdf' }]);
        expect(went()).toEqual([]);
    });

    test('wait for a drive that isn’t open yet, rather than be refused by it', async () => {
        vi.useFakeTimers();
        world.drive = false;
        const giving = give();
        await vi.advanceTimersByTimeAsync(4_000);
        world.drive = true;
        await vi.advanceTimersByTimeAsync(4_000);
        vi.useRealTimers();
        await giving;
        expect(went()).toEqual(['A/report.pdf']);
    });

    test('hold the page until the queue has them, a question about a name included', async () => {
        world.check = null;
        world.now.A = [fileNode('report.pdf')];
        let answer!: (decision: object) => void;
        world.answers = [new Promise((resolve) => (answer = resolve))];
        expect(asksToLeave()).toBe(false);
        const giving = give();
        // From the drop on, before anything has been waited for.
        expect(asksToLeave()).toBe(true);
        await turns();
        world.check = { refused: null };
        await vi.waitFor(() => expect(world.asked).toHaveLength(1));
        expect(asksToLeave()).toBe(true);
        answer({ action: 'replace', all: false });
        await giving;
        expect(went()).toHaveLength(1);
        expect(asksToLeave()).toBe(false);
    });

    test('hold it no longer once refused', async () => {
        world.check = { refused: 'This folder is read only here.' };
        await expect(give()).rejects.toThrow('This folder is read only here.');
        expect(asksToLeave()).toBe(false);
    });

    test('are let go of at once by a sign-out in another tab: nothing more is asked, nor the page held', async () => {
        world.check = null;
        const giving = give();
        await turns();
        expect(world.checks).toBe(1);
        let over = false;
        void giving.then(() => (over = true));
        world.elsewhere();
        expect(asksToLeave()).toBe(false);
        // Not when the folder would next be looked at.
        await turns();
        expect(over).toBe(true);
        expect(await giving).toBeUndefined();
        world.check = { refused: null };
        await turns(600);
        expect(world.checks).toBe(1);
        expect(went()).toEqual([]);
    });
});

describe('a name already taken by a file this person may only view', () => {
    const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
    const drop = async (...answers: Answer[]) => {
        world.answers = answers;
        const known = names.map((name) => fileNode(name));
        await enqueueDropped(new QueryClient(), folderNode('A'), dropped(...names), known);
        return (world.asked as Asked[]).map(({ fileName, replaceable, remaining }) => [
            fileName,
            replaceable,
            remaining,
        ]);
    };

    test('is never offered Replace, and Replace for all the others leaves it to its own question', async () => {
        world.grants = [
            grant('A', 'editor'),
            grant('file-b.txt', 'viewer'),
            grant('file-d.txt', 'viewer'),
        ];
        expect(
            await drop(
                { action: 'replace', all: true },
                { action: 'keep', all: true, name: 'mine.txt' },
            ),
        ).toEqual([
            ['a.txt', true, 3],
            ['b.txt', false, 1],
        ]);
        expect(went()).toEqual([
            'A/a.txt over file-a.txt',
            'A/b (2).txt',
            'A/c.txt over file-c.txt',
            'A/d (2).txt',
        ]);
    });

    test('Skip for all, answered for it, is for every other too', async () => {
        world.grants = [grant('A', 'editor'), grant('file-a.txt', 'viewer')];
        expect(await drop({ action: 'skip', all: true })).toEqual([['a.txt', false, 3]]);
        expect(went()).toEqual([]);
    });
});

/* Photos tells the person which of them it won't have. */
test('what comes back is on its way, each under the name it goes by, and nothing skipped', async () => {
    const known = [fileNode('map.png'), fileNode('sign.png')];
    world.now.A = known;
    world.answers = [
        { action: 'skip', all: false },
        { action: 'keep', all: false, name: 'street.png' },
    ];
    const queued = await enqueueDropped(
        new QueryClient(),
        folderNode('A'),
        dropped('map.png', 'sign.png', 'plan.png'),
        known,
    );
    expect(queued.map(({ file, name }) => [file.name, name])).toEqual([
        ['plan.png', 'plan.png'],
        ['sign.png', 'street.png'],
    ]);
});

/* A Mac writes "é" as two letters, and what is in a folder may have it as one. */
test('a name in another spelling is the same name, there already or dropped twice', async () => {
    const [composed, apart] = ['caf\u00e9.txt', 'cafe\u0301.txt'];
    world.now.A = [fileNode(composed)];
    world.answers = [{ action: 'skip', all: false }];
    await enqueueDropped(new QueryClient(), folderNode('A'), dropped(apart), [fileNode(composed)]);
    expect(world.asked).toHaveLength(1);
    world.now.A = [];
    await enqueueDropped(new QueryClient(), folderNode('A'), dropped(composed, apart), []);
    expect(went()).toEqual([`A/${composed}`, 'A/cafe\u0301 (2).txt']);
});

/* The file that is there may be shared by itself, with people who can't open the rest of the album. */
describe('into an album, whichever page it is dropped on', () => {
    const album = (id: string, name = id) =>
        ({
            ...folderNode(id, name),
            metadata: { name, attributes: { album: '1' } },
        }) as unknown as DriveNode;

    test('a photo of a name that is there is a new one: never over the other, and nothing is asked', async () => {
        world.now.A = [fileNode('Map.png'), fileNode('map (2).png')];
        // The page's own rows may be older: they have neither yet.
        await enqueueDropped(new QueryClient(), album('A'), dropped('map.png', 'map.png'), []);
        expect(world.asked).toEqual([]);
        expect(went()).toEqual(['A/map (3).png', 'A/map (4).png']);
    });

    test('and so it is with a dropped folder that falls together with one', async () => {
        world.now = { A: [album('trip', 'Trip')], trip: [fileNode('map.png', 'trip')] };
        await enqueueDropped(new QueryClient(), folderNode('A'), dropped('Trip/map.png'), []);
        expect(world.asked).toEqual([]);
        expect(went()).toEqual(['trip/map (2).png']);
    });

    /* Its last question before they go, once everything else has been waited for. */
    test('files that may not go after all are not queued', async () => {
        const still = async () => Promise.reject(new Error('Somebody new.'));
        const adding = enqueueDropped(new QueryClient(), album('A'), dropped('map.png'), [], still);
        await expect(adding).rejects.toThrow('Somebody new.');
        expect(went()).toEqual([]);
    });
});
