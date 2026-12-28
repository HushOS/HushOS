import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import type { CryptoRequests, CryptoResults } from '@hushos/crypto';
import { chunkCount, contentLength } from '@hushos/crypto/drive';
import type { DriveApi } from '@hushos/drive/api';
import type { DriveNode, Rpc } from '@hushos/drive/client';
import { createDownloadManager } from '@hushos/drive/downloads';
import { createReach } from '@hushos/drive/reach';
import { createSpaceRegistry, FOLDER_GONE } from '@/lib/drive/space-registry';

/*
 * Photo details over the download engine's real reader, its chunks from a stand-in crypto worker and
 * store: what the store sees of a photo read and let go of, a file whose reader can't even open, and one
 * whose family folder this person loses before it is read or after.
 */

const engine = vi.hoisted(() => ({
    downloads: null as null | { openReader: (...args: never[]) => unknown },
}));
vi.mock('@/lib/drive/transfers/downloads', () => ({
    downloads: {
        openReader: (...args: never[]) => engine.downloads!.openReader(...args),
    },
}));
const client = () => ({ close: () => {}, knows: () => false });
const spaces = createSpaceRegistry(client);
vi.mock('@/lib/drive/drive', () => ({
    driveError: (error: unknown) => (error instanceof Error ? error.message : 'Please try again.'),
    holdSpace: (workspaceId: string) => spaces.hold(workspaceId),
    onSpacesChanged: (watcher: () => void) => spaces.subscribe(watcher),
}));
const { PhotoDetails } = await import('./photo-details');

const CHUNK = 8 * 1024 * 1024;
const THUMBNAIL = 1000;

/* A PNG of `size` bytes: its picture in one chunk up to the last 12, its end in the file's last chunk. */
function png(size: number) {
    const word = (value: number) => [
        value >>> 24,
        (value >> 16) & 255,
        (value >> 8) & 255,
        value & 255,
    ];
    const kind = (text: string) => Array.from(text, (letter) => letter.charCodeAt(0));
    const header = [0x89, ...kind('PNG\r\n\x1a\n'), ...word(13), ...kind('IHDR')];
    const start = [...header, ...word(40), ...word(30), 8, 2, 0, 0, 0, ...word(0)];
    const pixels = size - start.length - 24;
    return {
        start: new Uint8Array([...start, ...word(pixels), ...kind('IDAT')]),
        end: new Uint8Array([...word(0), ...kind('IEND'), ...word(0)]),
    };
}

function photo(size: number): DriveNode {
    return {
        id: 'p',
        workspaceId: 'ws',
        name: 'p.png',
        currentVersion: { id: 'v-p', objectId: 'o-p', contentSuite: 3, plaintextSize: null },
        content: { plaintextSize: size, thumbnailBytes: THUMBNAIL },
    } as unknown as DriveNode;
}

/* The engine, and the chunks the store was asked for: the photo's own, and the padding after them. */
function drive(size: number, holdPadding: Promise<void>, holdPhoto?: Promise<void>) {
    const { start, end } = png(size);
    const total = chunkCount(contentLength(3, size, THUMBNAIL));
    const asked = new Set<number>();
    const rpc: Rpc = async <K extends keyof CryptoRequests>(
        operation: K,
        input: CryptoRequests[K],
    ): Promise<CryptoResults[K]> => {
        if (operation === 'driveDownloadOpen')
            return {
                chunkCount: total,
                plaintextSize: size,
                thumbnailBytes: THUMBNAIL,
            } as CryptoResults[K];
        if (operation !== 'driveDownloadChunk') return { closed: true } as CryptoResults[K];
        const { index } = input as CryptoRequests['driveDownloadChunk'];
        asked.add(index);
        const from = index * CHUNK;
        await holdPhoto;
        if (from >= size) await holdPadding;
        const plaintext = new Uint8Array(Math.max(0, Math.min(CHUNK, size - from)));
        if (index === 0) plaintext.set(start);
        if (from < size && from + plaintext.length === size)
            plaintext.set(end, plaintext.length - end.length);
        return { ok: true, index, plaintext } as CryptoResults[K];
    };
    const never = async () => {
        throw new Error('not here');
    };
    engine.downloads = createDownloadManager({
        reach: createReach({ ask: async () => true }),
        rpc,
        api: {
            downloadUrl: async () => ({
                url: 'https://store/o-p',
                urlExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            }),
        } as unknown as DriveApi,
        openSink: never,
        listFolder: never,
        ensureOpen: async () => {},
        // A tool's padding: fetched as it is, never opened.
        fetchCiphertext: async (_url: string, from: number, to: number) => {
            asked.add(Math.floor(from / CHUNK));
            await holdPadding;
            return { status: 206, length: to - from + 1 };
        },
    }) as unknown as typeof engine.downloads;
    return { asked, total };
}

