import type { CryptoRequests } from '@hushos/crypto';
import type { FileAddress } from '@hushos/crypto/stored-pieces';
import type { AddressViews } from '@hushos/drive/api';
import { versionEnvelopeOf, type DriveNode } from '@hushos/drive/client';
import { addressOf } from '@hushos/drive/file-address';
import { useSyncExternalStore } from 'react';
import type { KeptThumbnail, ThumbnailStore } from '@/lib/photos/thumbnail-store';

/*
 * The pictures of the photos on screen (docs/photos-design.md 4.2). What is on screen comes first and a
 * fast scroll drops what it passed: only the latest `want` counts, a few are asked for at a time, and the
 * rest wait until they are still wanted. Each comes from memory, else from what this browser keeps sealed
 * (thumbnail-store.ts), else from the server; the crypto worker opens it.
 */

/* Asked for at once. Two such: one on its way while the other is opened. */
const BATCH = 24;
const BATCHES_OUT = 2;
/* Pictures held open: about ten screens of a large window, some 30 MB. */
const MOST_HELD = 1_000;
/* One that failed is asked for again after this, if it's still on screen, and twice as long after each time. */
const RETRY_MS = 10_000;
const RETRY_MOST_MS = 2 * 60_000;

export type Fetched = { plaintext: Uint8Array; sealed?: Uint8Array };
export type PictureSource = {
    urls(workspaceId: string, versionIds: string[]): Promise<Pick<AddressViews, 'urls'>>;
    open(input: CryptoRequests['driveThumbnailFetch']): Promise<Fetched>;
};
type Asked = DriveNode & { currentVersion: NonNullable<DriveNode['currentVersion']> };

