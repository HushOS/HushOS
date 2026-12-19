import type { DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, expect, test, vi } from 'vitest';
import { heldToSession, restoreBatch, trashBatch, type TrashParts } from '@/lib/drive/trash-batch';

/*
 * A move to Trash that ends after its session did (a lock, then perhaps another account's unlock)
 * says nothing of it: no toast with the first account's names, and no Undo that would send anything
 * as whoever is here now. Only the server and what draws the toasts are stand-ins.
 */
type Said = { title: string; actionProps?: { onClick: () => void } };
const world = vi.hoisted(() => ({
    session: 1,
    /* Every toast on screen, by id. */
    toasts: new Map<string, unknown>(),
    /* What reached the server, and a hold on its next answer. */
    sent: [] as string[],
    answer: Promise.resolve() as Promise<void>,
    refreshed: 0,
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/account/device-session', () => ({
    sessionNow: () => {
        const held = world.session;
        return () => world.session === held;
    },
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
    return { results: ids.map((id) => ({ id, status, trashedAt: '', changeSeq: 2 })) } as never;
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
    driveError: (error: Error) => error.message,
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
    world.answer = Promise.resolve();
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

test('Undo puts it back, and one pressed in the next session sends nothing and takes its toast away', async () => {
    await trash();
    shown()[0]!.actionProps!.onClick();
    await vi.waitFor(() => expect(shown()[0]!.title).toBe('“Taxes 2026.pdf” is back'));
    expect(world.sent).toEqual(['trash taxes', 'restore taxes']);

    world.toasts.clear();
    await trash();
    const { onClick } = shown()[0]!.actionProps!;
    world.session++;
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
