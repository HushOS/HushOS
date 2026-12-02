import { THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import { memoryReader } from '@/lib/tools/ranges';
import { RESULT_MAX_BYTES, TOOL_FAILED } from '@/lib/tools/protocol';
import { startToolRun, type ToolOutput, type ToolRun } from '@/lib/tools/run';
import type { EditOp } from './edit-ops';
import { CONVERT_MAX_PIXELS, type ConvertFormat } from './limits';
import {
    PREVIEW,
    THUMBNAIL,
    VIPS_MODULE,
    type EditInput,
    type EditOpenInput,
    type EditOpenSummary,
    type EditSummary,
} from './protocol';
import { imagesWorker } from './images-worker';
import { vipsModule } from './vips-module';

/*
 * The image editor's two runs on the page (docs/editing-design.md, section 2): the image read once
 * into memory (the version opened, as the text editor reads its text), then handed to the image
 * worker from there, never fetched again. `openImage` makes the screen's copy; `renderImage` the
 * save's result and thumbnail. Each is a tool run: one at a time per tab, its worker terminated when
 * it ends, a lock or a sign-out cancels it, and its plaintext lives only in memory.
 */

/* The screen's copy: no longer than this on its longest side. */
export const PREVIEW_EDGE = 2048;
const THUMBNAIL_EDGE = 512;

export const IMAGE_EDIT_WORDS = {
    damaged: 'This image couldn’t be opened for editing.',
    heic: 'This browser can’t open HEIC photos. Use Safari, or HushOS on your phone.',
    tooLarge: 'This image is too large to edit here.',
    tooMuchMemory: 'This image is too large to edit in this browser.',
    resultTooLarge: 'This image would be too large to save.',
    invalid: 'This edit couldn’t be saved.',
    animated: 'This image is animated, so HushOS can’t edit it without losing its frames.',
    motion: 'This is a motion photo. Removing its details would lose its video.',
    text: 'This browser can’t draw text on images, so the edit wasn’t saved.',
};

const refusals: Record<string, string> = {
    damaged: IMAGE_EDIT_WORDS.damaged,
    heic: IMAGE_EDIT_WORDS.heic,
    'too-many-pixels': IMAGE_EDIT_WORDS.tooLarge,
    'too-large-source': IMAGE_EDIT_WORDS.tooLarge,
    'too-much-memory': IMAGE_EDIT_WORDS.tooMuchMemory,
    'too-large': IMAGE_EDIT_WORDS.resultTooLarge,
    invalid: IMAGE_EDIT_WORDS.invalid,
    animated: IMAGE_EDIT_WORDS.animated,
    motion: IMAGE_EDIT_WORDS.motion,
    text: IMAGE_EDIT_WORDS.text,
};

export type Running<T> = { result: Promise<T>; cancel(): void };

/* The image opened for the editor: what it is, and the screen's copy (PNG or JPEG, sRGB, small). */
export function openImage(
    bytes: Uint8Array,
    name: string,
): Running<{
    summary: EditOpenSummary;
    preview: Uint8Array;
    mime: string;
}> {
    let preview: { bytes: Uint8Array; mime: string } | null = null;
    let run: ToolRun<EditOpenSummary> | null = null;
    let cancelled = false;
    const result = (async () => {
        // Fetched now, the first time an image is edited: never in a preload.
        const module = await vipsModule();
        if (cancelled) throw new Error(TOOL_FAILED);
        run = startToolRun<EditOpenInput, EditOpenSummary>({
            label: `Opening ${name}`,
            worker: imagesWorker,
            input: { mode: 'edit-open', maxPixels: CONVERT_MAX_PIXELS, edge: PREVIEW_EDGE },
            modules: { [VIPS_MODULE]: module },
            sources: [memoryReader(bytes)],
            maxOutputs: 1,
            maxTotalBytes: RESULT_MAX_BYTES,
            refusals,
            onOutput: (output) => {
                try {
                    if (output.name !== PREVIEW || preview) throw new Error(TOOL_FAILED);
                    if (output.mime !== 'image/png' && output.mime !== 'image/jpeg')
                        throw new Error(TOOL_FAILED);
                    preview = { bytes: new Uint8Array(output.bytes).slice(), mime: output.mime };
                } finally {
                    output.release();
                }
            },
        });
        const summary = await run.result;
        if (!preview || !checkedOpen(summary)) throw new Error(TOOL_FAILED);
        const shown = preview as { bytes: Uint8Array; mime: string };
        return { summary, preview: shown.bytes, mime: shown.mime };
    })();
    return {
        result,
        cancel: () => {
            cancelled = true;
            run?.cancel();
        },
    };
}

function checkedOpen(summary: EditOpenSummary) {
    const whole = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
    return (
        whole(summary.width) &&
        whole(summary.height) &&
        ['jpeg', 'png', 'webp', 'heif'].includes(summary.kind) &&
        typeof summary.alpha === 'boolean' &&
        typeof summary.location === 'boolean' &&
        (summary.grid === null ||
            (whole(summary.grid.width) &&
                whole(summary.grid.height) &&
                summary.grid.imageWidth === summary.width &&
                summary.grid.imageHeight === summary.height))
    );
}

export type Rendered = {
    summary: EditSummary;
    /* The saved image's bytes, held in the tab's budget until `release()`. */
    image: ToolOutput;
    thumbnail: Uint8Array | null;
};

/* The operations rendered at full resolution in the source's format (a HEIC's is JPEG). */
export function renderImage(
    bytes: Uint8Array,
    edit: {
        ops: EditOp[];
        removeDetails: boolean;
        still: boolean;
        format: ConvertFormat;
        name: string;
    },
): Running<Rendered> {
    let run: ToolRun<EditSummary> | null = null;
    let cancelled = false;
    let thumbnail: Uint8Array | null | undefined;
    let image: ToolOutput | null = null;
    const result = (async () => {
        const module = await vipsModule();
        if (cancelled) throw new Error(TOOL_FAILED);
        run = startToolRun<EditInput, EditSummary>({
            label: `Saving ${edit.name}`,
            worker: imagesWorker,
            input: {
                mode: 'edit',
                ops: edit.ops,
                removeDetails: edit.removeDetails,
                still: edit.still,
                format: edit.format,
                name: edit.name,
                maxPixels: CONVERT_MAX_PIXELS,
                thumbnail: { edge: THUMBNAIL_EDGE, maxBytes: THUMBNAIL_MAX_BYTES },
            },
            modules: { [VIPS_MODULE]: module },
            sources: [memoryReader(bytes)],
            maxOutputs: 2,
            maxTotalBytes: RESULT_MAX_BYTES + THUMBNAIL_MAX_BYTES,
            refusals,
            onOutput: (output) => {
                // The thumbnail first (at most its bytes; empty is none), then the image under its name.
                if (thumbnail === undefined) {
                    try {
                        if (output.name !== THUMBNAIL || output.size > THUMBNAIL_MAX_BYTES)
                            throw new Error(TOOL_FAILED);
                        thumbnail = output.size ? new Uint8Array(output.bytes).slice() : null;
                    } finally {
                        output.release();
                    }
                    return;
                }
                if (image || output.name !== edit.name || output.mime !== MIMES[edit.format]) {
                    output.release();
                    throw new Error(TOOL_FAILED);
                }
                image = output;
            },
        });
        try {
            const summary = await run.result;
            if (!image || thumbnail === undefined) throw new Error(TOOL_FAILED);
            return { summary, image: image as ToolOutput, thumbnail };
        } catch (error) {
            (image as ToolOutput | null)?.release();
            throw error;
        }
    })();
    return {
        result,
        cancel: () => {
            cancelled = true;
            run?.cancel();
        },
    };
}

const MIMES: Record<ConvertFormat, string> = {
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
};

/* What the editor takes, by the file's first bytes: the kinds the image module decodes for it. */
export function editableImageKind(head: Uint8Array) {
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'png';
    const text = (at: number, length: number) =>
        String.fromCharCode(...head.subarray(at, at + length));
    if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') return 'webp';
    if (text(4, 4) === 'ftyp') return 'heif';
    return null;
}