export function createPictures({
    source,
    store,
    now = Date.now,
}: {
    source: PictureSource;
    store: ThumbnailStore;
    now?: () => number;
}) {
    /* By version; a Map keeps its order, so the first is the longest unseen. */
    const held = new Map<string, { url: string; workspaceId: string }>();
    /* By version: when to ask again, and how long that waited. */
    const failed = new Map<string, { again: number; after: number }>();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const listeners = new Map<string, Set<() => void>>();
    let wanted: Asked[] = [];
    let wants = 0;
    /* Only what this browser keeps is shown just now; what it was asked for and hasn't got. */
    let onlyKept = false;
    const away = new Set<string>();
    const asked = new Set<string>();
    let out = 0;
    /* Moved by a lock, and by a family's going for its own: what was on its way is shown to nobody. */
    let session = 0;
    const gone = new Map<string, number>();
    const stillHere = (workspaceId: string) => {
        const [began, left] = [session, gone.get(workspaceId)];
        return () => session === began && gone.get(workspaceId) === left;
    };
    const tell = (versionId: string) => {
        for (const listener of listeners.get(versionId) ?? []) listener();
    };

    function hold(versionId: string, workspaceId: string, picture: Uint8Array) {
        const url = URL.createObjectURL(new Blob([picture as BlobPart], { type: 'image/webp' }));
        held.set(versionId, { url, workspaceId });
        failed.delete(versionId);
        tell(versionId);
        const on = new Set(wanted.map(({ currentVersion }) => currentVersion.id));
        for (const [oldest, { url: old }] of held) {
            if (held.size <= MOST_HELD) break;
            if (on.has(oldest)) continue;
            URL.revokeObjectURL(old);
            held.delete(oldest);
            tell(oldest);
        }
    }

    /* `left`: told which were looked for here alone, and aren't. */
    async function fetchFrom(workspaceId: string, nodes: Asked[], left: Set<string>) {
        const here = stillHere(workspaceId);
        const byVersion = new Map(nodes.map((node) => [node.currentVersion.id, node]));
        const keptOnly = onlyKept;
        const open = async (node: Asked, from: FileAddress | { url: Uint8Array }, keep?: true) => {
            const { currentVersion: version } = node;
            const opened = await source.open({
                workspaceId,
                nodeId: node.id,
                version: versionEnvelopeOf(version),
                contentNonce: version.contentNonce,
                ...from,
                ...(keep && { keep }),
            });
            if (here()) hold(version.id, workspaceId, opened.plaintext);
            return opened.sealed;
        };
        const kept = await store.read([...byVersion.keys()]);
        await Promise.all(
            [...kept].map(async ([versionId, sealed]) => {
                if (!here()) return;
                // One that doesn't open (cut short, damaged) is fetched like any other.
                await open(byVersion.get(versionId)!, { url: sealed }).then(
                    () => byVersion.delete(versionId),
                    () => {},
                );
            }),
        );
        if (!byVersion.size || !here()) return;
        if (keptOnly) {
            for (const versionId of byVersion.keys()) {
                left.add(versionId);
                // The page rests by now: asked for again, if it is still wanted.
                if (onlyKept) away.add(versionId);
            }
            return;
        }
        const write = await store.writing();
        if (!here()) return;
        const { urls } = await source.urls(workspaceId, [...byVersion.keys()]);
        const fresh: KeptThumbnail[] = [];
        await Promise.all(
            urls.map(async ({ versionId, ...address }) => {
                const node = byVersion.get(versionId);
                if (!node || !here()) return;
                const sealed = await open(node, addressOf(address), true).catch(() => null);
                if (sealed) fresh.push({ versionId, workspaceId, bytes: sealed });
            }),
        );
        if (fresh.length && here()) await write(fresh);
    }

    function pump() {
        clearTimeout(retry);
        while (out < BATCHES_OUT) {
            const missing = wanted.filter(
                ({ currentVersion: { id } }) => !held.has(id) && !asked.has(id) && !away.has(id),
            );
            const wait = ({ currentVersion: { id } }: Asked) =>
                Math.max(0, (failed.get(id)?.again ?? 0) - now());
            const batch = missing.filter((node) => wait(node) === 0).slice(0, BATCH);
            if (!batch.length) {
                // The page may stand still from here on: nothing else would ask for those that failed.
                if (missing.length) retry = setTimeout(pump, Math.min(...missing.map(wait)));
                return;
            }
            const spaces = grouped(batch);
            const began = session;
            for (const { currentVersion } of batch) asked.add(currentVersion.id);
            out++;
            const left = new Set<string>();
            void Promise.allSettled(
                [...spaces].map(([workspaceId, nodes]) => fetchFrom(workspaceId, nodes, left)),
            ).then(() => {
                if (session !== began) return;
                out--;
                for (const { currentVersion } of batch) {
                    asked.delete(currentVersion.id);
                    if (held.has(currentVersion.id) || left.has(currentVersion.id)) {
                        failed.delete(currentVersion.id);
                        continue;
                    }
                    const { after = RETRY_MS / 2 } = failed.get(currentVersion.id) ?? {};
                    const next = Math.min(RETRY_MOST_MS, after * 2);
                    failed.set(currentVersion.id, { again: now() + next, after: next });
                }
                pump();
            });
        }
    }

    return {
        /*
         * What is on screen now, the most wanted first; whatever else was asked for before is dropped.
         * `kept`: hundreds of small ones fly by, so nothing is fetched until the page rests. The answer lets
         * go of them, unless something else is wanted by then.
         */
        want(nodes: readonly DriveNode[], { kept = false }: { kept?: boolean } = {}) {
            const want = ++wants;
            onlyKept = kept;
            if (!kept) away.clear();
            wanted = nodes.filter(
                (node): node is Asked =>
                    node.currentVersion !== null && (node.content?.thumbnailBytes ?? 0) > 0,
            );
            for (const { currentVersion } of wanted) {
                const picture = held.get(currentVersion.id);
                if (!picture) continue;
                held.delete(currentVersion.id);
                held.set(currentVersion.id, picture);
            }
            pump();
            return () => {
                if (want === wants) wanted = [];
            };
        },
        get(versionId: string) {
            return held.get(versionId)?.url ?? null;
        },
        subscribe(versionId: string, listener: () => void) {
            const those = listeners.get(versionId) ?? new Set();
            listeners.set(versionId, those.add(listener));
            return () => {
                those.delete(listener);
                if (!those.size) listeners.delete(versionId);
            };
        },
        /* Locked or signed out: every open picture goes; with `only`, one family's, the kept ones too. */
        forget: (only?: string) => {
            if (only === undefined) {
                session++;
                out = 0;
                asked.clear();
                failed.clear();
                away.clear();
                wanted = [];
                clearTimeout(retry);
            } else {
                gone.set(only, (gone.get(only) ?? 0) + 1);
                wanted = wanted.filter(({ workspaceId }) => workspaceId !== only);
                void store.forget(only).catch(() => {});
            }
            for (const [versionId, { url, workspaceId }] of held)
                if (only === undefined || workspaceId === only) {
                    URL.revokeObjectURL(url);
                    held.delete(versionId);
                    tell(versionId);
                }
        },
    };
}
export type Pictures = ReturnType<typeof createPictures>;

function grouped(nodes: Asked[]) {
    const spaces = new Map<string, Asked[]>();
    for (const node of nodes)
        spaces.set(node.workspaceId, [...(spaces.get(node.workspaceId) ?? []), node]);
    return spaces;
}

/* One photo's picture as a blob URL, while there is one; the tile alone draws again as it comes or goes. */
export function usePicture(pictures: Pictures, versionId: string) {
    return useSyncExternalStore(
        (listener) => pictures.subscribe(versionId, listener),
        () => pictures.get(versionId),
        () => null,
    );
}
