import type { DriveNode, NodeKind } from '@hushos/drive/client';
import type { FileReader } from '@hushos/drive/downloads';
import { downloadWorker } from '@/lib/drive/transfers/download-sinks';
import { downloads } from '@/lib/drive/transfers/downloads';
import { archiveFormatOf } from '@/lib/archives/format';
import { languageFor } from '@/lib/viewers/highlight';
import { officeKind } from '@/lib/viewers/office';
import { PREVIEW_LIMITS } from '@/lib/viewers/preview-limits';

/*
 * Previews are the client decrypting bytes it fetched by range and rendering
 * them itself. Every viewer reads through one `FileReader` from the download
 * engine: images and text read everything, PDF asks for the ranges pdf.js wants,
 * and media is served to a player page by the download service worker, which
 * asks this page for each range as the element seeks. Decrypted bytes live in
 * memory and blob URLs only, never in storage or the cache.
 */

export type PreviewKind =
    | 'image'
    | 'pdf'
    | 'text'
    | 'markdown'
    | 'video'
    | 'audio'
    | 'office'
    /* A zip, which opens as the list of what is inside it (components/drive/viewers/archive-view.tsx). */
    | 'archive'
    | 'none';

export {
    imageCeiling,
    largeFileStage,
    OFFICE_CEILING,
    PREVIEW_LIMITS,
    TEXT_CEILING,
    type LargeFileKind,
    type LargeFileStage,
} from '@/lib/viewers/large-files';

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico']);
const TEXT_EXT = new Set([
    'txt',
    'md',
    'markdown',
    'json',
    'csv',
    'tsv',
    'log',
    'xml',
    'yaml',
    'yml',
    'toml',
    'ini',
    'env',
    'sh',
    'bash',
    'zsh',
    'js',
    'mjs',
    'cjs',
    'ts',
    'tsx',
    'jsx',
    'css',
    'scss',
    'html',
    'htm',
    'py',
    'rb',
    'rs',
    'go',
    'java',
    'kt',
    'swift',
    'c',
    'h',
    'cpp',
    'hpp',
    'cs',
    'php',
    'sql',
    'graphql',
    'lock',
    'gitignore',
]);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);
/*
 * The types browsers give a .ts file: an MPEG transport stream, which no browser plays in a
 * video element, though the file is nearly always TypeScript. Such a file falls through to
 * its name, and its text preview checks the bytes first.
 */
const TRANSPORT_STREAM = new Set(['video/mp2t', 'video/vnd.dlna.mpeg-tts']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba']);

export function extensionOf(name: string) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/* What a file can be shown as, from its recorded type and, failing that, its name. */
export function previewKind(node: DriveNode): PreviewKind {
    if (node.kind !== 'file' || !node.currentVersion) return 'none';
    return previewKindOf(node.name, node.metadata?.mime);
}

/* What a file of this name and recorded type can be shown as (previewKind, for a file with a version). */
export function previewKindOf(name: string, recorded: string | null | undefined): PreviewKind {
    const mime = (recorded ?? '').toLowerCase();
    const ext = extensionOf(name);
    if (mime.startsWith('image/') || IMAGE_EXT.has(ext)) return 'image';
    if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
    if ((mime.startsWith('video/') && !TRANSPORT_STREAM.has(mime)) || VIDEO_EXT.has(ext))
        return 'video';
    if (mime.startsWith('audio/') || AUDIO_EXT.has(ext)) return 'audio';
    if (mime === 'text/markdown' || ext === 'md' || ext === 'markdown' || ext === 'mdx')
        return 'markdown';
    if (officeKind(name, mime)) return 'office';
    if (archiveFormatOf(name, mime)) return 'archive';
    if (
        mime.startsWith('text/') ||
        mime === 'application/json' ||
        mime === 'application/xml' ||
        mime === 'application/javascript' ||
        mime === 'application/x-sh' ||
        mime === 'application/toml' ||
        mime === 'application/yaml' ||
        TEXT_EXT.has(ext) ||
        languageFor(name) !== null
    )
        return 'text';
    return 'none';
}

const DOCUMENT_KINDS = new Set<PreviewKind>(['pdf', 'office', 'markdown', 'text']);

/*
 * What search's kind words find a node as (images, videos, documents, folders): an image or
 * video by what it previews as, a document if it opens as a PDF, Office file, Markdown or text.
 * The phones copy these lists, so a change here goes to them too.
 */
export function nodeKind(node: DriveNode): NodeKind | null {
    if (node.kind === 'folder') return 'folder';
    const kind = previewKind(node);
    if (kind === 'image' || kind === 'video') return kind;
    return DOCUMENT_KINDS.has(kind) ? 'document' : null;
}

/* A JSON file, which opens in the JSON viewer: by its name, or by its recorded type. */
export function isJsonFile(name: string, mime: string | null | undefined) {
    const type = (mime ?? '').split(';')[0]!.trim().toLowerCase();
    return languageFor(name) === 'json' || type === 'application/json';
}

const TEXT_SNIFF_BYTES = 8 * 1024;

/*
 * Whether bytes look like text: valid UTF-8 with no NUL and few control
 * characters, or UTF-16 with its byte order mark. Lets a file with an unknown
 * extension still open as text.
 */
export function looksLikeText(bytes: Uint8Array) {
    if (!bytes.length) return true;
    // UTF-16 says so with its byte order mark: text when no code unit in the sample is NUL (the
    // editor still decides whether it may change it).
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
        const sample = bytes.subarray(2, TEXT_SNIFF_BYTES);
        for (let at = 0; at + 1 < sample.length; at += 2)
            if (sample[at] === 0 && sample[at + 1] === 0) return false;
        return true;
    }
    const sample = bytes.subarray(0, TEXT_SNIFF_BYTES);
    let control = 0;
    for (const byte of sample) {
        if (byte === 0) return false;
        if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 12) control++;
    }
    if (control / sample.length > 0.02) return false;
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(
            // A cut in the middle of a multibyte sequence is not corruption.
            bytes.length > TEXT_SNIFF_BYTES ? sample.subarray(0, sample.length - 4) : sample,
        );
        return true;
    } catch {
        return false;
    }
}

