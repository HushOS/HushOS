import Vips from 'wasm-vips';
import { imageSize } from '@/lib/images-pdf/dimensions';
import { RESULT_MAX_BYTES } from '@/lib/tools/protocol';
import { serveTool, ToolError, type RangeSource, type ToolContext } from '@/lib/tools/worker';
import { BrowserCannotDecode, decodeInBrowser } from './browser-decode';
import {
    configureVips,
    ImageRefused,
    openBytes,
    openPixels,
    sniffImage,
    vipsEnvironment,
    VIPS_KINDS,
    type Vips as VipsModule,
} from './engine';
import { CONVERT_MAX_BYTES, convertedName, convertSize, MIME } from './limits';
import {
    THUMBNAIL,
    VIPS_MODULE,
    type ConvertInput,
    type ConvertSummary,
    type LookInput,
    type LookSummary,
} from './protocol';

/*
 * The image worker (docs/file-tools-design.md, section 2, "Workers"): the image module over
 * libvips, single-threaded (vendor/wasm-vips), for conversion (feature (e)) and, later, editing's
 * image editor. A tools worker: its file is `*.tool-worker.ts`, so it runs under a policy that
 * names no source (no fetch, no import, no worker of its own), bundled as one file, the libvips
 * glue inside; the page compiles the WebAssembly and hands the Module in. It holds no keys.
 *
 * Two jobs. `look` reads the start of each image for its stored size (no WebAssembly), for the
 * dialog's large-file card. `convert` converts each image in turn, one decoded at a time, and
 * hands back two results an image: its thumbnail, then the image under its new name. A refusal is
 * a code the page puts into words: `<reason>:<index>`.
 */

/* Each read at most this much, so progress comes as the file arrives and the watchdog hears of it. */
const PIECE = 8 * 1024 * 1024;
/* What the look reads of each image: enough for any header but a JPEG with a megabyte of metadata first. */
const LOOK_BYTES = 1024 * 1024;

async function read(source: RangeSource, length: number, onPiece: () => void) {
    const bytes = new Uint8Array(length);
    for (let offset = 0; offset < length;) {
        const piece = await source.read(offset, Math.min(PIECE, length - offset));
        if (piece.byteLength === 0) throw new ToolError('damaged');
        bytes.set(piece, offset);
        offset += piece.byteLength;
        onPiece();
    }
    return bytes;
}

async function look(context: ToolContext): Promise<LookSummary> {
    const sizes: LookSummary['sizes'] = [];
    for (const [index, source] of context.sources.entries()) {
        const head = await read(source, Math.min(source.size, LOOK_BYTES), () =>
            context.progress(index, context.sources.length),
        );
        source.close?.();
        sizes.push(imageSize(head));
    }
    return { sizes };
}

let vips: VipsModule | null = null;
async function engine(module: WebAssembly.Module | undefined) {
    if (vips) return vips;
    if (!module) throw new Error('No image engine was given.');
    vips = await Vips({
        // The page compiled it: nothing is fetched here (the worker's policy allows nothing).
        instantiateWasm(imports, done) {
            void WebAssembly.instantiate(module, imports).then((instance) =>
                done(instance, module),
            );
            return {};
        },
        preRun: [vipsEnvironment],
        print: () => {},
        printErr: () => {},
    });
    configureVips(vips);
    return vips;
}

async function convert(input: ConvertInput, context: ToolContext): Promise<ConvertSummary> {
    const module = await engine(context.modules[VIPS_MODULE]);
    const total = context.sources.length;
    const summary: ConvertSummary = { images: [] };
    for (const [index, source] of context.sources.entries()) {
        const refuse = (reason: string) => new ToolError(`${reason}:${index}`);
        if (source.size > CONVERT_MAX_BYTES) throw refuse('too-large-source');
        let bytes: Uint8Array | null = await read(source, source.size, () =>
            context.progress(index, total),
        );
        // Read whole: its reader goes now, its chunks and key with it.
        source.close?.();
        const kind = sniffImage(bytes);
        let image;
        try {
            if (VIPS_KINDS.has(kind)) image = openBytes(module, bytes, input.maxPixels);
            else if (kind === 'heif' || kind === 'bmp') {
                const pixels = await decodeInBrowser(bytes, kind === 'heif', input.maxPixels, () =>
                    module.Image.profileLoad('p3'),
                );
                bytes = null;
                image = openPixels(module, pixels, kind, input.maxPixels);
            } else throw refuse('damaged');
        } catch (error) {
            if (error instanceof ToolError) throw error;
            if (error instanceof ImageRefused) throw refuse(error.reason);
            if (error instanceof RangeError) throw refuse('too-many-pixels');
            if (error instanceof BrowserCannotDecode)
                throw refuse(kind === 'heif' ? 'heic' : 'damaged');
            throw error;
        }
        let made: Uint8Array;
        let thumbnail: Uint8Array | null;
        const size = convertSize(image.upright.width, image.upright.height, input.longest);
        try {
            if (size.resized)
                image.apply([{ op: 'resize', width: size.width, height: size.height }]);
            made = image.encode(
                { format: input.format, metadata: input.strip ? 'profile-only' : 'keep' },
                (fraction) => context.progress(index + fraction * 0.9, total),
            );
            thumbnail = image.thumbnail(input.thumbnail.edge, input.thumbnail.maxBytes);
        } catch (error) {
            if (error instanceof ImageRefused) throw refuse(error.reason);
            throw error;
        } finally {
            image.close();
        }
        bytes = null;
        if (made.byteLength > RESULT_MAX_BYTES) throw refuse('too-large');
        await context.produce(THUMBNAIL, thumbnail ?? new Uint8Array(0), 'image/webp');
        await context.produce(
            convertedName(input.names[index] ?? '', input.format, size.resized),
            made,
            MIME[input.format],
        );
        summary.images.push(size);
        context.progress(index + 1, total);
    }
    return summary;
}

serveTool<LookInput | ConvertInput, LookSummary | ConvertSummary>(async (input, context) =>
    input.mode === 'look' ? look(context) : convert(input, context),
);
