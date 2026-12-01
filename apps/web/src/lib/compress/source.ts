import type { RangeReader } from '@/lib/tools/ranges';

/*
 * The selection's files as one source for Compress's worker: each file at its offset, one after
 * another in the plan's order, so the run has one port however many files it reads (a run's sources
 * are ports made when it starts, and 10,000 would be 10,000 readers). A file's reader (the download
 * engine's in its tool mode: its last chunk and padding fetched once, at most four times the object)
 * is opened when its first byte is asked for and closed when another file's is, so one is open at a
 * time. The worker reads each file at most twice, once a pass: a third opening fails the read, so a
 * worker taken over can't make the page fetch the selection over and over. A reader whose size isn't
 * the plan's fails the read.
 */

export type SelectionFile = { size: number; open: () => RangeReader };

export const OPENS_PER_FILE = 2;

export function selectionSource(files: readonly SelectionFile[]): RangeReader {
    const starts: number[] = [];
    let size = 0;
    for (const file of files) {
        starts.push(size);
        size += file.size;
    }
    const opened = Array.from({ length: files.length }, () => 0);
    let current: { index: number; reader: RangeReader } | null = null;
    let closed = false;
    const shut = (reader: RangeReader) =>
        void Promise.resolve()
            .then(() => reader.close?.())
            .catch(() => {});
    /* The file holding `offset`: the last whose start is at or before it, past the empty ones. */
    function fileAt(offset: number) {
        let low = 0;
        let high = files.length - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (starts[middle]! <= offset) low = middle;
            else high = middle - 1;
        }
        while (low < files.length - 1 && files[low]!.size === 0) low++;
        return low;
    }
    return {
        size,
        fresh: true,
        async read(offset, length) {
            if (closed) throw new Error('The source was closed.');
            const end = Math.min(size, offset + length);
            if (offset < 0 || end <= offset) return new Uint8Array(0);
            const index = fileAt(offset);
            const file = files[index]!;
            // Within one file: the worker reads each on its own.
            if (end > starts[index]! + file.size) throw new Error('A read crossed two files.');
            if (current?.index !== index) {
                if (opened[index]! >= OPENS_PER_FILE)
                    throw new Error('This file was read more times than a tool needs.');
                if (current) shut(current.reader);
                opened[index]!++;
                current = { index, reader: file.open() };
                if (current.reader.size !== file.size) throw new Error('This file changed.');
            }
            return current.reader.read(offset - starts[index]!, end - offset);
        },
        close() {
            closed = true;
            if (current) shut(current.reader);
            current = null;
        },
    };
}
