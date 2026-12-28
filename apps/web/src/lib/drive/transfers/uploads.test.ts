import type { DriveNode } from '@hushos/drive/client';
import type { EnqueueInput } from '@hushos/drive/transfers';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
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
}));
const folderNode = (id: string, name = id, parentId = 'A') =>
    ({ id, name, parentId, workspaceId: MAYAS, kind: 'folder', keyEpoch: 1 }) as DriveNode;
const fileNode = (name: string, parentId = 'A') =>
    ({ ...folderNode(`file-${name}`, name, parentId), kind: 'file' }) as DriveNode;

vi.mock('@/lib/drive/drive', () => ({
    inShare: () => true,
    refuseWrite: () => null,
    refusedNow: async () => ({ refused: null }),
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
        createFolderPath: async (parent: DriveNode, [name]: string[]) => {
            world.made.push(`${parent.id}/${name}`);
            return [folderNode(`made-${name}`, name!, parent.id)];
        },
    }),
}));
vi.mock('@/lib/drive/queued-writes', () => ({ placeTakesWrites: () => world.admitted }));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: { generation: () => 1 },
    sessionNow: () => () => true,
}));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe: () => () => {} } } }));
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
    sharedFolderNow: async ({ folderId }: { folderId: string }) => ({
        parent: folderNode(folderId),
        listing: { folder: folderNode(folderId), ancestors: [], children: world.now[folderId] },
        roles: sharedRoles(world.grants as Grant[], [{ id: folderId, workspaceId: MAYAS }]),
    }),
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
    });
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

test('files given to a folder still being checked go into it by its names as they are then', async () => {
    // Added by someone since this device drew the folder: asked about, not doubled.
    world.now.A = [fileNode('report.pdf')];
    world.answers = [{ action: 'replace', all: false }];
    const place = { folderId: 'A', family: false, workspaceId: null };
    await enqueueOnceReady(new QueryClient(), place, Promise.resolve(dropped('report.pdf')));
    expect(went()).toEqual(['A/report.pdf over file-report.pdf']);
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
