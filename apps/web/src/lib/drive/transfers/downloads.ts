import type { DriveNode } from '@hushos/drive/client';
import { createDownloadManager, type DownloadsState, type ZipEntry } from '@hushos/drive/downloads';
import { makeZip, predictLength } from 'client-zip';
import { useSyncExternalStore } from 'react';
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
    openSink,
    // Without the service worker the save dialog needs the click's activation, so
    // the sink opens before any folder is listed or URL minted.
    openSinkEarly: serviceWorkerUnavailable,
    listFolder: (folderId) => clientOfNode(folderId).listFolder(folderId),
    ensureOpen,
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
 * link shows, what a report holds.
 */
export function downloadAsShown(node: DriveNode) {
    return downloads.download([node], undefined, { asPicked: true });
}

/* Downloads a selection: one file as itself, otherwise a zip named after the folder it came from. */
export function downloadNodes(nodes: DriveNode[], folderName?: string) {
    askFirst(nodes, () => void sendDown(nodes, folderName));
}
function sendDown(nodes: DriveNode[], folderName?: string) {
    const zipName =
        nodes.length === 1 && nodes[0]!.kind === 'folder'
            ? nodes[0]!.name
            : folderName && folderName !== 'Drive'
              ? folderName
              : 'HushOS files';
    return downloads.download(nodes, zipName);
}

/*
 * A file a stranger sent that can run is asked about once, before it is on the computer
 * (components/drive/dialogs/run-question.tsx). Inside a folder it is found by this device's own copy
 * of the drive.
 */
export type RunQuestion = { files: DriveNode[]; download: () => void };
let question: RunQuestion | null = null;
const agreed = new Set<string>();
const listeners = new Set<() => void>();
function ask(next: RunQuestion | null) {
    question = next;
    for (const listener of listeners) listener();
}
const keyOf = (node: DriveNode) => `${node.id}:${node.currentVersion?.id}`;
export function askFirst(nodes: DriveNode[], download: () => void) {
    const files = sentToRun(
        nodes,
        (folder) => clientFor(folder.workspaceId).localListing(folder.id)?.children ?? [],
    ).filter((node) => !agreed.has(keyOf(node)));
    if (files.length) ask({ files, download });
    else download();
}
export function answerRunQuestion(yes: boolean) {
    const answered = question;
    ask(null);
    if (!yes || !answered) return;
    for (const node of answered.files) agreed.add(keyOf(node));
    answered.download();
}
export const useRunQuestion = () =>
    useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        () => question,
        () => null,
    );

const EMPTY: DownloadsState = { downloads: [], active: 0, bytesPerSecond: 0 };
export function useDownloads() {
    return useSyncExternalStore(downloads.subscribe, downloads.getState, () => EMPTY);
}
