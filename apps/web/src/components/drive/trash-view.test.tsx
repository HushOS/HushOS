import { DriveApiError, type WaitingTold } from '@hushos/drive/api';
import type { DriveNode, TrashItem } from '@hushos/drive/client';
import { ROW_UNSETTLED } from '@hushos/drive/write-gate';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { createSpaceRegistry, FAMILY_NOT_ACCEPTED } from '@/lib/drive/space-registry';
import { useMyTrash } from '@/lib/drive/trash';
import { myTrashWords, trashRun, type TrashPlace } from '@/lib/drive/trash-place';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';

/*
 * The family folders' Trash on screen, over the app's own registry and runs: only the server is a
 * stand-in, which records what it was asked to delete and where.
 */
const toasts = vi.hoisted(() => [] as { title: string; description?: string }[]);
vi.mock('@/components/ui/toast', () => ({
    toast: { add: (said: { title: string }) => toasts.push(said) },
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/components/drive/restored-line', () => ({
    LineWithTags: () => null,
    useRestoredLine: () => ({ restored: null, id: undefined }),
}));
vi.mock('@/lib/viewers/thumbnails', () => ({ useThumbnail: () => null }));
const waits = vi.hoisted(() => ({
    counts: async (): Promise<unknown[]> => [],
    /* What the server has in My files' Trash. */
    breakdown: async (): Promise<unknown> => null,
}));
const mine = vi.hoisted(() => ({
    emptyTrash: async (): Promise<{ purged: number; remaining: number }> => {
        throw new Error('never emptied here');
    },
}));
vi.mock('@/lib/billing/queries', () => ({ storageQueryOptions: { queryKey: ['storage'] } }));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: {}, onStaleIdentity: () => () => {} }));
vi.mock('@/lib/drive/open-node', () => ({ useOpenNode: () => ({ folderLink: () => ({}) }) }));
const session = vi.hoisted(() => ({ unlocked: (_userId: string | null) => {} }));
vi.mock('@/lib/auth/auth-client', async () => {
    const { createStore } = await import('zustand/vanilla');
    const store = createStore(() => ({ unlockedUserId: 'me' as string | null }));
    session.unlocked = (unlockedUserId) => store.setState({ unlockedUserId });
    return { authClient: { store } };
});
vi.mock('@/lib/drive/kept-items', () => ({ tryAgain: async () => 'shut' }));
const refetch = vi.hoisted(() => ({ now: async (_client: unknown) => {} }));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'], trash: ['trash'] },
    driveClient: {
        waitingCounts: () => waits.counts(),
        storageBreakdown: () => waits.breakdown(),
        emptyTrash: () => mine.emptyTrash(),
    },
    trashQueryOptions: {},
    beginTrash: () => {},
    refreshFolders: async () => {},
    driveOpenQueryOptions: () => ({
        queryKey: ['open'],
        queryFn: async () => ({ workspaceId: 'mine' }),
    }),
    driveError: (error: Error | null) => error?.message ?? '',
    folderStands: (at: string) => spaces.stands(at),
    onSpacesChanged: (heard: () => void) => spaces.subscribe(heard),
    formatBytes: String,
    formatWhen: String,
    nodeSize: () => 1,
    invalidateFolders: (client: unknown) => refetch.now(client),
    refreshSharing: async () => {},
}));
vi.mock('@tanstack/react-router', () => ({
    Link: ({ children }: { children: unknown }) => children,
}));
window.matchMedia ??= () =>
    ({ matches: false, addEventListener() {}, removeEventListener() {} }) as never;

globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
} as unknown as typeof ResizeObserver;

const GROUP = 'group';
const row = (id: string, workspaceId: string, name: string): TrashItem => {
    const node = (over: object) => ({ id, workspaceId, name, kind: 'file', ...over }) as DriveNode;
    const root = node({ id: `root-${workspaceId}`, parentId: null, kind: 'folder' });
    return {
        node: node({ parentId: root.id, trashedAt: '2026-12-01T00:00:00Z' }),
        ancestors: [root],
        parentTrashed: false,
        mayDelete: true,
    };
};

