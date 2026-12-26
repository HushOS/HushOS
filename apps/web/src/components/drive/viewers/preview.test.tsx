import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import type * as Previews from '@/lib/viewers/previews';

/* What each read of the file answers, by the key epoch of the row it is read from. */
const reads = vi.hoisted(() => ({ byEpoch: new Map<number, () => Promise<Uint8Array>>() }));
vi.mock('@/lib/viewers/previews', async (original) => ({
    ...(await original<typeof Previews>()),
    openReader: (node: DriveNode) => ({
        size: 12,
        read: reads.byEpoch.get(node.keyEpoch)!,
        close: async () => {},
    }),
}));
/* pdf.js as far as the viewer asks: a document of no pages, from whatever bytes it is given. */
vi.mock('pdfjs-dist', () => ({
    GlobalWorkerOptions: {},
    PDFDataRangeTransport: class {},
    getDocument: () => ({
        promise: Promise.resolve({
            numPages: 0,
            getPage: async () => ({ getViewport: () => ({ width: 100, height: 140 }) }),
        }),
        destroy: async () => {},
    }),
}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }));
vi.mock('@/lib/viewers/pdf-assets', () => ({
    pdfAssetsReady: async () => {},
    pdfAssetOptions: () => ({}),
}));
/* The text editor as far as the viewer knows it: it says when it has changes, and which file it writes. */
vi.mock('./text-editor', () => ({
    TextEditor: (editor: {
        ended: boolean;
        onDirty: (dirty: boolean) => void;
        onTarget: (file: DriveNode) => void;
    }) => (
        <>
            <textarea aria-label="Text" onChange={() => editor.onDirty(true)} />
            <button onClick={() => editor.onTarget(copy(crypto.randomUUID()))}>
                {editor.ended ? 'Save to My files' : 'Save'}
            </button>
        </>
    ),
}));
const copy = (id: string) => ({ ...row('notes.txt', 'text/plain', 1), id, workspaceId: 'mine' });
const { Preview, PreviewBody } = await import('./preview');

let nth = 0;
beforeEach(() => {
    nth++;
    URL.createObjectURL = () => 'blob:shown';
    URL.revokeObjectURL = () => {};
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
});
const row = (name: string, mime: string, keyEpoch: number) =>
    ({
        id: `file-${nth}`,
        workspaceId: 'ws',
        kind: 'file',
        keyEpoch,
        name,
        metadata: { name, mime, size: 12, modified: null },
        content: { plaintextSize: 12, thumbnailBytes: 0 },
        // Its own for each test: what was read is remembered by it.
        currentVersion: { id: `version-${nth}`, contentSuite: 3, plaintextSize: null },
    }) as unknown as DriveNode;

/*
 * A file that couldn't be read is read again once its row has another key. What it said meanwhile has
 * to go when it opens: a key change that ended left “can't be shown” over a file that had been read.
 */
test.each([
    ['a text file', 'notes.txt', 'text/plain', () => screen.findByText('Lofoten,1899')],
    ['a table', 'trip.csv', 'text/csv', () => screen.findByRole('cell', { name: 'Lofoten' })],
    ['a recording', 'sea.mp3', 'audio/mpeg', () => vi.waitFor(() => player())],
    ['a PDF', 'trip.pdf', 'application/pdf', () => screen.findByText('0 pages')],
])('%s lets go of an old error once it opens', async (_, name, mime, shown) => {
    reads.byEpoch.set(1, () => Promise.reject(new Error('It could not be opened.')));
    reads.byEpoch.set(2, async () => new TextEncoder().encode('Lofoten,1899'));
    let keyEpoch = 1;
    let drawn = () => {};
    const subscribe = (draw: () => void) => ((drawn = draw), () => {});
    function Viewer() {
        const epoch = useSyncExternalStore(subscribe, () => keyEpoch);
        return <PreviewBody node={row(name, mime, epoch)} onDownload={() => {}} />;
    }
    render(<Viewer />);
    expect(await screen.findByText(broken(name))).toBeTruthy();
    // As a listing brings it, not inside `act`: the old reader goes and the new one comes in one draw.
    keyEpoch = 2;
    drawn();
    expect(await shown()).toBeTruthy();
    expect(screen.queryByText(broken(name))).toBeNull();
});
/* What a file that couldn't be read says: a PDF in its own viewer's words. */
const broken = (name: string) =>
    name.endsWith('.pdf') ? 'This PDF can’t be shown' : 'This file can’t be shown';
function player() {
    const audio = document.querySelector('audio');
    if (!audio) throw new Error('Nothing plays.');
    return audio;
}

/*
 * The row under an open photo is of the pictures and videos alone. Fails if another file of the folder
 * takes a place in it, if one picture alone gets a row, or if there is one where the server has no Photos.
 */
