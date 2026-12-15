import type { NodeView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { putListed } from '@/lib/drive/listing-cache';
import { createLanding } from './landing';

/*
 * Uploads that finish go into their folder's listing from the completion's own answer, a burst at
 * a time, and the folder is not listed again. A burst whose rows don't open here falls back to a
 * listing asked for again, so the files still show.
 */
const KEY = ['drive', 'folder', 'docs'];
const view = (id: string, changeSeq = 1) =>
    ({ id, workspaceId: 'mine', parentId: 'docs', changeSeq }) as NodeView;
const opened = (nodes: NodeView[]) =>
    nodes.map((node) => ({ ...node, name: `${node.id}.txt`, kind: 'file' }) as DriveNode);

function folder() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetched = { count: 0 };
    client.setQueryDefaults(KEY, {
        queryFn: async () => {
            fetched.count++;
            return { folder: { id: 'docs' }, ancestors: [], children: [] };
        },
        staleTime: Infinity,
    });
    client.setQueryData(KEY, { folder: { id: 'docs' }, ancestors: [], children: [] });
    // The folder's page is open: a listing asked for again would be fetched.
    const watching = new QueryObserver(client, { queryKey: KEY });
    const stop = watching.subscribe(() => {});
    const names = () =>
        (client.getQueryData(KEY) as { children: DriveNode[] }).children.map((c) => c.name);
    return { client, fetched, names, stop };
}
let stops: (() => void)[] = [];
const always = () => true;
afterEach(() => {
    for (const stop of stops) stop();
    stops = [];
});

test('files finished together go into the listing from their answers, opened once, with no listing', async () => {
    const { client, fetched, names, stop } = folder();
    stops.push(stop);
    const open = vi.fn(async (nodes: NodeView[]) => opened(nodes));
    const relist = vi.fn(async () => {});
    const land = createLanding({
        open,
        put: (parentId, rows, stands) => putListed(client, parentId, rows, { stands }),
        relist,
    });
    land(view('a'), 'docs', always);
    land(view('b'), 'docs', always);
    await vi.waitFor(() => expect(names()).toEqual(['a.txt', 'b.txt']));
    expect(open).toHaveBeenCalledTimes(1);
    expect(fetched.count).toBe(0);
    expect(relist).not.toHaveBeenCalled();
});

test('a new version replaces the file’s row rather than adding one', async () => {
    const { client, names, stop } = folder();
    stops.push(stop);
    const land = createLanding({
        open: async (nodes) => opened(nodes),
        put: (parentId, rows, stands) => putListed(client, parentId, rows, { stands }),
        relist: async () => {},
    });
    land(view('a'), 'docs', always);
    await vi.waitFor(() => expect(names()).toEqual(['a.txt']));
    land(view('a', 2), 'docs', always);
    land(view('c'), 'docs', always);
    await vi.waitFor(() => expect(names()).toEqual(['a.txt', 'c.txt']));
});

test('rows that won’t open here are left to a listing asked for again', async () => {
    const { client, fetched, names, stop } = folder();
    stops.push(stop);
    const land = createLanding({
        open: async () => {
            throw new Error('Unlock your account first.');
        },
        put: (parentId, rows, stands) => putListed(client, parentId, rows, { stands }),
        relist: (parentId) => client.invalidateQueries({ queryKey: ['drive', 'folder', parentId] }),
    });
    land(view('a'), 'docs', always);
    await vi.waitFor(() => expect(fetched.count).toBe(1));
    expect(names()).toEqual([]);
});

test('rows that come back unopened (an unreadable item) are left to a listing, not drawn', async () => {
    const { client, fetched, names, stop } = folder();
    stops.push(stop);
    const landed = vi.fn();
    const land = createLanding({
        open: async (nodes) =>
            opened(nodes).map((row) => ({ ...row, openError: 'Couldn’t open this item.' })),
        put: (parentId, rows, stands) => putListed(client, parentId, rows, { stands }),
        relist: (parentId) => client.invalidateQueries({ queryKey: ['drive', 'folder', parentId] }),
        landed,
    });
    land(view('a'), 'docs', always);
    await vi.waitFor(() => expect(fetched.count).toBe(1));
    expect(names()).toEqual([]);
    expect(landed).not.toHaveBeenCalled();
});

test('a completion whose session ended while it waited or opened changes nothing, nor lists again', async () => {
    const { client, fetched, names, stop } = folder();
    stops.push(stop);
    let session = 0;
    const held = session;
    const stands = () => session === held;
    let opening!: () => void;
    const open = vi.fn(async (nodes: NodeView[]) => {
        await new Promise<void>((resolve) => (opening = resolve));
        return opened(nodes);
    });
    const relist = vi.fn(async () => {});
    const land = createLanding({
        open,
        put: (parentId, rows, live) => putListed(client, parentId, rows, { stands: live }),
        relist,
    });
    land(view('a'), 'docs', stands);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    // Locked and unlocked again while its row was opening: another session now.
    session++;
    opening();
    await vi.waitFor(() => expect(open).toHaveReturned());
    // What the landing does after the opening is all in this turn's microtasks.
    await new Promise((resolve) => setTimeout(resolve));
    expect(names()).toEqual([]);
    expect(relist).not.toHaveBeenCalled();
    expect(fetched.count).toBe(0);
});