let sent: string[];
/* What each of those said waits, and what does by then, by folder. */
let told: WaitingTold[][];
let moreCame: Record<string, WaitingTold>;
let client: QueryClient;
let spaces: ReturnType<typeof createSpaceRegistry<never>>;
let after: () => void;
let restoreTo: (node: DriveNode) => void;
/* The wait for the feed before a run starts, and the rows another device changed by its end. */
let feed: () => Promise<void>;
let elsewhere: Set<string>;
beforeEach(() => {
    toasts.length = 0;
    refetch.now = async () => {};
    waits.counts = async () => [];
    sent = [];
    told = [];
    moreCame = {};
    after = () => {};
    restoreTo = () => {};
    feed = async () => {};
    elsewhere = new Set();
    spaces = createSpaceRegistry<never>(() => {
        throw new Error('never this account’s own client');
    });
    for (const workspaceId of ['house', 'photos'])
        spaces.register(workspaceId, {
            groupId: GROUP,
            refuseWrite: () => null,
            client: {
                close() {},
                knows: () => false,
                awaitFeed: async () => {
                    await feed();
                    return true;
                },
                changedSince: (at: string, shown: DriveNode[]) => {
                    return new Set(
                        shown.flatMap(({ id }) => (elsewhere.has(`${at} ${id}`) ? [id] : [])),
                    );
                },
                listFolder: async (id: string) => ({ folder: { id, workspaceId, keyEpoch: 1 } }),
                restore: async (node: DriveNode) => restoreTo(node),
                purgeMany: async (
                    at: string,
                    ids: string[],
                    _check: unknown,
                    waiting: WaitingTold[],
                ) => {
                    sent.push(`${at} ${ids.join(',')}`);
                    told.push(waiting);
                    after();
                    const now = moreCame[at];
                    const said = waiting.find(({ linkId }) => linkId === now?.linkId);
                    if (now && (said?.files ?? 0) < now.files)
                        throw new DriveApiError('More files came in.', 'files-waiting', 409, {
                            waiting: [now],
                        });
                    return { results: ids.map((id) => ({ id, status: 'purged' })) };
                },
            } as never,
        });
});

async function show(items: TrashItem[], over: Partial<TrashPlace> = {}) {
    const { familyTrash } = await import('@/lib/families/trash-place');
    const { TrashView } = await import('./trash-view');
    const areas = ['house', 'photos'].map((workspaceId) => ({
        workspaceId,
        write: 'writable',
        name: workspaceId,
        view: { root: { id: `root-${workspaceId}` } },
    }));
    const place: TrashPlace = {
        ...familyTrash({ userId: 'me', groupId: GROUP, areas } as never),
        query: {
            queryKey: ['trash'],
            queryFn: async () => ({ items: [...items], unopened: false }),
            staleTime: Infinity,
            retry: 0,
        },
        begin: () => trashRun(spaces as never, { groupId: GROUP }, () => true),
        ...over,
    };
    client = new QueryClient();
    client.setQueryData(capabilitiesQueryOptions.queryKey, { addLinks: true } as never);
    render(
        <QueryClientProvider client={client}>
            <TrashView place={place} />
        </QueryClientProvider>,
    );
    await screen.findByText(items[0]!.node.name);
    return userEvent.setup();
}
vi.mock('@/lib/families/spaces', () => ({ openArea: async () => {}, useFamilySpace: () => null }));

test('a row of one folder never takes along another folder’s with the same id', async () => {
    const user = await show([
        row('same', 'house', 'Lease.pdf'),
        row('same', 'photos', 'Beach.jpg'),
    ]);
    await user.click(screen.getByRole('checkbox', { name: /Beach\.jpg/ }));
    const picked = screen.getAllByRole('row', { selected: true });
    expect(picked.map((at) => at.textContent)).toEqual([expect.stringContaining('Beach.jpg')]);
    await user.keyboard('{Delete}');
    await user.click(await screen.findByRole('button', { name: 'Delete forever' }));
    await vi.waitFor(() => expect(screen.queryByText('Beach.jpg')).toBeNull());
    expect(sent).toEqual(['photos same']);
    expect(screen.getByText('Lease.pdf')).toBeInTheDocument();
});

