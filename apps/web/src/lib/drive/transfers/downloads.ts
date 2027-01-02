import type { DriveNode } from '@hushos/drive/client';
import { createDownloadManager, type DownloadsState, type ZipEntry } from '@hushos/drive/downloads';
import { makeZip, predictLength } from 'client-zip';
import { useSyncExternalStore } from 'react';
import { sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import {
    downloadWorker,
    openSink,
    serviceWorkerUnavailable,
} from '@/lib/drive/transfers/download-sinks';
import { clientFor, clientOfNode, fileNow } from '@/lib/drive/drive';
import { maybeBeforeSave } from '@/lib/drive/saved-here';
import { driveApi } from '@/lib/drive/drive-api';
import { sentToRun } from '@/lib/drive/sent-by';
import { reach } from '@/lib/platform/reach';

/*
 * The app's download manager: the engine from @hushos/drive with the browser's
 * sinks and client-zip. Zips are store-only: the content is already what the
 * person uploaded, compression would cost CPU for little, and every unzip tool
 * reads it. Sizes are known up front, so the zip announces its length and the
 * browser shows a real progress bar.
 */

async function ensureOpen(node: DriveNode) {
    // A node that came from a listing is already open in the worker; only after a
    // lock, which drops every key, does its folder need listing again.
    const client = clientFor(node.workspaceId);
    if (client.isOpen(node.id, node.keyEpoch) || !node.parentId) return;
    await client.listFolder(node.parentId);
}

function zip(entries: AsyncIterable<ZipEntry>, sizes: { name: string; size: number }[]) {
    const stream = makeZip(
        (async function* () {
            for await (const entry of entries)
                yield {
                    name: entry.name,
                    input: entry.input,
                    size: entry.size,
                    lastModified: entry.lastModified ?? undefined,
                };
        })(),
        { metadata: sizes.map((file) => ({ name: file.name, size: file.size })) },
    );
    return { stream, size: Number(predictLength(sizes)) };
}

export const downloads = createDownloadManager({
    rpc: authClient.rpc,
    api: driveApi,
    reach,
    openSink,
    // Without the service worker the save dialog needs the click's activation, so
    // the sink opens before any folder is listed or URL minted.
    openSinkEarly: serviceWorkerUnavailable,
    listFolder: (folderId) => clientOfNode(folderId).listFolder(folderId),
    ensureOpen,
    // Loaded where a file turns out not to be what was saved, and never otherwise.
    savedBy: async (node) => (await import('@/lib/trust/saved-by')).savedBy(node),
    versionNow: (node, listings) => clientFor(node.workspaceId).versionNow(node, listings),
    current: (node) => (maybeBeforeSave(node) ? fileNow(node) : node),
    zip,
});

/* Warm the service worker so the first download does not wait on registration. */
export function prepareDownloads() {
    void downloadWorker();
}

/*
 * Downloads what `node` names, whatever its file's newest version is: one picked in Versions, what a
 * link shows, what a report holds. `ask`: in one's own drive, as `downloadNodes` asks.
 */
export function downloadAsShown(node: DriveNode, { ask = false } = {}) {
    return downloads.download([node], undefined, {
        asPicked: true,
        ...(ask ? { confirm: askHere() } : {}),
    });
}

/* Downloads a selection: one file as itself, otherwise a zip named after the folder it came from. */
export function downloadNodes(nodes: DriveNode[], folderName?: string) {
    const zipName =
        nodes.length === 1 && nodes[0]!.kind === 'folder'
            ? nodes[0]!.name
            : folderName && folderName !== 'Drive'
              ? folderName
              : 'HushOS files';
    return downloads.download(nodes, zipName, { confirm: askHere() });
}

/*
 * A file a stranger sent that can run is asked about once, before it is on the computer
 * (components/drive/dialogs/run-question.tsx): of the files the download itself found, so one that came
 * into a folder since it was drawn is among them. The questions, one after another, and the answers
 * are the session's.
 */
export type RunQuestion = { files: DriveNode[]; answer: (yes: boolean) => void };
let questions: RunQuestion[] = [];
const agreed = new Set<string>();
const listeners = new Set<() => void>();
function tell(next: RunQuestion[]) {
    questions = next;
    for (const listener of listeners) listener();
}
const keyOf = (node: DriveNode) => `${node.id}:${node.currentVersion?.id}`;
/* For one download, in the session it begins in: once that is over it asks nothing and is given up. */
function askHere() {
    const stands = sessionNow();
    return (planned: DriveNode[]) => stands() && mayRun(planned);
}
function mayRun(planned: DriveNode[], open?: AbortSignal): true | Promise<boolean> {
    const files = sentToRun(planned).filter((node) => !agreed.has(keyOf(node)));
    if (!files.length) return true;
    return new Promise((answer) => {
        const asked = { files, answer };
        tell([...questions, asked]);
        open?.addEventListener('abort', () => answerRunQuestion(asked, false), { once: true });
    });
}
/*
 * The same of an item saved out of an archive: it came as the archive did. `open` ends as the archive is
 * closed, and the question with it, as a no.
 */
export const mayRunItem = (
    archive: DriveNode,
    item: { index: number; saveName: string },
    open: AbortSignal,
) => mayRun([{ ...archive, id: `${archive.id}/${item.index}`, name: item.saveName }], open);
export function answerRunQuestion(asked: RunQuestion, yes: boolean) {
    if (!questions.includes(asked)) return;
    tell(questions.filter((one) => one !== asked));
    if (yes) for (const node of asked.files) agreed.add(keyOf(node));
    asked.answer(yes);
}
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId === previous.unlockedUserId) return;
    downloads.deviceLocked();
    agreed.clear();
    for (const asked of questions) answerRunQuestion(asked, false);
});
export const useRunQuestion = () =>
    useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        () => questions[0] ?? null,
        () => null,
    );

const EMPTY: DownloadsState = { downloads: [], active: 0, bytesPerSecond: 0 };
export function useDownloads() {
    return useSyncExternalStore(downloads.subscribe, downloads.getState, () => EMPTY);
}
