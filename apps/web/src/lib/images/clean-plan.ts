import type { DriveNode } from '@hushos/drive/client';
import { convertedName, type ConvertFormat } from './limits';

/*
 * Which images the share dialog offers Remove location and camera details for, and what the
 * cleaned image is called (docs/editing-design.md, "As built: cleaned share copies"). Pure and
 * light: the dialog imports it eagerly; the run (`clean-copy.ts`) loads only when it is used.
 */

export type CleanMode = 'copy' | 'replace';

export type CleanPlan = {
    /* What the cleaned image is written as: the source's own format, JPEG for HEIC. */
    format: ConvertFormat;
    /* Replace and delete the original is offered only where the format stays the same. */
    replaceable: boolean;
};

/*
 * Whether this person may replace a file and delete the original: only when every version it has, the
 * current one included, is theirs to delete for good. Otherwise the original would stay in the file's
 * history, with what was to be taken out of it, after they had been told it goes.
 */
export const mayReplaceOriginal = (
    versions: readonly { mayDelete?: boolean }[] | null | undefined,
) => !!versions?.length && versions.every((version) => version.mayDelete === true);
export const NOT_YOURS_TO_REPLACE = (name: string) =>
    `Only a family manager can delete the original of “${name}”. Save a new file instead.`;

const KIND_BY_MIME: Record<string, 'jpeg' | 'png' | 'webp' | 'heic'> = {
    'image/jpeg': 'jpeg',
    'image/jpg': 'jpeg',
    'image/pjpeg': 'jpeg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/heic': 'heic',
    'image/heif': 'heic',
};
const KIND_BY_EXTENSION: Record<string, 'jpeg' | 'png' | 'webp' | 'heic'> = {
    jpg: 'jpeg',
    jpeg: 'jpeg',
    jpe: 'jpeg',
    png: 'png',
    webp: 'webp',
    heic: 'heic',
    heif: 'heic',
};

/* What `name` of this type is, of the kinds the image module writes again; null for anything else. */
export function cleanKind(name: string, recorded: string | null | undefined) {
    const mime = recorded?.toLowerCase().split(';')[0]?.trim();
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    // A typed kind decides; the name only when there is none (or the browser said "some bytes").
    const typed = mime && mime !== 'application/octet-stream';
    return (typed ? KIND_BY_MIME[mime] : KIND_BY_EXTENSION[extension]) ?? null;
}

/*
 * Whether the dialog offers Remove location and camera details for `node`, and how. Null for
 * anything else: folders, non-images, GIF and APNG and HEIF sequences (typed as moving: the image
 * module keeps one frame), AVIF and BMP (the browser decodes them; neither is a camera's usual
 * format), and a file whose object is missing. A file whose type says still but whose bytes move
 * (an animated WebP or PNG) is refused when it is read (`animated.ts`), never cleaned.
 */
export function cleanPlan(node: DriveNode): CleanPlan | null {
    if (node.kind !== 'file' || !node.currentVersion || !node.parentId) return null;
    if (node.currentVersion.objectStatus === 'missing') return null;
    const kind = cleanKind(node.name, node.metadata?.mime);
    if (!kind) return null;
    if (kind === 'heic') return { format: 'jpeg', replaceable: false };
    return { format: kind, replaceable: true };
}

/*
 * Asked to clean what can't be cleaned now (renamed so nothing says what it is, or its object went
 * missing): nothing is shared, least of all the photo as it is. Only switching the option off does that.
 */
export const CLEAN_GONE = (name: string) =>
    `Nothing was shared: “${name}” can’t be cleaned now. Turn the option off to share it with its details.`;

/* A copy that wasn't shared, and why it is still there (its clean-up is the guarded one, removeUnsharedCopy). */
export const COPY_CHANGED = (name: string) =>
    `“${name}” was changed or shared meanwhile, so it was kept.`;
export const COPY_LEFT = (name: string) => `“${name}” is still in the folder.`;
/* Its share or link went out and no answer says whether it was made: the copy stays, since it may be. */
export const COPY_UNKNOWN = (name: string) =>
    `“${name}” may have been shared, so it was kept. Check who can open it.`;

/* What stopped it left a copy behind, and these words say so: said even once the sheet has closed. */
export class CopyKept extends Error {}

/* "IMG_0001.HEIC" cleaned: "IMG_0001 (cleaned).jpg"; "Beach.png": "Beach (cleaned).png". */
export function cleanedName(source: string, format: ConvertFormat) {
    return convertedName(sourceForCopy(source), format, false);
}

/* What the worker is told the source is called, so the result it names is the cleaned name. */
export function sourceForCopy(source: string) {
    const dot = source.lastIndexOf('.');
    const base = (dot > 0 ? source.slice(0, dot) : source).trim() || 'Image';
    return `${base} (cleaned)${dot > 0 ? source.slice(dot) : ''}`;
}