test('Empty Trash stopped by a family check with no answer says so, not only how many stayed', async () => {
    const user = await show([row('a', 'house', 'Lease.pdf'), row('b', 'photos', 'Beach.jpg')]);
    after = () => spaces.checked(GROUP, 'unanswered');
    await user.click(screen.getByRole('button', { name: 'Empty Trash' }));
    const question = await screen.findByRole('alertdialog');
    const yes = within(question).getByRole('button', { name: 'Empty Trash' });
    await vi.waitFor(() => expect(yes).toBeEnabled());
    await user.click(yes);
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(sent).toEqual(['house a']);
    expect(toasts[0]).toMatchObject({
        title: 'The Trash couldn’t be emptied',
        description: `1 of 2 items couldn’t be deleted. ${FAMILY_NOT_ACCEPTED}`,
    });
});

/*
 * Refused because another device changed the item's key: the list is read again behind the banner, and
 * Try again sends the row as it is now. Fails if it sends the row it kept, which is refused for ever.
 */
test('Try again restores a row as the list has it since the refusal, not as it was picked', async () => {
    const trashed = (id: string, name: string, keyEpoch: number): TrashItem => {
        const item = row(id, 'house', name);
        return {
            ...item,
            node: { ...item.node, keyEpoch },
            parentTrashed: true,
            ancestors: [{ ...item.ancestors[0]!, id: 'gone', trashedAt: '2026-12-01T00:00:00Z' }],
        };
    };
    const items = [trashed('a', 'Lease.pdf', 3), trashed('b', 'Deed.pdf', 3)];
    const user = await show(items);
    refetch.now = async (client) => {
        items[0] = trashed('a', 'Lease.pdf', 9);
        await (client as QueryClient).refetchQueries({ queryKey: ['trash'] });
    };
    const sentAt: number[] = [];
    restoreTo = (node) => {
        if (node.id !== 'a') return;
        sentAt.push(node.keyEpoch);
        if (node.keyEpoch !== 9) throw new Error('This item changed since you last saw it.');
    };
    await user.click(screen.getByRole('checkbox', { name: /Lease\.pdf/ }));
    await user.click(screen.getByRole('checkbox', { name: /Deed\.pdf/ }));
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(sentAt).toEqual([3, 9]));
});

test('restored in the first moments of the page: it waits for the feed, and stays if another device changed it', async () => {
    const restored: string[] = [];
    restoreTo = ({ id }) => void restored.push(id);
    let arrive = () => {};
    feed = () => new Promise((resolve) => (arrive = resolve));
    const user = await show([row('a', 'house', 'Lease.pdf'), row('b', 'house', 'Deed.pdf')]);
    await user.click(screen.getByRole('button', { name: 'Restore “Lease.pdf”' }));
    expect(restored).toEqual([]);
    arrive();
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(restored).toEqual(['a']);

    elsewhere = new Set(['house b']);
    feed = async () => {};
    await user.click(screen.getByRole('button', { name: 'Restore “Deed.pdf”' }));
    await vi.waitFor(() => expect(toasts).toHaveLength(2));
    expect(toasts[1]).toMatchObject({
        title: 'Couldn’t restore “Deed.pdf”',
        description: ROW_UNSETTLED,
    });
    expect(restored).toEqual(['a']);
});

test('what someone else added can be restored, and only a member’s own is deleted', async () => {
    const theirs = { ...row('b', 'house', 'Beach.jpg'), mayDelete: false };
    const user = await show([row('a', 'house', 'Lease.pdf'), theirs]);
    expect(screen.getByText(/^Only a family manager can delete what others added/)).toBeVisible();
    // It couldn't empty it, so it doesn't say it could.
    expect(screen.queryByRole('button', { name: 'Empty Trash' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Restore “Beach.jpg”' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete “Beach.jpg” forever' })).toBeNull();

    // Alone it isn't asked about, by key either.
    await user.click(screen.getByRole('checkbox', { name: /Beach\.jpg/ }));
    await user.keyboard('{Delete}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete forever' })).toBeNull();

    // Beside one that is theirs, that one goes and the question says what stays.
    await user.click(screen.getByRole('checkbox', { name: /Lease\.pdf/ }));
    await user.keyboard('{Delete}');
    const question = await screen.findByRole('alertdialog', {
        name: 'Delete “Lease.pdf” forever?',
    });
    expect(question).toHaveTextContent('1 item others added or changed stays.');
    await user.click(within(question).getByRole('button', { name: 'Delete forever' }));
    await vi.waitFor(() => expect(screen.queryByText('Lease.pdf')).toBeNull());
    expect(sent).toEqual(['house a']);
    expect(screen.getByText('Beach.jpg')).toBeInTheDocument();
});

