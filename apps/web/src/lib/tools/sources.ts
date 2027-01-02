import type { DriveNode } from '@hushos/drive/client';
import { fileNow } from '@/lib/drive/drive';
import { maybeBeforeSave } from '@/lib/drive/saved-here';
import { downloads } from '@/lib/drive/transfers/downloads';
import type { RangeReader } from './ranges';

/*
 * A Drive file as a tool's source: the download engine's reader in its tool mode (the file's
 * last chunk and its padding fetched once, at most four times the object fetched in all), two
 * chunks cached, each read's bytes freshly made so they move to the worker without a copy.
 * The run closes it when it ends, which drops its chunks and its key in the crypto worker; a
 * tail already asked for brings its padding first (the reader's close waits for it), so a run
 * cancelled after reading an archive's directory never shows the store where the file ends.
 */
export function driveSource(node: DriveNode): RangeReader {
    // A row from before a save made here names what the save replaced. It may also be newer than
    // that, somebody else's since: the look says which, for the next try.
    if (maybeBeforeSave(node)) {
        void fileNow(node).catch(() => {});
        throw new Error(`“${node.name}” was just saved. Try again in a moment.`);
    }
    const reader = downloads.openReader(node, 2, { tool: true, asked: true });
    return {
        size: reader.size,
        fresh: true,
        read: (offset, length) => reader.read(offset, length),
        close: () => reader.close(),
    };
}
