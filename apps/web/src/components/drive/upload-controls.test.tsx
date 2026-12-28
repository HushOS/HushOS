import type { DriveNode, FolderListing } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * Which folder files dropped or pasted on a page go into, while the person may already be on their way
 * to another: the page they left stands for a moment, and may take files itself. The hooks and the
 * address rule are the app's; the router, the browser's drag and the upload queue are stood in for.
 */
type Dropping = { source: { items: unknown[] }; location: object };
type Zone = {
    element: Element;
    canDrop: (event: Dropping) => boolean;
    onDrop: (event: Dropping) => void;
};
type Zoned = Zone & { onDragEnter: () => void };
const world = vi.hoisted(() => ({
    went: [] as string[],
    zones: new Set<unknown>(),
    monitors: new Set<unknown>(),
    pathname: '',
    watchers: new Set<() => void>(),
}));
vi.mock('@tanstack/react-router', () => {
    const history = {
        get location() {
            return { pathname: world.pathname };
        },
        subscribe: (watcher: () => void) => {
            world.watchers.add(watcher);
            return () => void world.watchers.delete(watcher);
        },
    };
    const router = { history };
    return { useRouter: () => router };
});
vi.mock('@atlaskit/pragmatic-drag-and-drop/external/adapter', () => {
    const kept = (into: Set<unknown>) => (entry: unknown) => {
        into.add(entry);
        return () => void into.delete(entry);
    };
    return {
        dropTargetForExternal: kept(world.zones),
        monitorForExternal: kept(world.monitors),
    };
});
vi.mock('@atlaskit/pragmatic-drag-and-drop/external/file', () => ({ containsFiles: () => true }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ rootId: 'top' }) }));
vi.mock('@/lib/drive/drive', () => ({
    driveError: (error: Error) => error.message,
    driveKeys: { all: ['drive'] },
    sharedQueryOptions: { queryKey: ['drive', 'shared'] },
}));
vi.mock('@/lib/drive/transfers/dropped-files', () => ({
    collectDroppedFiles: async () => ({ files: [{}], folders: [] }),
    namePastedImages: (pasted: unknown) => pasted,
}));
vi.mock('@/lib/drive/transfers/uploads', () => ({
    enqueueDropped: async (_: unknown, folder: DriveNode) =>
        void world.went.push(`at once: ${folder.id}`),
    enqueueOnceReady: async (_: unknown, place: { folderId: string; family: boolean }) =>
        void world.went.push(`${place.family ? 'family' : 'own'}, once ready: ${place.folderId}`),
}));
const { DropNotice, useDropZone, usePasteUpload } = await import('./upload-controls');

const node = (id: string, name: string) => ({ id, name }) as DriveNode;
// Laid out, as far as the paste asks: jsdom gives nothing a box.
Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
let queryClient: QueryClient;
beforeEach(() => {
    queryClient = new QueryClient();
    world.went = [];
});

function Page({ id, ready = true }: { id: string; ready?: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    const page = {
        folderId: id,
        title: `The ${id}`,
        folder: ready ? node(id, id) : undefined,
        known: [],
        waiting: ready ? undefined : { folderId: id, family: true, workspaceId: 'ws' },
    };
    const over = useDropZone(ref, page);
    usePasteUpload(ref, page, true);
    return <div ref={ref}>{over && <DropNotice {...over} />}</div>;
}
const shown = (page: React.ReactNode) => (
    <QueryClientProvider client={queryClient}>{page}</QueryClientProvider>
);
const go = (pathname: string) =>
    act(() => {
        world.pathname = pathname;
        for (const watcher of world.watchers) watcher();
    });
const zone = () => [...world.zones][0] as Zoned;
const letGoOver = (target: Zone, over = [target]): Dropping => ({
    source: { items: [] },
    location: { current: { dropTargets: over.map(({ element }) => ({ element })) } },
});
/* A drop as the browser and the drag library deliver it: only where the page says it may. */
async function drop() {
    const event = letGoOver(zone());
    if (zone().canDrop(event)) await act(async () => zone().onDrop(event));
}
async function paste() {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { items: [{ kind: 'file' }] } });
    await act(async () => void document.body.dispatchEvent(event));
}

test('files go into the page’s folder while the address is its own', async () => {
    go('/app/drive/f/photos');
    render(shown(<Page id="photos" />));
    await drop();
    await paste();
    expect(world.went).toEqual(['at once: photos', 'at once: photos']);
});

