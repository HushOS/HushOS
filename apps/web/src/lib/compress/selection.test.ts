import type { DriveNode } from '@hushos/drive/client';
import { sourcesSignatureForms } from '@hushos/drive/trust';
import { expect, it } from 'vitest';
import { COMPRESS_LIMITS, CompressRefused } from './format';
import { Unreadable, walkSelection, type ListedPage } from './selection';

/*
 * The selection walked for Compress: each item after its folder, empty folders kept, the signature
 * drawn from everything read inside a folder, a file that can't be read refusing the run by its name,
 * a listing that names anything but the folder's own children refused, and the caps and a closed
 * dialog stopping the walk between pages.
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

/* A server's listing: each folder's children, filed under it as the server files them, in one page. */
function listing(children: (folder: DriveNode) => DriveNode[]) {
    return (folder: DriveNode): AsyncIterable<ListedPage> =>
        (async function* () {
            yield {
                folder,
                children: children(folder).map((child) =>
                    Object.assign(child, { parentId: folder.id }),
                ),
            };
        })();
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
    const walked = await walkSelection(
        [trip],
        listing((folder) => children.get(folder.id)!),
    );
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
    const walked = await walkSelection(
        [trip, clean],
        listing(() => [shaky]),
    );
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
    const error = await walkSelection(
        [trip],
        listing(() => [missing]),
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(Unreadable);
    expect((error as Unreadable).itemName).toBe('lost.pdf');
    const closed = node('closed.txt', 'file', { openError: 'nope' });
    await expect(
        walkSelection(
            [closed],
            listing(() => []),
        ),
    ).rejects.toBeInstanceOf(Unreadable);
});

it('stops listing once the folders pass the cap', async () => {
    let listed = 0;
    // Each folder holds two more: a tree that would never end.
    const walked = walkSelection(
        [node('root', 'folder')],
        listing(() => {
            listed++;
            return [node('x', 'folder'), node('y', 'folder')];
        }),
    );
    await expect(walked).rejects.toEqual(new CompressRefused('too-many-folders'));
    expect(listed).toBeLessThan(10_000);
});

it('stops listing once the dialog closes', async () => {
    const stop = new AbortController();
    let listed = 0;
    // Each folder holds nine more: the walk would list for a long while.
    const walked = walkSelection(
        [node('root', 'folder')],
        listing(() => {
            listed++;
            if (listed === 1) stop.abort();
            return Array.from({ length: 9 }, (_, i) => node(`f${i}`, 'folder'));
        }),
        stop.signal,
    );
    await expect(walked).rejects.toThrow();
    expect(listed).toBe(1);
});

/* A folder read in pages: `pages` of `each` children each, counting the pages asked for. */
function paged(
    pages: number,
    each: (page: number) => DriveNode[],
    onPage?: (page: number) => void,
) {
    const asked = { pages: 0 };
    const list = (folder: DriveNode): AsyncIterable<ListedPage> =>
        (async function* () {
            for (let page = 1; page <= pages; page++) {
                asked.pages++;
                onPage?.(page);
                yield {
                    folder,
                    children: each(page).map((child) =>
                        Object.assign(child, { parentId: folder.id }),
                    ),
                };
            }
        })();
    return { asked, list };
}

it('refuses a listing that names a row of another folder or workspace, or another folder', async () => {
    const trip = node('Trip', 'folder');
    const own = () => node('own.txt', 'file', { parentId: trip.id });
    // A readable row the server filed under another folder of the same drive.
    const elsewhere = node('payroll.xlsx', 'file', { parentId: 'another-folder' });
    // One of another workspace, under this folder's id.
    const otherDrive = node('theirs.txt', 'file', { workspaceId: 'w2' });
    for (const forged of [elsewhere, otherDrive]) {
        const pages = (folder: DriveNode): AsyncIterable<ListedPage> =>
            (async function* () {
                const stray = forged === otherDrive ? { ...forged, parentId: folder.id } : forged;
                yield { folder, children: [own(), stray as DriveNode] };
            })();
        await expect(walkSelection([trip], pages)).rejects.toEqual(
            new CompressRefused('listing-mismatch'),
        );
    }
    // A listing of another folder, though it names no row at all.
    const swapped = (): AsyncIterable<ListedPage> =>
        (async function* () {
            yield { folder: node('Other', 'folder'), children: [] };
        })();
    await expect(walkSelection([trip], swapped)).rejects.toEqual(
        new CompressRefused('listing-mismatch'),
    );
});

it('stops at the page that passes a cap, never asking for the pages after it', async () => {
    const { asked, list } = paged(5, () =>
        Array.from({ length: COMPRESS_LIMITS.files / 2 + 1 }, (_, i) => node(`f${i}.txt`, 'file')),
    );
    // The folder and its first 10,002 files pass 10,000 entries on the second page.
    await expect(walkSelection([node('Big', 'folder')], list)).rejects.toEqual(
        new CompressRefused('too-many-items'),
    );
    expect(asked.pages).toBe(2);
});

it('stops between pages of one folder once the dialog closes', async () => {
    const stop = new AbortController();
    const { asked, list } = paged(
        5,
        () => [node('a.txt', 'file')],
        (page) => page === 1 && stop.abort(),
    );
    await expect(walkSelection([node('Big', 'folder')], list, stop.signal)).rejects.toThrow();
    expect(asked.pages).toBe(1);
});

it('counts folders and files together against what our extraction opens', async () => {
    const half = COMPRESS_LIMITS.items / 2;
    const { list } = paged(1, () => [
        ...Array.from({ length: half }, (_, i) => node(`d${i}`, 'folder')),
        ...Array.from({ length: half }, (_, i) => node(`f${i}.txt`, 'file')),
    ]);
    // The selected folder and the 10,000 inside it: 10,001 entries.
    await expect(
        walkSelection([node('Top', 'folder')], (folder) =>
            folder.name === 'Top' ? list(folder) : listing(() => [])(folder),
        ),
    ).rejects.toEqual(new CompressRefused('too-many-items'));
});
