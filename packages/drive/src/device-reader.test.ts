import { describe, expect, test, vi } from 'vitest';
import type { NodeView } from './api';
import { createDeviceReader, type OpenDeviceNodes } from './device-reader';
import { PENDING } from './trust';

/*
 * A family folder drawn from the device before the server has said this person is still in the
 * family: its rows show and nothing more. What this keeps: no row acts or is judged, nothing damaged
 * is claimed, nothing is fetched, and a folder this device can't place shows nothing.
 */
const WS = 'ws';
const CHECKING = 'Still checking this family.';
const readerOf = (rows: NodeView[], open: OpenDeviceNodes) =>
    createDeviceReader(WS, rows, open, CHECKING);
const row = (id: string, parentId: string | null, patch: Partial<NodeView> = {}) =>
    ({
        id,
        workspaceId: WS,
        parentId,
        kind: 'file',
        keyEpoch: 1,
        parentKeyEpoch: 1,
        keyEnvelope: 'ke',
        metadataVersion: 1,
        metadataEnvelope: id,
        currentVersion: null,
        trashedAt: null,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
        envelopeSuite: 1,
        metadataSigner: null,
        metadataSignature: null,
        changeSeq: 4,
        ...patch,
    }) as NodeView;
const tree = [
    row('top', null, { kind: 'folder' }),
    row('trips', 'top', { kind: 'folder' }),
    row('rome.jpg', 'trips'),
    row('lease.pdf', 'top'),
    row('old', 'top', { kind: 'folder', trashedAt: 'then' }),
    row('gone.pdf', 'old'),
    row('stray', 'missing', { kind: 'folder' }),
];
/* The worker: a child opens only after its folder; `shut` never does. */
function worker(shut: string[] = []) {
    const opened = new Set([WS]);
    const asked: string[] = [];
    const open: OpenDeviceNodes = async (nodes) => ({
        nodes: nodes.map((node) => {
            asked.push(node.id);
            if (shut.includes(node.id) || !opened.has(node.parentId))
                return { id: node.id, error: 'This item could not be opened.' };
            opened.add(node.id);
            return {
                id: node.id,
                metadata: { name: node.metadataEnvelope, mime: null, size: null, modified: null },
                content: { plaintextSize: 10, thumbnailBytes: 900 },
            };
        }),
    });
    return { open, asked };
}
const names = (listing: ReturnType<ReturnType<typeof createDeviceReader>['localListing']>) =>
    listing?.children.map((node) => node.name).sort();

describe('a family folder read from the device', () => {
    test('lists the folder wanted, opening nothing else, and none of it settled or judged', async () => {
        const { open, asked } = worker();
        const reader = readerOf(tree, open);
        const heard = vi.fn();
        reader.subscribeCatalogue(heard);
        expect(reader.localListing('trips')).toBeNull();
        reader.want({ folder: 'trips' });
        await vi.waitFor(() => expect(names(reader.localListing('trips'))).toEqual(['rome.jpg']));
        expect(heard).toHaveBeenCalled();
        expect(asked).toEqual(['top', 'trips', 'rome.jpg']);
        const listing = reader.localListing('trips')!;
        expect(listing.ancestors.map((node) => node.name)).toEqual(['top']);
        expect(listing.children[0]!.integrity).toBe(PENDING);
        expect(reader.settledListing('trips')).toBeNull();
        expect(reader.rowSettled('rome.jpg')).toBe(false);
        // Its thumbnail would be fetched and opened with a key the server hasn't confirmed.
        expect(listing.children[0]!.content).toEqual({ plaintextSize: 10, thumbnailBytes: 0 });
    });

    test('an item that doesn’t open isn’t shown as damaged, and a folder that doesn’t shows nothing', async () => {
        const reader = readerOf(tree, worker(['lease.pdf', 'trips']).open);
        reader.want({ folder: 'top' });
        // The trashed folder isn't listed, as the server lists none.
        await vi.waitFor(() => expect(names(reader.localListing('top'))).toEqual([]));
        reader.want({ folder: 'trips' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(reader.localListing('trips')).toBeNull();
    });

    test('shows nothing in the Trash, or whose way to the top this device doesn’t hold', async () => {
        const { open } = worker();
        const reader = readerOf(tree, open);
        for (const id of ['old', 'stray', 'elsewhere']) reader.want({ folder: id });
        await new Promise((resolve) => setTimeout(resolve, 20));
        for (const id of ['old', 'stray', 'elsewhere']) expect(reader.localListing(id)).toBeNull();
    });

    test('the top folder is named without opening what is in it', async () => {
        const { open, asked } = worker();
        await expect(readerOf(tree, open).top()).resolves.toEqual({ id: 'top', name: 'top' });
        expect(asked).toEqual(['top']);
        await expect(readerOf(tree, worker(['top']).open).top()).resolves.toBeNull();
    });

    test('takes no write and asks the server nothing', async () => {
        const reader = readerOf(tree, worker().open);
        reader.want({ folder: 'top' });
        await vi.waitFor(() => expect(reader.localListing('top')).not.toBeNull());
        const { folder, children } = reader.localListing('top')!;
        const item = children.find((node) => node.id === 'lease.pdf')!;
        await expect(reader.rename(item, 'x')).rejects.toThrow(CHECKING);
        await expect(reader.move(item, folder)).rejects.toThrow(CHECKING);
        await expect(reader.listFolder('top')).rejects.toThrow();
        await expect(reader.trashMany(WS, ['lease.pdf'])).rejects.toThrow(CHECKING);
    });

    test('closed, it lists nothing, whatever was still opening', async () => {
        const { open } = worker();
        const reader = readerOf(tree, open);
        reader.want({ folder: 'top' });
        await vi.waitFor(() => expect(reader.localListing('top')).not.toBeNull());
        reader.want({ folder: 'trips' });
        reader.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(reader.localListing('top')).toBeNull();
        expect(reader.localListing('trips')).toBeNull();
        expect(reader.knows('lease.pdf')).toBe(false);
    });
});
