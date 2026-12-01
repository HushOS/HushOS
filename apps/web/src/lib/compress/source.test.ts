import { expect, it } from 'vitest';
import { memoryReader, type RangeReader } from '@/lib/tools/ranges';
import { selectionSource } from './source';

/*
 * The selection's files as one source: each file's reader opened when its bytes are asked for and
 * closed when another's are, one open at a time, each file opened at most twice (a pass each), so a
 * worker taken over can't make the page fetch the selection over and over.
 */

function files(...sizes: number[]) {
    const opened: number[] = [];
    const closed: number[] = [];
    const list = sizes.map((size, index) => ({
        size,
        open: (): RangeReader => {
            opened.push(index);
            const reader = memoryReader(new Uint8Array(size).fill(index + 1));
            return { ...reader, close: () => void closed.push(index) };
        },
    }));
    return { list, opened, closed };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it('reads each file at its offset, opening one reader at a time', async () => {
    const { list, opened, closed } = files(3, 0, 5);
    const source = selectionSource(list);
    expect(source.size).toBe(8);
    expect([...(await source.read(0, 3))]).toEqual([1, 1, 1]);
    // The empty file in between is never opened.
    expect([...(await source.read(3, 5))]).toEqual([3, 3, 3, 3, 3]);
    await settle();
    expect(opened).toEqual([0, 2]);
    expect(closed).toEqual([0]);
    void source.close?.();
    await settle();
    expect(closed).toEqual([0, 2]);
});

it('opens each file at most twice, a pass each', async () => {
    const { list } = files(4, 4);
    const source = selectionSource(list);
    await source.read(0, 4);
    await source.read(4, 4);
    await source.read(0, 4);
    await source.read(4, 4);
    await expect(source.read(0, 4)).rejects.toThrow(/more times than a tool needs/);
});

it('refuses a read across two files and a reader of another size', async () => {
    const { list } = files(4, 4);
    const source = selectionSource(list);
    await expect(source.read(2, 4)).rejects.toThrow(/crossed two files/);
    const other = selectionSource([{ size: 4, open: () => memoryReader(new Uint8Array(5)) }]);
    await expect(other.read(0, 4)).rejects.toThrow(/changed/);
});
