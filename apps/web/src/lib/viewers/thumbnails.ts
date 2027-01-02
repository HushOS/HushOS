import { versionEnvelopeOf, type DriveNode } from '@hushos/drive/client';
import { addressOf } from '@hushos/drive/file-address';
import { THUMBNAIL_BATCH, THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import type { Rendered } from '@hushos/drive/transfers';
import { useSyncExternalStore } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { driveApi } from '@/lib/drive/drive-api';
import { kindOf } from '@/lib/images/photo-value';
import { previewKind } from '@/lib/viewers/previews';

/*
 * Thumbnails are made by the uploader and decrypted by the reader; the server
 * never sees a pixel, and never learns which files have one, because the
 * thumbnail is sealed into the file's own object as a trailer and only the
 * version envelope says it is there. Rendering happens here from the File
 * before it is encrypted: a 256-pixel WebP of at most 64 KiB for an image, a
 * PDF's first page or a frame of a video. Reading batches the versions in
 * view into one request for their objects' URLs, fetches and decrypts each
 * trailer in the worker, and keeps the decoded images in memory for the
 * session, never on disk.
 */

/* Large enough for a grid tile on a dense screen; the encoder steps down until the result fits the sealed size cap. */
const THUMBNAIL_EDGE = 512;
/* The long edges a picture may be scaled down to, here and in thumbnail.worker.ts; any other is its own size. */
export const THUMBNAIL_EDGES = [1, 0.75, 0.5, 0.375, 0.25].map((step) =>
    Math.round(THUMBNAIL_EDGE * step),
);
const RENDER_TIMEOUT_MS = 30_000;
const RENDER_CONCURRENCY = 2;

/*
 * Images, PDFs and video frames render in a dedicated worker; a video whose
 * codec WebCodecs cannot decode falls back to a <video> element here. Either
 * way at most two renders run at once, so a folder dropped at once queues
 * rather than stalling the page.
 */
let worker: Worker | null = null;
let nextJob = 1;
type Told = { id: number } & ({ length: number | null } | { blob: Blob | null });
const jobs = new Map<
    number,
    { lengthMs: number | null; resolve: (picture: Blob | null) => void }
>();
function renderer() {
    if (worker) return worker;
    worker = new Worker(new URL('./thumbnail.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<Told>) => {
        const job = jobs.get(data.id);
        if (!job) return;
        if ('length' in data) job.lengthMs = lengthOf(data.length);
        else job.resolve(data.blob);
    };
    worker.onerror = () => {
        for (const job of jobs.values()) job.resolve(null);
        worker?.terminate();
        worker = null;
    };
    return worker;
}
/* Starts the renderer and has it fetch its PDF and video code ahead of any upload. */
export function preloadThumbnailer() {
    if (typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') return;
    renderer().postMessage({ kind: 'preload' });
}

/* As a photo's value holds it (packages/crypto/src/drive/photo.ts), from seconds; one that isn't known, or never ends, is null. */
function lengthOf(seconds: number | null) {
    const ms = Math.round((seconds ?? 0) * 1000);
    return ms > 0 && ms <= 0xffffffff ? ms : null;
}

function renderInWorker(kind: 'image' | 'pdf' | 'video' | 'length', file: Blob) {
    return new Promise<Rendered>((resolve) => {
        const id = nextJob++;
        const timer = setTimeout(() => {
            // Out of time: the length if it was read, and nothing more is.
            worker?.postMessage({ kind: 'stop', id });
            jobs.get(id)?.resolve(null);
        }, RENDER_TIMEOUT_MS);
        jobs.set(id, {
            lengthMs: null,
            resolve(picture) {
                clearTimeout(timer);
                jobs.delete(id);
                resolve({ picture, lengthMs: this.lengthMs });
            },
        });
        renderer().postMessage({
            id,
            kind,
            file,
            edge: THUMBNAIL_EDGE,
            maxBytes: THUMBNAIL_MAX_BYTES,
        });
    });
}

let running = 0;
const waiting: (() => void)[] = [];
async function limited<T>(work: () => Promise<T>): Promise<T> {
    if (running >= RENDER_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
        return await work();
    } finally {
        running--;
        waiting.shift()?.();
    }
}

/* Draws a source scaled to fit the thumbnail edge and encodes it as WebP under the size cap. */
async function encode(source: CanvasImageSource, width: number, height: number) {
    if (!width || !height) return null;
    // Size first, then quality: a sharp picture a little smaller beats a large smeared one.
    for (const edge of THUMBNAIL_EDGES) {
        const scale = Math.min(1, edge / Math.max(width, height));
        const canvas = new OffscreenCanvas(
            Math.max(1, Math.round(width * scale)),
            Math.max(1, Math.round(height * scale)),
        );
        const context = canvas.getContext('2d');
        if (!context) return null;
        context.imageSmoothingQuality = 'high';
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        for (const quality of [0.82, 0.7, 0.58]) {
            const blob = await canvas.convertToBlob({ type: 'image/webp', quality });
            if (blob.size <= THUMBNAIL_MAX_BYTES) return blob;
        }
    }
    return null;
}

/* An image the worker refused (an SVG without intrinsic size, say) goes through <img> here. */
async function fromImageElement(file: File) {
    const url = URL.createObjectURL(file);
    try {
        const image = new Image();
        image.decoding = 'async';
        image.src = url;
        await image.decode();
        return await encode(image, image.naturalWidth || 256, image.naturalHeight || 256);
    } catch {
        return null;
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function fromVideo(file: File): Promise<Rendered> {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = url;
    let lengthMs: number | null = null;
    try {
        await new Promise<void>((resolve, reject) => {
            video.onloadedmetadata = () => resolve();
            video.onerror = () => reject(new Error('This video cannot be decoded here.'));
        });
        lengthMs = lengthOf(video.duration);
        const at = Math.min(1, (video.duration || 0) / 2);
        await new Promise<void>((resolve, reject) => {
            video.onseeked = () => resolve();
            video.onerror = () => reject(new Error('Seek failed.'));
            video.currentTime = Number.isFinite(at) ? at : 0;
        });
        const picture = await encode(video, video.videoWidth, video.videoHeight);
        return { picture, lengthMs };
    } catch {
        return { picture: null, lengthMs };
    } finally {
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(url);
    }
}

/* A thumbnail for a file about to be uploaded, and a video's length; null when its type has neither. */
export async function renderThumbnail(file: File, mime: string | null): Promise<Rendered | null> {
    if (typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') return null;
    const stand = {
        kind: 'file',
        name: file.name,
        metadata: { mime, name: file.name, size: file.size, modified: null },
        currentVersion: { plaintextSize: String(file.size) },
        content: { plaintextSize: file.size, thumbnailBytes: 0 },
    } as unknown as DriveNode;
    switch (previewKind(stand)) {
        case 'image':
            return limited(async () => {
                const made = await renderInWorker('image', file);
                return made.picture ? made : { ...made, picture: await fromImageElement(file) };
            });
        case 'video':
            return limited(async () => {
                const made = await renderInWorker('video', file);
                if (made.picture) return made;
                const shown = await fromVideo(file);
                return { ...shown, lengthMs: made.lengthMs ?? shown.lengthMs };
            });
        case 'pdf':
            if (file.size > 64 * 1024 * 1024) return null;
            return limited(async () => {
                // The worker's pdf.js fetches from the same cache; see lib/viewers/pdf-assets.ts.
                await import('@/lib/viewers/pdf-assets').then((assets) => assets.pdfAssetsReady());
                return renderInWorker('pdf', file);
            });
        default:
            // A video Photos shows and the viewer doesn't (MKV, MTS) has no picture, only a length.
            return kindOf(file.name, mime ?? '') === 'video'
                ? limited(() => renderInWorker('length', file))
                : null;
    }
}

/* ------------------------------------------------------------------------- */
/* Reading                                                                    */
/* ------------------------------------------------------------------------- */

/* `workspaceId`: whose they are, so a family folder's go with it. */
/* One that failed, and the wrapped key it was tried with: asked for again once its row brings another. */
type Entry = { workspaceId: string } & ({ url: string } | { failed: string });
const cache = new Map<string, Entry>();
const pending = new Map<string, DriveNode>();
const listeners = new Set<() => void>();
let flush: ReturnType<typeof setTimeout> | null = null;
/*
 * On its way: with the wrapped key it was asked with, and the batch that asked. Asked for again only with
 * another key, and only the latest batch's answer is kept. A forget (a lock, a sign-out, one family
 * folder's) takes its own out of here, so that a picture asked for before it is kept for nobody after it.
 */
const coming = new Map<string, { workspaceId: string; key: string; batch: object }>();

const failed = (node: DriveNode): Entry => ({
    workspaceId: node.workspaceId,
    failed: node.currentVersion!.contentKeyEnvelope,
});

function notify() {
    for (const listener of listeners) listener();
}

/* One request per workspace: a shared folder's thumbnails come from its owner's workspace. */
async function fetchBatch(all: DriveNode[]) {
    const byWorkspace = new Map<string, DriveNode[]>();
    for (const node of all)
        byWorkspace.set(node.workspaceId, [...(byWorkspace.get(node.workspaceId) ?? []), node]);
    await Promise.all(
        [...byWorkspace].map(([workspaceId, nodes]) => fetchWorkspaceBatch(workspaceId, nodes)),
    );
}

async function fetchWorkspaceBatch(workspaceId: string, nodes: DriveNode[]) {
    const workspace = { workspaceId };
    const byVersion = new Map(nodes.map((node) => [node.currentVersion!.id, node]));
    const batch = {};
    for (const [versionId, { currentVersion }] of byVersion)
        coming.set(versionId, { workspaceId, key: currentVersion!.contentKeyEnvelope, batch });
    const keep = (versionId: string, entry: () => Entry) => {
        if (coming.get(versionId)?.batch !== batch) return;
        coming.delete(versionId);
        cache.set(versionId, entry());
    };
    try {
        const { urls } = await driveApi.thumbnailUrls(workspace.workspaceId, [...byVersion.keys()]);
        const seen = new Set<string>();
        await Promise.all(
            urls.map(async ({ versionId, ...address }) => {
                seen.add(versionId);
                const node = byVersion.get(versionId);
                const version = node?.currentVersion;
                if (!node || !version) return;
                try {
                    const { plaintext } = await authClient.rpc('driveThumbnailFetch', {
                        workspaceId: workspace.workspaceId,
                        nodeId: node.id,
                        version: versionEnvelopeOf(version),
                        contentNonce: version.contentNonce,
                        ...addressOf(address),
                    });
                    const blob = new Blob([plaintext as BlobPart], { type: 'image/webp' });
                    keep(version.id, () => ({ workspaceId, url: URL.createObjectURL(blob) }));
                } catch {
                    keep(version.id, () => failed(node));
                }
                // Each is shown as it comes, never the first with the last.
                notify();
            }),
        );
        // A version the server would not hand out (not ready, or not ours) stays without one.
        for (const id of byVersion.keys())
            if (!seen.has(id)) keep(id, () => failed(byVersion.get(id)!));
    } catch {
        for (const [id, node] of byVersion) keep(id, () => failed(node));
    }
    notify();
}

function scheduleFlush() {
    if (flush) return;
    flush = setTimeout(() => {
        flush = null;
        const nodes = [...pending.values()];
        pending.clear();
        for (let i = 0; i < nodes.length; i += THUMBNAIL_BATCH)
            void fetchBatch(nodes.slice(i, i + THUMBNAIL_BATCH));
    }, 30);
}

/*
 * A node's own thumbnail as bytes (a small WebP), for a copy that keeps its
 * source's thumbnail rather than rendering one from its plaintext. Null when
 * it has none or it can't be fetched; the copy then goes without.
 */
export async function thumbnailBytes(node: DriveNode): Promise<Uint8Array | null> {
    const version = node.currentVersion;
    if (!version || !hasThumbnail(node)) return null;
    try {
        const { urls } = await driveApi.thumbnailUrls(node.workspaceId, [version.id]);
        const address = urls.find((entry) => entry.versionId === version.id);
        if (!address) return null;
        const { plaintext } = await authClient.rpc('driveThumbnailFetch', {
            workspaceId: node.workspaceId,
            nodeId: node.id,
            version: versionEnvelopeOf(version),
            contentNonce: version.contentNonce,
            ...addressOf(address),
        });
        return plaintext;
    } catch {
        return null;
    }
}

/* Whether a node has a thumbnail worth asking for: its envelope said there is a trailer. */
export function hasThumbnail(node: DriveNode) {
    return node.kind === 'file' && (node.content?.thumbnailBytes ?? 0) > 0;
}

/* Asks for a node's thumbnail, batched with the others asked for in the same moment. */
export function requestThumbnail(node: DriveNode) {
    const version = node.currentVersion;
    if (!version || !hasThumbnail(node) || pending.has(version.id)) return;
    const asked = coming.get(version.id);
    if (asked && asked.key === version.contentKeyEnvelope) return;
    const held = cache.get(version.id);
    if (held && !('failed' in held && held.failed !== version.contentKeyEnvelope)) return;
    pending.set(version.id, node);
    scheduleFlush();
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/* The thumbnail's blob URL while it is held here, without asking for one that isn't. */
export function useHeldThumbnail(node: DriveNode | null) {
    const versionId = node?.currentVersion?.id ?? null;
    const snapshot = () => {
        if (!versionId) return null;
        const entry = cache.get(versionId);
        return entry && 'url' in entry ? entry.url : null;
    };
    return useSyncExternalStore(subscribe, snapshot, () => null);
}

/* The decoded thumbnail's blob URL, once it has arrived; null before, or when there is none. */
export function useThumbnail(node: DriveNode | null) {
    const url = useHeldThumbnail(node);
    if (node && url === null && hasThumbnail(node)) requestThumbnail(node);
    return url;
}

/* What else holds decoded thumbnails (lib/photos/photos.ts, loaded with its page), told to let go with these. */
const alsoForget = new Set<(only?: string) => void>();
export function forgetWithThumbnails(forget: (only?: string) => void) {
    alsoForget.add(forget);
}

/*
 * After a lock, the keys and every decoded image go; with `only`, one family folder's, once it is
 * let go of here.
 */
export function forgetThumbnails(only?: string) {
    for (const forget of alsoForget) forget(only);
    const going = (at: { workspaceId: string }) => only === undefined || at.workspaceId === only;
    for (const [versionId, entry] of cache)
        if (going(entry)) {
            if ('url' in entry) URL.revokeObjectURL(entry.url);
            cache.delete(versionId);
        }
    for (const asked of [pending, coming])
        for (const [versionId, at] of asked) if (going(at)) asked.delete(versionId);
    notify();
}