/* The type a viewer should present the bytes as; a name-only guess for the common cases. */
export function previewMime(node: DriveNode) {
    const recorded = node.metadata?.mime;
    if (recorded) return recorded;
    const ext = extensionOf(node.name);
    const table: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        avif: 'image/avif',
        svg: 'image/svg+xml',
        pdf: 'application/pdf',
        mp4: 'video/mp4',
        m4v: 'video/mp4',
        webm: 'video/webm',
        mov: 'video/quicktime',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        m4a: 'audio/mp4',
        flac: 'audio/flac',
        opus: 'audio/ogg',
    };
    return table[ext] ?? 'application/octet-stream';
}

/*
 * The type a preview's bytes are handed to the browser as: the recorded one only when it is
 * the kind being shown (image/* for an image, video/* or audio/* for media). The recorded type
 * is whatever the uploader's client wrote, and a URL made from it can be opened in a tab of its
 * own: "clip.mp4" recorded as text/html would be a page on this origin, with this person's
 * keys. Anything else is a neutral type, which a media element still plays and a tab won't run.
 */
export function servedMime(node: DriveNode, kind: 'image' | 'video' | 'audio') {
    const mime = previewMime(node).toLowerCase();
    return mime.startsWith(`${kind}/`) ? mime : 'application/octet-stream';
}

/*
 * A reader over the node's decrypted chunks. One that reads the whole file
 * (text, an image, an Office file) keeps one chunk, not four: those chunks
 * would only sit in memory beside the copy the viewer is making. `asked`:
 * a person opens the file here, rather than the page fetching it by itself.
 */
export function openReader(node: DriveNode, wholeRead = false, asked = false) {
    return downloads.openReader(node, wholeRead ? 1 : undefined, { asked });
}

export type ReadProgress = { done: number; total: number };

/* Everything, in chunk-sized reads, up to `limit` bytes, saying how far it has got. */
export async function readAll(
    reader: FileReader,
    limit: number,
    onProgress?: (progress: ReadProgress) => void,
) {
    const size = Math.min(reader.size, limit);
    const out = new Uint8Array(size);
    // One download chunk per read: a smaller step would only re-read the same cached chunk.
    const step = 8 * 1024 * 1024;
    onProgress?.({ done: 0, total: size });
    // The reader says how much has arrived as it streams; without that, a chunk at a time.
    const unwatch = onProgress
        ? reader.watch?.((fetched) => onProgress({ done: Math.min(fetched, size), total: size }))
        : undefined;
    try {
        for (let offset = 0; offset < size; offset += step) {
            const length = Math.min(step, size - offset);
            out.set(await reader.read(offset, length), offset);
            if (!unwatch) onProgress?.({ done: offset + length, total: size });
        }
        // The whole file was read: fetch the padding after it too, so the store sees the
        // object read to its end, as for a download, and not where the file stops.
        if (reader.size <= limit) await reader.drain?.();
    } finally {
        unwatch?.();
    }
    return { bytes: out, truncated: reader.size > limit };
}

export type ServedMedia = { url: string; release: () => void };

/*
 * Serves a file to the download worker's player page. The worker asks this page
 * for ranges as the media element plays and seeks; nothing is buffered beyond
 * the window in flight. Null where the worker is unavailable.
 */
