import { serveTool, ToolError } from '@/lib/tools/worker';
import { measure, write, type FileRead } from './engine';
import { CompressRefused } from './format';
import { SIZES, ZIP, type CompressInput, type Sizes } from './protocol';

/*
 * Compress's worker (docs/file-tools-design.md, feature (f)): a tools worker, so it runs under a
 * policy that names no source and is bundled as one file. It reads the selection's files only
 * through the page, each at its offset in the run's one source, deflates through the browser's
 * CompressionStream('deflate-raw'), and hands back what it measured, then the zip a piece at a time
 * (engine.ts). The page takes the next piece only when it has room for it.
 */

const utf8 = new TextEncoder();

serveTool<CompressInput, { entries: number }>(async (input, context) => {
    const source = context.sources[0];
    if (!source || context.sources.length !== 1) throw new ToolError('damaged');
    const { entries } = input;
    // Each file's offset in the source: the files one after another, in the plan's order.
    const offsets: number[] = [];
    let at = 0;
    for (const entry of entries) {
        offsets.push(at);
        if (!entry.folder) at += entry.size;
    }
    if (at !== source.size) throw new ToolError('changed');
    const readOf =
        (index: number): FileRead =>
        (offset, length) =>
            source.read(offsets[index]! + offset, length);
    // Progress for the watchdog while a large file is read, at most once a second.
    let last = 0;
    const moved = () => {
        const now = Date.now();
        if (now - last < 1_000) return;
        last = now;
        context.progress(-1, null);
    };
    try {
        const measuring = await measure(entries, readOf, {
            keepBytes: input.keepBytes,
            progress: (done, of) => context.progress(done, of),
            moved,
        });
        const sizes: Sizes = {
            stored: measuring.measured.map((each) => each.stored),
            packed: measuring.measured.map((each) => each.packed),
        };
        await context.produce(SIZES, utf8.encode(JSON.stringify(sizes)), 'application/json');
        await write(entries, measuring, readOf, (piece) => context.produce(ZIP, piece), {
            pieceBytes: input.pieceBytes,
            moved,
        });
        source.close?.();
        return { entries: entries.length };
    } catch (error) {
        throw new ToolError(error instanceof CompressRefused ? error.code : 'damaged');
    }
});
