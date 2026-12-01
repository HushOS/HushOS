import type { DriveNode } from '@hushos/drive/client';
import { sourcesSignatureForms } from '@hushos/drive/trust';
import { QueryClient } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import * as drive from '@/lib/drive/drive';
import { CompressRefused } from './format';
import { Unreadable, walkSelection } from './selection';

/*
 * The selection walked for Compress: each item after its folder, empty folders kept, the signature
 * drawn from everything read inside a folder, a file that can't be read refusing the run by its name,
 * and the caps stopping the walk before it lists everything.
 */

let next = 0;
const verified = { metadata: 'verified', version: 'verified' };
function node(name: string, kind: 'file' | 'folder', extra: Partial<DriveNode> = {}): DriveNode {
    return {
        id: `n${next++}`,
        workspaceId: 'w1',
        parentId: 'top',
        kind,
        name,
        metadata: { name, mime: null, size: null, modified: '2024-06-01T10:00:00.000Z' },
        updatedAt: '2024-06-02T10:00:00.000Z',
        trashedAt: null,
        openError: null,
        currentVersion:
            kind === 'file' ? { id: `v${next}`, objectStatus: 'stored', plaintextSize: '4' } : null,
        content: kind === 'file' ? { plaintextSize: 4, thumbnailBytes: 0 } : null,
        integrity: verified,
        ...extra,
    } as unknown as DriveNode;
}

it('walks folders a level at a time, each item after its folder, empty folders kept', async () => {
    const trip = node('Trip', 'folder');
    const inner = node('inner', 'folder');
    const empty = node('empty', 'folder');
    const a = node('a.txt', 'file');
    const b = node('b.txt', 'file');
    const children = new Map<string, DriveNode[]>([
        [trip.id, [a, inner, empty]],
        [inner.id, [b]],
        [empty.id, []],
    ]);
    const walked = await walkSelection([trip], async (folder) => children.get(folder.id)!);
    expect(walked.plan.entries.map((entry) => entry.path)).toEqual([
        'Trip',
        'Trip/a.txt',
        'Trip/inner',
        'Trip/empty',
        'Trip/inner/b.txt',
    ]);
    expect(walked.plan.entries.map((entry) => entry.mtime)).toEqual(Array(5).fill(1_717_236_000));
    // The folder says what was read inside it.
    expect(walked.sources[0]!.within!.map((source) => (source.node as DriveNode).name)).toEqual([
        'a.txt',
        'inner',
        'empty',
    ]);
});

it('signs the zip as the weakest of everything inside, so one Unverified file makes it Unverified', async () => {
    const trip = node('Trip', 'folder');
    const shaky = node('shaky.txt', 'file', {
        integrity: { metadata: 'unverified', version: 'unverified' },
    } as unknown as Partial<DriveNode>);
    const clean = node('clean.txt', 'file');
    const walked = await walkSelection([trip, clean], async () => [shaky]);
    const all = sourcesSignatureForms(walked.sources);
    const cleanOnly = sourcesSignatureForms([{ node: clean, source: 'drive' }]);
    expect(all).not.toEqual(cleanOnly);
    expect(all).toEqual(sourcesSignatureForms([{ node: shaky, source: 'drive' }]));
});

it('refuses a file that can’t be read here by its name', async () => {
    const trip = node('Trip', 'folder');
    const missing = node('lost.pdf', 'file', {
        currentVersion: { id: 'v', objectStatus: 'missing', plaintextSize: '4' },
    } as unknown as Partial<DriveNode>);
    const error = await walkSelection([trip], async () => [missing]).catch((caught) => caught);
    expect(error).toBeInstanceOf(Unreadable);
    expect((error as Unreadable).itemName).toBe('lost.pdf');
    const closed = node('closed.txt', 'file', { openError: 'nope' });
    await expect(walkSelection([closed], async () => [])).rejects.toBeInstanceOf(Unreadable);
});

it('stops listing once the folders pass the cap', async () => {
    let listed = 0;
    // Each folder holds two more: a tree that would never end.
    const walked = walkSelection([node('root', 'folder')], async () => {
        listed++;
        return [node('x', 'folder'), node('y', 'folder')];
    });
    await expect(walked).rejects.toEqual(new CompressRefused('too-many-folders'));
    expect(listed).toBeLessThan(10_000);
});

it('stops listing once the dialog closes', async () => {
    const stop = new AbortController();
    let listed = 0;
    // Each folder holds nine more: the walk would list for a long while.
    const walked = walkSelection(
        [node('root', 'folder')],
        async () => {
            listed++;
            if (listed === 1) stop.abort();
            return Array.from({ length: 9 }, (_, i) => node(`f${i}`, 'folder'));
        },
        stop.signal,
    );
    await expect(walked).rejects.toThrow();
    expect(listed).toBe(1);
});

it('lists each folder from the server, never a listing cached moments ago', async () => {
    const { freshListing } = await import('./selection');
    const queryClient = new QueryClient();
    const folder = node('Trip', 'folder');
    let asked = 0;
    const answer = () => ({ folder, ancestors: [], children: [node(`n${++asked}.txt`, 'file')] });
    // A listing another screen just cached, fresh for 15 seconds by its own options.
    queryClient.setQueryData(['drive', 'folder', folder.id], answer());
    asked = 0;
    vi.spyOn(drive, 'folderQueryOptions').mockReturnValue({
        queryKey: ['drive', 'folder', folder.id],
        queryFn: async () => answer(),
        staleTime: 15_000,
    } as never);
    const children = await freshListing(queryClient)(folder);
    expect(asked).toBe(1);
    expect(children.map((child) => child.name)).toEqual(['n1.txt']);
});