test('the row under a photo has the folder’s pictures and videos, one alone has none, and none is there without Photos', async () => {
    const file = (id: string, mime: string) => ({ ...row(id, mime, 1), id });
    const [photo, note, video] = [
        file('a.jpg', 'image/jpeg'),
        file('b.txt', 'text/plain'),
        file('c.mp4', 'video/mp4'),
    ];
    const onChange = vi.fn();
    const viewer = (files: DriveNode[], current: DriveNode) => (
        <Preview files={files} current={current} onChange={onChange} onDownload={() => {}} />
    );
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const offer = (photos?: true) =>
        act(async () => {
            client.setQueryData(capabilitiesQueryOptions.queryKey, { photos } as never);
            // Whoever reads it is told a moment later.
            await new Promise((resolve) => setTimeout(resolve));
        });
    await offer(true);
    const { rerender } = render(viewer([photo, note, video], photo), {
        wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
    const slider = () => screen.queryByRole('slider', { name: 'Photos' });
    expect(slider()).toHaveAttribute('aria-valuetext', 'Photo, 1 of 2');
    fireEvent.change(slider()!, { target: { value: '2' } });
    expect(onChange).toHaveBeenCalledWith(video);
    await offer();
    expect(slider()).toBeNull();
    await offer(true);
    expect(slider()).not.toBeNull();
    rerender(viewer([photo, note, video], note));
    expect(slider()).toBeNull();
    rerender(viewer([photo, note], photo));
    expect(slider()).toBeNull();
});

/* The viewer where the server has Photos, its row 480 wide. */
function withRow() {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480);
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(capabilitiesQueryOptions.queryKey, { photos: true } as never);
    return ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
}
const named = (id: string, mime: string) => ({
    ...row(id, mime, 1),
    id,
    currentVersion: { ...row(id, mime, 1).currentVersion!, id: `${nth}-${id}` },
});

/* Fails if the row's pictures compete with the photo that was just opened, whatever was open before it. */
test('the small pictures wait for the photo that is open, not for one before it', () => {
    vi.useFakeTimers();
    try {
        reads.byEpoch.set(1, () => new Promise(() => {}));
        const files = [
            named('note.txt', 'text/plain'),
            named('a.jpg', 'image/jpeg'),
            named('b.jpg', 'image/jpeg'),
        ];
        const small = { use: () => null, want: vi.fn() };
        const viewer = (at: number | null) => (
            <Preview
                files={files}
                current={at === null ? null : files[at]!}
                small={small}
                onChange={() => {}}
                onDownload={() => {}}
            />
        );
        const { rerender } = render(viewer(0), { wrapper: withRow() });
        const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
        wait(30_000);
        // The last one is closed, and opened again.
        for (const photo of [1, 2, null, 2]) {
            small.want.mockClear();
            rerender(viewer(photo));
            if (photo === null) continue;
            wait(15_000);
            expect(small.want).not.toHaveBeenCalled();
            // It never came: they do, all the same.
            wait(6_000);
            wait(1_000);
            expect(small.want).toHaveBeenCalled();
        }
    } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
    }
});

/* Fails if a photo slid past is counted among those that can be opened, not among all. */
test('a photo slid past says which of all the photos it is', async () => {
    reads.byEpoch.set(1, () => new Promise(() => {}));
    const files = [named('a.jpg', 'image/jpeg'), named('c.jpg', 'image/jpeg')];
    render(
        <Preview
            files={files}
            current={files[0]!}
            place={{ at: 0, of: 3, all: [0, 2] }}
            onChange={() => {}}
            onDownload={() => {}}
        />,
        { wrapper: withRow() },
    );
    const slider = await screen.findByRole('slider', { name: 'Photos' });
    expect(screen.getByText(/1 of 3/)).toBeTruthy();
    const strip = slider.nextElementSibling!;
    fireEvent.pointerDown(strip, { button: 0, pointerType: 'pen' });
    strip.scrollLeft = 48;
    fireEvent.scroll(strip);
    expect(screen.getByText(/3 of 3/)).toBeTruthy();
    vi.restoreAllMocks();
});

/*
 * The folder of a file that is open here goes, as a family's does when somebody leaves it: nothing of it
 * stays in view, but what was typed is the person's to let go of.
 */
test.each([
    ['closes at once with nothing typed', false],
    ['stays while it has changes, until the person closes it', true],
])('an editor over a file that is no longer here %s', async (_, typed) => {
    reads.byEpoch.set(1, async () => new TextEncoder().encode('Lofoten'));
    const file = row('notes.txt', 'text/plain', 1);
    const onEnded = vi.fn();
    const onOpen = vi.fn();
    const viewer = (ended: boolean) => (
        <Preview
            files={ended ? [] : [file]}
            current={ended ? null : file}
            onChange={() => {}}
            onEnded={ended ? onEnded : undefined}
            onOpen={onOpen}
            onDownload={() => {}}
            editable={() => true}
        />
    );
    const client = new QueryClient();
    const { rerender } = render(viewer(false), {
        wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const text = await screen.findByRole('textbox', { name: 'Text' });
    if (typed) await userEvent.type(text, 'Reine');
    rerender(viewer(true));
    if (typed) {
        expect(onEnded).not.toHaveBeenCalled();
        // Its page takes no keys meanwhile.
        expect(onOpen.mock.calls).toEqual([[true]]);
        expect(text).toHaveValue('Reine');
        await userEvent.click(screen.getByRole('button', { name: 'Close preview' }));
        await userEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    }
    await vi.waitFor(() => expect(onEnded).toHaveBeenCalled());
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(onOpen.mock.calls).toEqual([[true], [false]]);
});

/*
 * Saved to the person's own files, the editor is on that copy: what became of the file it was opened from
 * says nothing about it, after another copy too. Fails if the button goes by the first file again.
 */
test.each([
    ['whose share ended', { onEnded: () => {} }],
    ['they may only read', { viewOnly: (node: DriveNode) => node.workspaceId === 'ws' }],
])('a file %s goes on in My files, copy after copy', async (_, state) => {
    reads.byEpoch.set(1, async () => new TextEncoder().encode('Lofoten'));
    const file = row('notes.txt', 'text/plain', 1);
    const viewer = (now: Partial<ComponentProps<typeof Preview>>) => (
        <Preview
            files={[file]}
            current={file}
            onChange={() => {}}
            onDownload={() => {}}
            editable={() => true}
            {...now}
        />
    );
    const client = new QueryClient();
    const { rerender } = render(viewer({}), {
        wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Text' }), 'Reine');
    rerender(viewer(state));
    await userEvent.click(screen.getByRole('button', { name: 'Save to My files' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save to My files' })).toBeNull();
});