/*
 * The photo's size is in the padding the store holds after it (the security page): a read that came to
 * its last part fetches all of that too, though the section is closed as soon as it has what it wants.
 */
test('a photo read to its end leaves no sign of where that is, closed at once or not', async () => {
    const size = 80 * CHUNK;
    const hold = Promise.withResolvers<void>();
    const { asked, total } = drive(size, hold.promise);
    const padding = Array.from({ length: total - 80 }, (_, index) => 80 + index);
    expect(padding.length).toBeGreaterThan(1);
    const view = render(<PhotoDetails node={photo(size)} />);
    expect(await screen.findByText('No other photo details.')).toBeTruthy();
    expect(screen.getByText('40 × 30')).toBeTruthy();
    view.unmount();
    hold.resolve();
    await waitFor(() => expect([...asked].sort((a, b) => a - b)).toEqual([0, 79, ...padding]));
});

/* A row whose version can't be opened keeps its name in the list, and its reader throws as it is made. */
test('a photo that can’t be opened says so, with Try again, and the rest of Info stays', async () => {
    let opened = 0;
    engine.downloads = {
        openReader: () => {
            opened++;
            throw new Error('This file can’t be opened here.');
        },
    };
    render(
        <>
            <p>The rest</p>
            <PhotoDetails node={photo(10)} />
        </>,
    );
    expect((await screen.findByRole('alert')).textContent).toContain(
        'This file can’t be opened here.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(opened).toBe(2));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('The rest')).toBeTruthy();
});

/*
 * A family's photo is its members' to see: whoever is taken out of it, or whose family this device stops
 * accepting, is shown nothing of one that was being read, nor goes on being shown one that was.
 */
const ended = {
    'the family is gone from here': () => spaces.prune('g', []),
    'the folder was opened anew': () => {
        spaces.forget('ws');
        family();
    },
    'its family isn’t accepted': () => {
        accepted = false;
        spaces.changed();
    },
};
/* What a share opened is shown under the share: its folder turning out to be a family's ends that. */
test('a shared photo goes once its folder is registered as a family’s', async () => {
    spaces.prune('g', []);
    const node = { ...photo(1000), workspaceId: 'ws-shared' };
    const register = () =>
        spaces.register('ws-shared', { groupId: 'g2', client: client(), refuseWrite: () => null });
    drive(1000, Promise.resolve());
    const shown = render(<PhotoDetails node={node} />);
    expect(await screen.findByText('40 × 30')).toBeTruthy();
    act(register);
    expect(screen.queryByText('40 × 30')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(FOLDER_GONE);
    shown.unmount();

    const hold = Promise.withResolvers<void>();
    const other = { ...photo(1000), workspaceId: 'ws-other' };
    const { asked } = drive(1000, Promise.resolve(), hold.promise);
    render(<PhotoDetails node={other} />);
    await waitFor(() => expect(asked.size).toBeGreaterThan(0));
    act(() =>
        spaces.register('ws-other', { groupId: 'g2', client: client(), refuseWrite: () => null }),
    );
    hold.resolve();
    expect((await screen.findByRole('alert')).textContent).toContain(FOLDER_GONE);
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(screen.queryByText('40 × 30')).toBeNull();
});

let accepted = true;
function family() {
    accepted = true;
    spaces.register('ws', {
        groupId: 'g',
        client: client(),
        refuseWrite: () => null,
        searchable: () => accepted,
    });
}
test.each(Object.entries(ended))('%s: nothing of a photo is shown', async (_, end) => {
    const hold = Promise.withResolvers<void>();
    family();
    const { asked } = drive(1000, Promise.resolve(), hold.promise);
    const reading = render(<PhotoDetails node={photo(1000)} />);
    await waitFor(() => expect(asked.size).toBeGreaterThan(0));
    act(end);
    hold.resolve();
    expect((await screen.findByRole('alert')).textContent).toContain(FOLDER_GONE);
    // Whatever the read still had to say has been said.
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(screen.queryByText('40 × 30')).toBeNull();
    reading.unmount();

    family();
    drive(1000, Promise.resolve());
    render(<PhotoDetails node={photo(1000)} />);
    expect(await screen.findByText('40 × 30')).toBeTruthy();
    act(() => spaces.changed());
    expect(screen.getByText('40 × 30')).toBeTruthy();
    act(end);
    expect(screen.queryByText('40 × 30')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(FOLDER_GONE);
});
