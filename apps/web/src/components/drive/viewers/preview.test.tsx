import type { DriveNode } from '@hushos/drive/client';
import { render, screen } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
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
const { PreviewBody } = await import('./preview');

let nth = 0;
beforeEach(() => {
    nth++;
    URL.createObjectURL = () => 'blob:shown';
    URL.revokeObjectURL = () => {};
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
    expect(await screen.findByText('This file can’t be shown')).toBeTruthy();
    // As a listing brings it, not inside `act`: the old reader goes and the new one comes in one draw.
    keyEpoch = 2;
    drawn();
    expect(await shown()).toBeTruthy();
    expect(screen.queryByText('This file can’t be shown')).toBeNull();
});
function player() {
    const audio = document.querySelector('audio');
    if (!audio) throw new Error('Nothing plays.');
    return audio;
}
