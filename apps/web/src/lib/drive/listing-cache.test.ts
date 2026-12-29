import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import {
    folderKey,
    forgetConfirmed,
    listingAsked,
    putListed,
    readBeside,
    withConfirmed,
} from './listing-cache';

/*
 * A write's rows go into the folder's listing from its answer, beside the reads of the folder
 * already on their way, never in place of them: a read lands as asked (a drop's check of where it
 * is going, a refresh after a rename), and takes in the rows it can't have known. A row is only
 * ever replaced by a later one of the same item.
 */
type Listing = Awaited<ReturnType<DriveClient['listFolder']>>;
const node = (id: string, changeSeq: number | null, name = id) =>
    ({ id, name, changeSeq, kind: 'file', parentId: 'docs' }) as DriveNode;
const listing = (children: DriveNode[], name = 'Docs'): Listing =>
    ({ folder: { id: 'docs', name }, ancestors: [], children }) as unknown as Listing;

/*
 * The folder's page, its listing read through `withConfirmed` as every folder read is. Each read
 * waits until it is answered with `answer`; `reads` counts them.
 */
function folder(held?: Listing) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const reads: ((listing: Listing) => void)[] = [];
    client.setQueryDefaults(folderKey('docs'), {
        queryFn: async () => {
            const asked = listingAsked();
            const answered = await new Promise<Listing>((resolve) => reads.push(resolve));
            return withConfirmed('docs', asked, answered);
        },
        staleTime: Infinity,
    });
    if (held) client.setQueryData(folderKey('docs'), held);
    const page = new QueryObserver(client, { queryKey: folderKey('docs') });
    const stop = page.subscribe(() => {});
    stops.push(stop);
    const names = () =>
        (client.getQueryData<Listing>(folderKey('docs'))?.children ?? []).map((c) => c.name);
    return { client, reads, names };
}
let stops: (() => void)[] = [];
afterEach(() => {
    for (const stop of stops) stop();
    stops = [];
});