test('once the person is on their way to another folder they go there, never into the one left', async () => {
    go('/app/drive/f/photos');
    render(shown(<Page id="photos" />));
    // The drag began over the folder they then leave.
    act(() => zone().onDragEnter());
    go('/app/family/folders/receipts');
    await drop();
    await paste();
    go('/app/drive/f/taxes/');
    await paste();
    for (const mine of ['/app', '/app/recent', '/app/drive']) {
        go(mine);
        await paste();
    }
    expect(world.went).toEqual([
        'family, once ready: receipts',
        'family, once ready: receipts',
        'own, once ready: taxes',
        'own, once ready: top',
        'own, once ready: top',
        'own, once ready: top',
    ]);
});

test('on their way to a page that is no folder’s, nothing is taken', async () => {
    go('/app/drive/f/photos');
    render(shown(<Page id="photos" />));
    for (const other of ['/app/settings', '/app/family/folders', '/app/shared']) {
        go(other);
        await drop();
        await paste();
    }
    expect(world.went).toEqual([]);
});

test('files wait for a folder that isn’t ready, and for the one gone back to', async () => {
    go('/app/family/folders/receipts');
    render(shown(<Page id="receipts" ready={false} />));
    go('/app/drive');
    go('/app/family/folders/receipts');
    await drop();
    expect(world.went).toEqual(['family, once ready: receipts']);
});

test('let go just as the next page took the last one’s place, they go into the next', async () => {
    go('/app/drive/f/photos');
    const { rerender } = render(shown(<Page key="photos" id="photos" />));
    const left = zone();
    go('/app/drive/f/taxes');
    rerender(shown(<Page key="taxes" id="taxes" />));
    // The library still names the page that is gone, and tells its monitors alone.
    for (const monitor of world.monitors)
        await act(async () => (monitor as Zone).onDrop(letGoOver(left)));
    expect(world.went).toEqual(['at once: taxes']);
    // Told of a drop the page itself took, they add nothing to it.
    for (const monitor of world.monitors)
        await act(async () => (monitor as Zone).onDrop(letGoOver(zone())));
    expect(world.went).toHaveLength(1);
});

test('one drop goes up once, though the page that is gone still hears of it beside the next', async () => {
    go('/app/drive/f/photos');
    render(shown(<Page id="photos" />));
    const left = zone();
    // Out of the document, and not yet let go of by React.
    Object.defineProperty(left.element, 'isConnected', { value: false });
    go('/app/drive/f/taxes');
    const event = letGoOver(left);
    await act(async () => {
        left.onDrop(event);
        for (const monitor of world.monitors) (monitor as Zone).onDrop(event);
    });
    expect(world.went).toEqual(['own, once ready: taxes']);
    // The next drop is another.
    await act(async () => left.onDrop(letGoOver(left)));
    expect(world.went).toHaveLength(2);
});

test('the notice goes at once where files would go nowhere', () => {
    go('/app/drive/f/photos');
    render(shown(<Page id="photos" />));
    act(() => zone().onDragEnter());
    expect(screen.queryByText(/^Drop to add/)).not.toBeNull();
    go('/app/settings');
    expect(screen.queryByText(/^Drop to add/)).toBeNull();
    go('/app/drive/f/photos');
    expect(screen.queryByText(/^Drop to add/)).not.toBeNull();
});

test('the notice names the folder they would go into, or none while its name isn’t known', () => {
    queryClient.setQueryData(['drive', 'folder', 'photos'], {
        folder: node('photos', 'Photos'),
        ancestors: [node('house', 'House')],
        children: [node('receipts', 'Receipts')],
    } as unknown as FolderListing);
    go('/app/drive/f/photos');
    render(shown(<Page id="photos" />));
    act(() => zone().onDragEnter());
    const said = () => screen.getByText(/^Drop to add/).textContent;
    expect(said()).toBe('Drop to add to “The photos”');
    go('/app/family/folders/receipts');
    expect(said()).toBe('Drop to add to “Receipts”');
    go('/app/drive/f/house');
    expect(said()).toBe('Drop to add to “House”');
    go('/app/drive');
    expect(said()).toBe('Drop to add to “My files”');
    go('/app/drive/f/somewhere');
    expect(said()).toBe('Drop to add here');
});