test('someone else’s item arriving while it asks to empty the Trash takes the question away', async () => {
    const items = [row('a', 'house', 'Lease.pdf')];
    const user = await show(items);
    await user.click(screen.getByRole('button', { name: 'Empty Trash' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    // One more of their own changes nothing about the question.
    items.push(row('c', 'house', 'Deed.pdf'));
    await client.refetchQueries({ queryKey: ['trash'] });
    await screen.findByText('Deed.pdf');
    expect(screen.getByRole('alertdialog')).toBeVisible();

    items.push({ ...row('b', 'house', 'Beach.jpg'), mayDelete: false });
    await client.refetchQueries({ queryKey: ['trash'] });
    await screen.findByText('Beach.jpg');
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent).toEqual([]);
});

test('a folder that files wait for says so to who may delete it, until the Trash is read again and none do', async () => {
    const folder = (id: string, workspaceId: string, name: string) => {
        const at = row(id, workspaceId, name);
        at.node.kind = 'folder';
        return at;
    };
    const waiting = (workspaceId: string, trashed: string[], files: number) => ({
        workspaceId,
        trashed,
        files,
    });
    waits.counts = async () => [
        waiting('house', ['same'], 2),
        // On a folder inside both, which was put in the Trash before them and is listed too.
        waiting('house', ['inner', 'same', 'theirs'], 1),
    ];
    const user = await show(
        [
            folder('same', 'house', 'Summer'),
            folder('same', 'photos', 'Beach'),
            folder('inner', 'house', 'Autumn'),
            { ...folder('theirs', 'house', 'Winter'), mayDelete: false },
        ],
        { refused: ({ node }) => (node.id === 'theirs' ? 'read-only' : null) },
    );
    await screen.findByText('Stays while 3 sent files wait');
    const said = () =>
        screen.queryAllByText(/^Stays while/).map((at) => at.closest('tr')!.textContent);
    expect(said()).toEqual([
        expect.stringMatching(/Summer.*Stays while 3 sent files wait/),
        expect.stringMatching(/Autumn.*Stays while 1 sent file waits/),
    ]);
    expect(screen.getByText(/Items this device can’t change stay\.$/)).toBeVisible();

    // The one inside is put back, and nothing waits in the Trash any more: as the app reads it again.
    waits.counts = async () => [];
    refetch.now = (at) => (at as QueryClient).invalidateQueries({ queryKey: ['trash'] });
    await user.click(screen.getByRole('button', { name: 'Restore “Autumn”' }));
    await vi.waitFor(() => expect(said()).toEqual([]));
    expect(screen.getByText('Summer')).toBeInTheDocument();
});

test('files that wait for a folder are told of before it is deleted, and nothing goes until it is known', async () => {
    const summer = row('a', 'house', 'Summer');
    summer.node.kind = 'folder';
    const user = await show([summer, row('b', 'photos', 'Beach.jpg')]);
    let answer = (_counts: unknown[]) => {};
    waits.counts = () => new Promise((resolve) => (answer = resolve));
    await user.click(screen.getByRole('checkbox', { name: /Summer/ }));
    await user.keyboard('{Delete}');
    const question = await screen.findByRole('alertdialog');
    const yes = within(question).getByRole('button', { name: 'Delete forever' });
    await user.click(yes);
    expect([sent, yes.hasAttribute('disabled')]).toEqual([[], true]);
    answer([
        { workspaceId: 'house', trashed: ['a'], files: 3 },
        { workspaceId: 'photos', trashed: ['b'], files: 5 },
    ]);
    expect(await within(question).findByText(/^3 files sent through/)).toBeVisible();
    await user.click(yes);
    await vi.waitFor(() => expect(sent).toEqual(['house a']));
});

test('more that came by then is asked about with the new number, and only that answer deletes', async () => {
    const items = ['house', 'photos'].map((at) => row(`in-${at}`, at, `Summer ${at}`));
    for (const { node } of items) node.kind = 'folder';
    const user = await show(items);
    const at = (second: number) => `2026-12-30T09:00:0${second}.000001Z`;
    waits.counts = async () => [
        { linkId: 'a', workspaceId: 'house', trashed: ['in-house'], files: 1, until: at(1) },
        { linkId: 'b', workspaceId: 'photos', trashed: ['in-photos'], files: 2, until: at(2) },
    ];
    moreCame = {
        house: { linkId: 'a', files: 4, until: at(5) },
        photos: { linkId: 'b', files: 3, until: at(4) },
    };
    await user.click(screen.getByRole('checkbox', { name: /Summer house/ }));
    await user.click(screen.getByRole('checkbox', { name: /Summer photos/ }));
    await user.keyboard('{Delete}');
    const answer = async (said: RegExp) => {
        const question = await screen.findByRole('alertdialog');
        expect(await within(question).findByText(said)).toBeVisible();
        await user.click(within(question).getByRole('button', { name: 'Delete forever' }));
    };
    await answer(/^3 files sent through links aren’t added yet and are deleted too\.$/);
    // Of both folders together, and nothing went meanwhile.
    await answer(/^7 files sent through links .*More files came in\.$/);
    await vi.waitFor(() => expect(told).toHaveLength(4));
    // Every request says all of it.
    const all = [moreCame.house, moreCame.photos];
    expect(told.slice(2)).toEqual([all, all]);
    await vi.waitFor(() =>
        expect(toasts).toEqual([
            { type: 'success', title: '2 items deleted forever', description: undefined },
        ]),
    );
});

test('what went before a refusal is said as the rest is asked about, over all the requests', async () => {
    const [house, photos] = [row('a', 'house', 'Lease.pdf'), row('b', 'photos', 'Summer')];
    photos.node.kind = 'folder';
    const user = await show([house, photos]);
    moreCame = { photos: { linkId: 'b', files: 1, until: '2026-12-30T09:00:04.000001Z' } };
    await user.click(screen.getByRole('checkbox', { name: /Lease/ }));
    await user.click(screen.getByRole('checkbox', { name: /Summer/ }));
    await user.keyboard('{Delete}');
    const first = await screen.findByRole('alertdialog', { name: 'Delete 2 items forever?' });
    const yes = within(first).getByRole('button', { name: 'Delete forever' });
    await vi.waitFor(() => expect(yes).toBeEnabled());
    await user.click(yes);
    const next = await screen.findByRole('alertdialog', { name: 'Delete “Summer” forever?' });
    expect(within(next).getByText(/^1 file sent .*1 item is already deleted\.$/)).toBeVisible();
});

test('her own Trash, emptied in several requests, says how many went before one was refused', async () => {
    const summer = row('b', 'mine', 'Summer');
    summer.node.kind = 'folder';
    const waiting = [{ linkId: 'b', files: 1, until: '2026-12-30T09:00:04.000001Z' }];
    let requests = 0;
    mine.emptyTrash = async () => {
        if (++requests === 4)
            throw new DriveApiError('More files came in.', 'files-waiting', 409, { waiting });
        return { purged: 1, remaining: 1 };
    };
    const there = waiting.map((link) => ({ ...link, workspaceId: 'mine', trashed: ['b'] }));
    waits.counts = async () => (requests === 4 ? there : []);
    const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
    );
    const hook = renderHook(() => useMyTrash({ userId: 'me', rootId: 'root' }, false), { wrapper });
    const { empty } = hook.result.current;
    const user = await show([row('a', 'mine', 'Lease.pdf'), summer], {
        kind: 'mine',
        refused: () => null,
        empty,
    });
    await user.click(screen.getByRole('button', { name: 'Empty Trash' }));
    const question = await screen.findByRole('alertdialog');
    const yes = within(question).getByRole('button', { name: 'Empty Trash' });
    await vi.waitFor(() => expect(yes).toBeEnabled());
    await user.click(yes);
    // One of them came into it since the list was read.
    expect(await screen.findByText(/^1 file sent .*3 items are already deleted\.$/)).toBeVisible();
    expect([requests, toasts]).toEqual([4, []]);
});

test('a family folder that goes takes a question about what was in it along', async () => {
    const user = await show([row('a', 'house', 'Lease.pdf'), row('b', 'photos', 'Beach.jpg')]);
    await user.click(screen.getByRole('button', { name: 'Delete “Beach.jpg” forever' }));
    await screen.findByRole('alertdialog', { name: 'Delete “Beach.jpg” forever?' });
    act(() => spaces.forget('house'));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    act(() => spaces.forget('photos'));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent).toEqual([]);
});