test('a read on its way when a write lands is not called off: it answers as asked, with the row', async () => {
    const { client, reads, names } = folder(listing([node('a', 1)]));
    // A drop checking where it is going, asked before the upload was answered.
    const checking = client.fetchQuery({ queryKey: folderKey('docs'), staleTime: 0 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await putListed(client, 'docs', [node('new', 7)]);
    expect(names()).toEqual(['a', 'new']);
    // The folder was renamed meanwhile: the check sees that, not the listing held before.
    reads[0]!(listing([node('a', 1)], 'Renamed'));
    const seen = (await checking) as Listing;
    expect(seen.folder.name).toBe('Renamed');
    expect(seen.children.map((c) => c.id)).toEqual(['a', 'new']);
    expect(names()).toEqual(['a', 'new']);
});

test('with only the first listing on its way, the row goes in with it and the pending one waits for it', async () => {
    const { client, reads, names } = folder();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    const swap = vi.fn();
    const putting = putListed(client, 'docs', [node('new', 7)], { swap });
    await Promise.resolve();
    expect(swap).not.toHaveBeenCalled();
    // Read before the write was answered: it doesn't know the new file.
    reads[0]!(listing([node('a', 1)]));
    await putting;
    expect(swap).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['a', 'new']);
    expect(reads).toHaveLength(1);
});

test('a row is never replaced by an earlier one of the same item', async () => {
    const { client, names } = folder(listing([node('a', 9, 'renamed since')]));
    await putListed(client, 'docs', [node('a', 5, 'as uploaded')]);
    expect(names()).toEqual(['renamed since']);
    await putListed(client, 'docs', [node('a', 12, 'later still')]);
    expect(names()).toEqual(['later still']);
});

test('when which is later can’t be told, the listing’s row stands and the folder is listed again', async () => {
    const { client, reads, names } = folder(listing([node('a', null, 'listed')]));
    await putListed(client, 'docs', [node('a', 4, 'answered')]);
    expect(names()).toEqual(['listed']);
    await vi.waitFor(() => expect(reads).toHaveLength(1));
});

test('a read asked before keeps the write’s row; one asked after says for itself', async () => {
    const before = listingAsked();
    const { client, reads } = folder(listing([]));
    // A read of the folder is on its way as the write is answered.
    void client.fetchQuery({ queryKey: folderKey('docs'), staleTime: 0 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await putListed(client, 'docs', [node('new', 7)]);
    // Asked before, answered after, without it (or with an earlier copy of it): the row is kept.
    expect(withConfirmed('docs', before, listing([])).children.map((c) => c.id)).toEqual(['new']);
    expect(
        withConfirmed('docs', before, listing([node('new', 3, 'older')])).children.map(
            (c) => c.name,
        ),
    ).toEqual(['new']);
    // Asked after: the file was moved away since, and it isn't brought back.
    const after = listingAsked();
    expect(withConfirmed('docs', after, listing([])).children).toEqual([]);
    expect(withConfirmed('docs', before, listing([])).children).toEqual([]);
});

test('a read of its own beside the page’s takes nothing from it', async () => {
    const { client, reads, names } = folder(listing([]));
    const paging = client.fetchQuery({ queryKey: folderKey('docs'), staleTime: 0 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await putListed(client, 'docs', [node('new', 7)]);
    // A drop's own look at the folder, asked after the row was written.
    const seen = await readBeside('docs', async () => listing([node('new', 7)]));
    expect(seen.children).toHaveLength(1);
    // The page's, on its way since before the row, still has it to take in.
    reads[0]!(listing([]));
    await paging;
    expect(names()).toEqual(['new']);
});

test('a read beside the page’s takes in what is written while it is out, whatever the page reads', async () => {
    const { client, reads } = folder(listing([]));
    const ids = (listed: Listing) => listed.children.map((c) => c.id);
    let answer!: (listing: Listing) => void;
    const beside = readBeside('docs', () => new Promise((resolve) => (answer = resolve)));
    // A folder made here meanwhile, with no read of the page's on its way.
    await putListed(client, 'docs', [node('made', 7)]);
    // The page's own comes and goes, asked after it.
    const paging = client.fetchQuery({ queryKey: folderKey('docs'), staleTime: 0 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    reads[0]!(listing([node('made', 7)]));
    await paging;
    // Read before the folder was made: without its row, it would be made a second time.
    answer(listing([]));
    expect(ids(await beside)).toEqual(['made']);
    // Nobody is left who may not know it: held no longer.
    expect(ids(withConfirmed('docs', 0, listing([])))).toEqual([]);
});

test('a read beside the page’s, failed or landed, leaves the page’s the rows it needs', async () => {
    const { client, reads, names } = folder(listing([]));
    const paging = client.fetchQuery({ queryKey: folderKey('docs'), staleTime: 0 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    let fail!: (error: Error) => void;
    const beside = readBeside('docs', () => new Promise((_, reject) => (fail = reject)));
    await putListed(client, 'docs', [node('new', 7)]);
    fail(new Error('No answer'));
    await expect(beside).rejects.toThrow('No answer');
    reads[0]!(listing([]));
    await paging;
    expect(names()).toEqual(['new']);
    expect(withConfirmed('docs', 0, listing([])).children).toEqual([]);
});

test('rows are held only while a read that may predate them is on its way', async () => {
    // A folder nobody lists (one a dropped tree made), and one listed with nothing on its way.
    const idle = folder(listing([]));
    await putListed(idle.client, 'docs', [node('new', 7)]);
    await putListed(idle.client, 'unread', [node('deep', 7)]);
    expect(withConfirmed('docs', 0, listing([])).children).toEqual([]);
    expect(withConfirmed('unread', 0, listing([])).children).toEqual([]);
    // With a read on its way they are held, and let go once it has landed.
    void idle.client.fetchQuery({ queryKey: folderKey('docs'), staleTime: 0 });
    await vi.waitFor(() => expect(idle.reads).toHaveLength(1));
    await putListed(idle.client, 'docs', [node('new', 7)]);
    expect(withConfirmed('docs', 0, listing([])).children).toHaveLength(1);
    idle.reads[0]!(listing([]));
    await vi.waitFor(() =>
        expect(idle.client.getQueryState(folderKey('docs'))?.fetchStatus).toBe('idle'),
    );
    expect(withConfirmed('docs', 0, listing([])).children).toEqual([]);
});

test('a lock or a sign-out lets every held row go, read on its way or not', async () => {
    const { client, reads } = folder(listing([]));
    void client.fetchQuery({ queryKey: folderKey('docs'), staleTime: 0 });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await putListed(client, 'docs', [node('new', 7)]);
    forgetConfirmed();
    expect(withConfirmed('docs', 0, listing([])).children).toEqual([]);
});

test('a listing that was due to be read again still is once the rows are in, and as fresh as it was', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(folderKey('docs'), listing([node('a', 1)]), { updatedAt: 1_000 });
    // Left while something else changed it: nobody shows it, so it waits to be read again.
    await client.invalidateQueries({ queryKey: folderKey('docs') });
    await putListed(client, 'docs', [node('new', 7)]);
    const state = client.getQueryState<Listing>(folderKey('docs'))!;
    expect(state.data!.children.map((c) => c.id)).toEqual(['a', 'new']);
    expect(state.isInvalidated).toBe(true);
    expect(state.dataUpdatedAt).toBe(1_000);
});

test('a write waiting for the first listing goes on when the listing is removed (a sign-out)', async () => {
    const { client, reads } = folder();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    const swap = vi.fn();
    const putting = putListed(client, 'docs', [node('new', 7)], { swap });
    client.clear();
    await putting;
    expect(swap).toHaveBeenCalledTimes(1);
});

test('a write answered after its session ended changes nothing, and the pending row still goes', async () => {
    const { client, names } = folder(listing([node('a', 1)]));
    const swap = vi.fn();
    await putListed(client, 'docs', [node('new', 7)], { swap, stands: () => false });
    expect(names()).toEqual(['a']);
    expect(swap).toHaveBeenCalledTimes(1);
    expect(withConfirmed('docs', 0, listing([])).children).toEqual([]);
});
