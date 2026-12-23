import { THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import { blankLocation } from '@/lib/images/blank-location';
import { cleanKind } from '@/lib/images/clean-plan';
import { imagesWorker } from '@/lib/images/images-worker';
import { ConvertLedger } from '@/lib/images/ledger';
import { CONVERT_MAX_PIXELS, convertedName, type ConvertFormat } from '@/lib/images/limits';
import { VIPS_MODULE, type ConvertInput, type ConvertSummary } from '@/lib/images/protocol';
import { vipsModule } from '@/lib/images/vips-module';
import { RESULT_MAX_BYTES } from '@/lib/tools/protocol';
import { memoryReader } from '@/lib/tools/ranges';
import { startToolRun, ToolCancelled, type ToolOutput } from '@/lib/tools/run';
import { renderThumbnail } from '@/lib/viewers/thumbnails';
import { locationWork, namesNoPlace } from './location';
import type { ReadyFile } from './sender';

/*
 * A chosen file made ready to send, on this device: its location left out where that is asked, and
 * its thumbnail. Loaded with the first file chosen. Null where a location would stay.
 */
export async function readyFile(
    file: File,
    { keepLocation, signal }: { keepLocation: boolean; signal: AbortSignal },
): Promise<ReadyFile | null> {
    if (!keepLocation) {
        let bytes: Uint8Array | undefined;
        const work = await locationWork(
            file,
            async () => (bytes = new Uint8Array(await file.arrayBuffer())),
        );
        if (work === 'ask') return null;
        if (work === 'leave-out') {
            // The same photo but for what told its location; only then another made of its pixels.
            const blanked = await blankLocation(bytes!);
            if (!blanked) return writtenAgain(file, bytes!, signal);
            return asItIs(file, new Blob([blanked as BlobPart], { type: file.type }), signal);
        }
    }
    return asItIs(file, file, signal);
}

async function asItIs(file: File, bytes: Blob, signal: AbortSignal): Promise<ReadyFile> {
    signal.throwIfAborted();
    const mime = file.type || null;
    const made = await renderThumbnail(file, mime).catch(() => null);
    return {
        ...aboutOf(file),
        name: file.name,
        mime,
        size: bytes.size,
        bytes,
        thumbnail: made?.picture ? new Uint8Array(await made.picture.arrayBuffer()) : null,
    };
}

const aboutOf = (file: File) => ({
    modified: file.lastModified ? new Date(file.lastModified).toISOString() : null,
});

/* The photo written again with nothing but its colours, as sharing one without its details does (clean-copy.ts). */
async function writtenAgain(
    file: File,
    bytes: Uint8Array,
    signal: AbortSignal,
): Promise<ReadyFile | null> {
    const kind = cleanKind(file.name, file.type);
    if (!kind) return null;
    const format: ConvertFormat = kind === 'heic' ? 'jpeg' : kind;
    // Its own failure is the line's, and tried again: it says nothing of the photo.
    const module = await vipsModule();
    signal.throwIfAborted();
    const ledger = new ConvertLedger([file.name], format, false, THUMBNAIL_MAX_BYTES);
    let thumbnail: Uint8Array | null = null;
    let made: ToolOutput | null = null;
    const run = startToolRun<ConvertInput, ConvertSummary>({
        label: `Leaving the location out of ${file.name}`,
        worker: imagesWorker,
        input: {
            mode: 'convert',
            names: [file.name],
            format,
            longest: null,
            strip: true,
            stillOnly: true,
            maxPixels: CONVERT_MAX_PIXELS,
            thumbnail: { edge: 512, maxBytes: THUMBNAIL_MAX_BYTES },
        },
        modules: { [VIPS_MODULE]: module },
        sources: [memoryReader(bytes)],
        maxOutputs: 2,
        maxTotalBytes: RESULT_MAX_BYTES + THUMBNAIL_MAX_BYTES,
        onOutput: (output) => {
            const { kind: what } = ledger.take(output.name, output.mime, output.size);
            if (what === 'image') return void (made = output);
            thumbnail = output.size ? new Uint8Array(output.bytes).slice() : null;
            output.release();
        },
    });
    const cancel = () => run.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
        await run.result;
    } catch (error) {
        if (signal.aborted || error instanceof ToolCancelled) throw error;
        // Animated, a motion photo, HEIC this browser can't open, or damaged: its location stays.
        return null;
    } finally {
        signal.removeEventListener('abort', cancel);
    }
    const output = made as ToolOutput | null;
    if (!output || !ledger.complete) return null;
    // The run's memory goes back at once; the copy is of what is on this device already, with less in it.
    const { size, mime } = output;
    const copy = new Blob([output.bytes], { type: mime ?? '' });
    const left = await namesNoPlace(new Uint8Array(output.bytes)).finally(() => output.release());
    // Written by HushOS and still not known to name no place: not sent as if it did.
    if (!left) return null;
    return {
        ...aboutOf(file),
        // "IMG_1.JPG" stays what it was; only a HEIC is another kind now.
        name: kind === 'heic' ? convertedName(file.name, format, false) : file.name,
        mime,
        size,
        bytes: copy,
        thumbnail,
    };
}