test('a question about things of two folders goes with either', async () => {
    const user = await show([row('a', 'house', 'Lease.pdf'), row('b', 'photos', 'Beach.jpg')]);
    await user.click(screen.getByRole('checkbox', { name: /Beach\.jpg/ }));
    await user.click(screen.getByRole('checkbox', { name: /Lease\.pdf/ }));
    await user.keyboard('{Delete}');
    await screen.findByRole('alertdialog', { name: 'Delete 2 items forever?' });
    act(() => spaces.forget('photos'));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent).toEqual([]);
});

const REPLY = {
    trashItems: 12,
    trashBytes: '900',
    trashUpTo: '41',
    supersededBytes: '0',
    removableBytes: '0',
};
async function askedToEmptyMine(items = [row('a', 'house', 'Lease.pdf')]) {
    const emptied: (string | undefined)[] = [];
    // One is listed; another device put more in since.
    const user = await show(items, {
        kind: 'mine',
        words: myTrashWords(false),
        empty: async (_run, going, _onGone, _told, upTo) => {
            emptied.push(upTo);
            return { gone: going.length, error: null, changed: true };
        },
    });
    const ask = async () => {
        await user.click(screen.getByRole('button', { name: 'Empty Trash' }));
        const question = within(await screen.findByRole('alertdialog'));
        return { question, yes: question.getByRole('button', { name: 'Empty Trash' }) };
    };
    return { user, emptied, ask };
}

