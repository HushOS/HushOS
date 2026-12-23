import Vips from 'wasm-vips';
import { imageSize } from '@/lib/images-pdf/dimensions';
import { RESULT_MAX_BYTES } from '@/lib/tools/protocol';
import { serveTool, ToolError, type RangeSource, type ToolContext } from '@/lib/tools/worker';
import { BrowserCannotDecode, decodeInBrowser } from './browser-decode';
import {
    ImageRefused,
    openBytes,
    openPixels,
    sniffImage,
    startVips,
    VIPS_KINDS,
    type Vips as VipsModule,
} from './engine';
import { drawTextTile, measuredInk, type TextDrawing } from './edit-draw';
import { EditRefused } from './edit-apply';
import { renderEdit } from './edit-render';
import { isAnimated } from './animation';
import { isMotionPhoto } from './motion';
import { jpegGrid } from './jpeg-crop';
import { exifBlock } from './location';
import { hasLocation } from './photo-info';
import { CONVERT_MAX_BYTES, convertedName, convertSize, MIME, type ConvertFormat } from './limits';
import {
    PREVIEW,
    THUMBNAIL,
    VIPS_MODULE,
    type ConvertInput,
    type ConvertSummary,
    type EditInput,
    type EditKind,
    type EditOpenInput,
    type EditOpenSummary,
    type EditSummary,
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
 * Four jobs. `look` reads the start of each image for its stored size (no WebAssembly), for the
 * dialog's large-file card. `convert` converts each image in turn, one decoded at a time, and
 * hands back two results an image: its thumbnail, then the image under its new name. A refusal is
 * a code the page puts into words: `<reason>:<index>`. The image editor's two (editing-design.md,
 * section 2): `edit-open` makes the screen's copy of one image, and `edit` renders its recorded
 * operations at full resolution, a crop alone of a JPEG without re-encoding where it can
 * (jpeg-crop.ts), and hands back its thumbnail and the image; their refusals are plain codes.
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
    vips = await startVips(Vips, module);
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
        // Only one frame would come out: a moving image is refused when the caller needs all of it.
        if (input.stillOnly && isAnimated(bytes)) throw refuse('animated');
        // Nor is a photo with a video beside it: the picture would come out, the video wouldn't.
        if (input.stillOnly && isMotionPhoto(bytes)) throw refuse('motion');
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

const EDIT_KINDS: ReadonlySet<string> = new Set(['jpeg', 'png', 'webp', 'heif']);

/*
 * One image for the editor, decoded as the conversion decodes it; refused with a plain code. `look`: what the job
 * reads of the file's own bytes, before anything is decoded.
 */
async function openForEdit<T>(
    context: ToolContext,
    maxPixels: number,
    look: (bytes: Uint8Array) => T | Promise<T>,
) {
    const module = await engine(context.modules[VIPS_MODULE]);
    const source = context.sources[0];
    if (!source || context.sources.length !== 1) throw new ToolError('damaged');
    if (source.size > CONVERT_MAX_BYTES) throw new ToolError('too-large-source');
    const bytes = await read(source, source.size, () => context.progress(0, 1));
    source.close?.();
    const kind = sniffImage(bytes);
    if (!EDIT_KINDS.has(kind)) throw new ToolError('damaged');
    // A save writes one frame: an animated image is never edited as a still.
    if (isAnimated(bytes)) throw new ToolError('animated');
    const found = await look(bytes);
    try {
        if (kind !== 'heif')
            return {
                module,
                bytes,
                found,
                kind: kind as EditKind,
                image: openBytes(module, bytes, maxPixels),
            };
        const pixels = await decodeInBrowser(bytes, true, maxPixels, () =>
            module.Image.profileLoad('p3'),
        );
        return {
            module,
            bytes: null,
            found,
            kind: 'heif' as const,
            image: openPixels(module, pixels, kind, maxPixels),
        };
    } catch (error) {
        if (error instanceof ImageRefused) throw new ToolError(error.reason);
        if (error instanceof RangeError) throw new ToolError('too-many-pixels');
        if (error instanceof BrowserCannotDecode) throw new ToolError('heic');
        throw error;
    }
}

async function editOpen(input: EditOpenInput, context: ToolContext): Promise<EditOpenSummary> {
    const { bytes, kind, image, found } = await openForEdit(
        context,
        input.maxPixels,
        async (own) => ({
            // Any metadata an edit drops that may name a place.
            location: await hasLocation(own),
            motion: isMotionPhoto(own),
        }),
    );
    try {
        const preview = guarded(() => image.preview(input.edge));
        const summary: EditOpenSummary = {
            width: image.upright.width,
            height: image.upright.height,
            kind,
            alpha: image.alpha,
            ...found,
            grid: kind === 'jpeg' && bytes ? jpegGrid(bytes, image.orientation) : null,
        };
        await context.produce(
            PREVIEW,
            preview.bytes,
            preview.format === 'png' ? 'image/png' : 'image/jpeg',
        );
        return summary;
    } finally {
        image.close();
    }
}

function guarded<T>(work: () => T): T {
    try {
        return work();
    } catch (error) {
        if (error instanceof ImageRefused) throw new ToolError(error.reason);
        if (error instanceof EditRefused) throw new ToolError(error.reason);
        throw error;
    }
}

/* Text for the save, drawn a tile at a time on one OffscreenCanvas; none where there is no canvas. */
let textCanvas: OffscreenCanvasRenderingContext2D | null = null;
function textContext() {
    if (typeof OffscreenCanvas !== 'function') return null;
    textCanvas ??= new OffscreenCanvas(512, 512).getContext('2d', { willReadFrequently: true });
    return textCanvas;
}
const text: TextDrawing = {
    ink(op) {
        const context = textContext();
        return context && measuredInk(context, op);
    },
    draw(op, tile) {
        const context = textContext();
        return context && drawTextTile(context, op, tile);
    },
};

async function edit(input: EditInput, context: ToolContext): Promise<EditSummary> {
    const {
        module,
        bytes,
        found: exif,
        kind,
        image,
    } = await openForEdit(context, input.maxPixels, exifBlock);
    try {
        // The source's own format, a HEIC's JPEG: never another (a version that changed format).
        const format: ConvertFormat = kind === 'heif' ? 'jpeg' : kind;
        if (input.format !== format) throw new ToolError('invalid');
        const { made, thumbnail, lossless, size } = guarded(() =>
            renderEdit(
                module,
                {
                    image,
                    bytes,
                    exif,
                    ops: input.ops,
                    removeDetails: input.removeDetails,
                    format,
                    maxPixels: input.maxPixels,
                    thumbnail: input.thumbnail,
                },
                text,
                (fraction) => context.progress(fraction * 0.9, 1),
            ),
        );
        if (made.byteLength > RESULT_MAX_BYTES) throw new ToolError('too-large');
        await context.produce(THUMBNAIL, thumbnail ?? new Uint8Array(0), 'image/webp');
        await context.produce(input.name, made, MIME[format]);
        context.progress(1, 1);
        return { width: size.width, height: size.height, lossless };
    } finally {
        image.close();
    }
}

type Input = LookInput | ConvertInput | EditOpenInput | EditInput;
type Summary = LookSummary | ConvertSummary | EditOpenSummary | EditSummary;

serveTool<Input, Summary>(async (input, context) => {
    switch (input.mode) {
        case 'look':
            return look(context);
        case 'convert':
            return convert(input, context);
        case 'edit-open':
            return editOpen(input, context);
        case 'edit':
            return edit(input, context);
    }
});