export async function serveMedia(
    reader: FileReader,
    file: { name: string; mime: string; kind: 'video' | 'audio' },
): Promise<ServedMedia | null> {
    const reg = await downloadWorker();
    const worker = reg?.active;
    if (!worker) return null;
    const channel = new MessageChannel();
    const id = crypto.randomUUID();
    const url = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 3_000);
        channel.port1.onmessage = (event) => {
            if (event.data?.type === 'ready') {
                clearTimeout(timer);
                resolve(event.data.url as string);
            }
        };
        worker.postMessage(
            {
                type: 'serve',
                id,
                size: reader.size,
                mime: file.mime,
                name: file.name,
                kind: file.kind,
            },
            [channel.port2],
        );
    });
    if (!url) return null;
    channel.port1.onmessage = (event) => {
        const msg = event.data as { type: string; requestId: number; start: number; end: number };
        if (msg?.type !== 'range') return;
        reader
            .read(msg.start, msg.end - msg.start + 1)
            .then((chunk) => {
                const copy = chunk.slice();
                channel.port1.postMessage(
                    { type: 'data', requestId: msg.requestId, chunk: copy.buffer },
                    [copy.buffer],
                );
            })
            .catch((error: unknown) =>
                channel.port1.postMessage({
                    type: 'fail',
                    requestId: msg.requestId,
                    message: error instanceof Error ? error.message : 'The read failed.',
                }),
            );
    };
    return {
        url,
        release: () => {
            channel.port1.postMessage({ type: 'release' });
            channel.port1.close();
        },
    };
}

/* ------------------------------------------------------------------------- */
/* Remembering                                                                */
/* ------------------------------------------------------------------------- */

/*
 * Decoded previews kept for the session, so opening a file again is instant:
 * text as a string, images and short clips as a blob URL, documents (PDF and
 * Office) as their decrypted bytes. Memory only, bounded, and dropped on lock
 * together with every other decrypted thing. Media past the limit streams by
 * range and is not kept.
 */
export type RememberedPreview =
    | { kind: 'text'; text: string; truncated: boolean; bytes: number }
    | { kind: 'image'; url: string; bytes: number }
    | { kind: 'document'; data: Uint8Array; bytes: number }
    /* A small zip's bytes for its worker: apart from documents, so a file renamed from .zip never shows them as one. */
    | { kind: 'archive'; data: Uint8Array; bytes: number }
    | { kind: 'media'; url: string; bytes: number };

const PREVIEW_CACHE_BYTES = 64 * 1024 * 1024;
const remembered = new Map<string, RememberedPreview>();
let rememberedBytes = 0;

/* What the cache holds for a version, read without counting as a use (safe during render). */
export function peekPreview(versionId: string) {
    return remembered.get(versionId) ?? null;
}

export function recallPreview(versionId: string) {
    const entry = remembered.get(versionId);
    if (!entry) return null;
    // Most recently used moves to the end.
    remembered.delete(versionId);
    remembered.set(versionId, entry);
    return entry;
}

/*
 * Keeps a preview for the session; false when it is too big to keep, and then
 * the caller still owns its URL (see holdUrl). A picture may be as large as opens
 * without asking, so that the photo just closed is there when it is opened again:
 * one over the whole bound is kept alone. An earlier entry for the same
 * version (the first 8 MB of a text now read whole) goes either way.
 */
export function rememberPreview(versionId: string, entry: RememberedPreview) {
    const previous = remembered.get(versionId);
    if (previous) evict(versionId, previous);
    const most = entry.kind === 'image' ? PREVIEW_LIMITS.image : PREVIEW_CACHE_BYTES / 4;
    if (entry.bytes > most) return false;
    remembered.set(versionId, entry);
    rememberedBytes += entry.bytes;
    for (const [id, old] of remembered) {
        if (rememberedBytes <= PREVIEW_CACHE_BYTES) break;
        if (id !== versionId) evict(id, old);
    }
    return true;
}

/*
 * Blob URLs of decrypted bytes that a viewer holds itself because the session
 * cache didn't keep them. The viewer releases its URL when it closes; locking
 * releases every one still held, so no decrypted bytes outlive the lock.
 */
const held = new Set<string>();
export function holdUrl(url: string) {
    held.add(url);
    return () => {
        if (held.delete(url)) URL.revokeObjectURL(url);
    };
}

function evict(versionId: string, entry: RememberedPreview) {
    remembered.delete(versionId);
    rememberedBytes -= entry.bytes;
    if (entry.kind === 'image' || entry.kind === 'media') URL.revokeObjectURL(entry.url);
}

/* The remembered previews whose version ids `match`: what one closed archive session opened. */
export function forgetPreviewsWhere(match: (versionId: string) => boolean) {
    for (const [id, entry] of remembered) if (match(id)) evict(id, entry);
}

export function forgetPreviews() {
    for (const [id, entry] of remembered) evict(id, entry);
    for (const url of held) URL.revokeObjectURL(url);
    held.clear();
}