test('My files’ Trash is read anew before it is emptied: what was counted goes, and there is no yes until then', async () => {
    let answer = (_said: object) => {};
    waits.breakdown = () => new Promise((resolve) => (answer = resolve));
    const { user, emptied, ask } = await askedToEmptyMine();
    const { question, yes } = await ask();
    await question.findByText('Everything in the Trash is deleted for good. This can’t be undone.');
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(yes).toBeDisabled();
    await act(async () => answer(REPLY));
    await question.findByText('All 12 items (900) are deleted. This can’t be undone.');
    await vi.waitFor(() => expect(yes).toBeEnabled());
    await user.click(yes);
    await vi.waitFor(() => expect(emptied).toEqual([REPLY.trashUpTo]));
    await vi.waitFor(() =>
        expect(toasts.map(({ title }) => title)).toEqual([
            'Trash emptied, except for what changed meanwhile',
        ]),
    );
});

test('the question goes with its session, and a yes in the same moment empties nothing', async () => {
    waits.breakdown = async () => REPLY;
    const { emptied, ask } = await askedToEmptyMine();
    await ask();
    act(() => session.unlocked(null));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    act(() => session.unlocked('me'));
    const { yes } = await ask();
    await vi.waitFor(() => expect(yes).toBeEnabled());
    await act(async () => {
        session.unlocked(null);
        session.unlocked('me');
        yes.click();
    });
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(emptied).toEqual([]);
});

test('emptied or restored elsewhere, what was there goes off the list, and the question with it', async () => {
    const items = [row('a', 'house', 'Lease.pdf')];
    waits.breakdown = async () => ({ ...REPLY, trashItems: 0, trashBytes: '0', trashUpTo: null });
    const { user, emptied } = await askedToEmptyMine(items);
    items.length = 0;
    await user.click(screen.getByRole('button', { name: 'Empty Trash' }));
    await screen.findByText('Trash is empty');
    expect(screen.queryByText('Lease.pdf')).toBeNull();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(emptied).toEqual([]);
});
