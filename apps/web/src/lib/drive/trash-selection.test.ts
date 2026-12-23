import type { DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, expect, test, vi } from 'vitest';
import { heldToSession, restoreBatch, trashBatch, type TrashParts } from '@/lib/drive/trash-batch';

/*
 * A move to Trash that ends after its session did (a lock, then perhaps another account's unlock)
 * says nothing of it: no toast with the first account's names, and no Undo that would send anything
 * as whoever is here now. Only the server and what draws the toasts are stand-ins.
 */
type Said = { title: string; description?: string; actionProps?: { onClick: () => void } };
const world = vi.hoisted(() => ({
    session: 1,
    account: 'me',
    /* Every toast on screen, by id. */
    toasts: new Map<string, unknown>(),
    /* What reached the server, and a hold on its next answer. */
    sent: [] as string[],
    answer: Promise.resolve() as Promise<void>,
    refreshed: 0,
    /* The one the server turns away. */
    refuse: '',
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/account/device-session', () => ({
    sessionNow: () => {
        const held = world.session;
        return () => world.session === held;
    },
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: world.account }) } },
}));
vi.mock('@/components/ui/toast', () => ({
    toast: {
        add: (said: Said) => {
            const id = String(world.toasts.size + 1);
            world.toasts.set(id, said);
            return id;
        },
        update: (id: string, said: Said) => world.toasts.set(id, said),
        close: (id: string) => world.toasts.delete(id),
    },
}));
const parts: Omit<TrashParts, 'purge'> = {
    trash: (_workspace: string, ids: string[]) => reply('trash', ids, 'trashed'),
    restore: (_workspace: string, ids: string[]) => reply('restore', ids, 'restored'),
    ancestorsOf: () => [],
};
async function reply(what: string, ids: string[], status: string) {
    world.sent.push(`${what} ${ids.join(',')}`);
    await world.answer;
    return {
        results: ids.map((id) => ({
            id,
            status: id === world.refuse ? 'forbidden' : status,
            trashedAt: '',
            changeSeq: 2,
        })),
    } as never;
}
vi.mock('@/lib/drive/drive', () => ({
    trashNodes: (nodes: DriveNode[], stands: () => boolean) =>
        trashBatch(nodes, heldToSession(parts, stands)),
    restoreNodes: (nodes: DriveNode[], stands: () => boolean) =>
        restoreBatch(nodes, heldToSession(parts, stands)),
    refreshFolders: async () => {
        world.refreshed++;
    },
    refreshSharing: async () => {},
    driveError: (error: Error | null) => error?.message ?? 'Refused',
}));
const { trashSelection } = await import('./trash-selection');

const file = { id: 'taxes', name: 'Taxes 2026.pdf', workspaceId: 'ws', parentId: 'root' };
const trash = () =>
    trashSelection(new QueryClient(), [file as unknown as DriveNode], { folders: ['root'] });
const shown = () => [...world.toasts.values()] as Said[];
const hold = () => {
    let release!: () => void;
    world.answer = new Promise((resolve) => (release = resolve));
    return release;
};
beforeEach(() => {
    world.toasts.clear();
    world.sent.length = 0;
    world.refreshed = 0;
    world.account = 'me';
    world.answer = Promise.resolve();
});

test('Undo pressed once its session is over, by the same person, says where the file is and sends nothing', async () => {
    await trash();
    world.session++;
    shown()[0]!.actionProps!.onClick();
    expect(shown()).toMatchObject([
        { title: 'Still in Trash', description: undefined, actionProps: undefined },
    ]);
    expect(world.sent).toEqual(['trash taxes']);
});

test('a move to Trash answered after a lock names nothing and offers no Undo', async () => {
    const release = hold();
    const trashing = trash();
    await vi.waitFor(() => expect(world.sent).toEqual(['trash taxes']));
    world.session++;
    release();
    await trashing;
    expect(shown()).toEqual([]);
    expect(world.refreshed).toBe(0);
});

test('Undo puts it back, and one pressed in someone else’s session sends nothing and takes its toast away', async () => {
    await trash();
    shown()[0]!.actionProps!.onClick();
    await vi.waitFor(() => expect(shown()[0]!.title).toBe('“Taxes 2026.pdf” is back'));
    expect(world.sent).toEqual(['trash taxes', 'restore taxes']);

    world.toasts.clear();
    await trash();
    const { onClick } = shown()[0]!.actionProps!;
    world.session++;
    world.account = 'someone-else';
    onClick();
    await vi.waitFor(() => expect(shown()).toEqual([]));
    expect(world.sent).toEqual(['trash taxes', 'restore taxes', 'trash taxes']);
});

test('an Undo answered after a lock takes its toast, name and all, away', async () => {
    await trash();
    const release = hold();
    shown()[0]!.actionProps!.onClick();
    await vi.waitFor(() => expect(world.sent).toContain('restore taxes'));
    world.session++;
    release();
    await vi.waitFor(() => expect(shown()).toEqual([]));
});

test('what goes along with an item goes to the Trash and comes back with it, and is no item of its own', async () => {
    const node = (id: string) => ({ ...file, id, name: `${id}.heic` }) as unknown as DriveNode;
    const along = (nodes: DriveNode[]) =>
        nodes.flatMap((at) => (at.id === 'beach' ? [at, node('beach-video')] : [at]));
    const run = (...ids: string[]) =>
        trashSelection(new QueryClient(), ids.map(node), { folders: ['root'], along });
    await run('beach');
    expect(shown()).toMatchObject([{ title: '“beach.heic” moved to Trash' }]);
    shown()[0]!.actionProps!.onClick();
    await vi.waitFor(() => expect(shown()[0]!.title).toBe('“beach.heic” is back'));
    expect(world.sent).toEqual(['trash beach,beach-video', 'restore beach,beach-video']);

    world.toasts.clear();
    await run('beach', 'lake');
    expect(shown()).toMatchObject([{ title: '2 items moved to Trash' }]);

    // Half of one refused: it is still here, and Undo is for what did go.
    world.toasts.clear();
    world.refuse = 'beach-video';
    await run('beach', 'lake', 'hill');
    expect(shown()).toMatchObject([{ title: '2 of 3 moved to Trash' }]);
    world.refuse = '';
    shown()[0]!.actionProps!.onClick();
    await vi.waitFor(() => expect(shown()[0]!.title).toBe('3 items are back'));
    expect(world.sent.at(-1)).toBe('restore beach,lake,hill');
});
