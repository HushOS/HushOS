import { nobodyAnswered } from '@hushos/drive/reach';
import {
    DriveApiError,
    type AddressView,
    type AddPageApi,
    type DriveApi,
    type LinkApi,
    type ReportApi,
    type SignatureHalves,
} from '@hushos/drive/api';
import { givenShares, receivedShares } from '@hushos/drive/people';
import { LINK_TOKEN_HEADER } from '@hushos/drive/protocol';
import { signing, type OwnSignatures } from '@hushos/drive/signed-writes';
import { createWriteGate } from '@hushos/drive/write-gate';
import { anonymousApiClient, apiClient } from '@/lib/platform/api-client';
import { OFFLINE_WORDS } from '@/lib/platform/network';

const api = () => apiClient().drive;
/* Said with every part of a key change: this app carries a file's past keys, where the server has them on. */
const KNOWS = { pastKeys: '1' } as const;

/*
 * An address as the server's answer has it, which is one of two (AddressView in @hushos/drive) or of a form this app
 * doesn't know: that file isn't among several, and by itself says what to do.
 */
const known = <A extends object>(address: A): address is A & AddressView =>
    'url' in address || 'pieces' in address;
async function several<A extends object>(reply: Promise<{ urls: A[]; urlExpiresAt: string }>) {
    const { urls, urlExpiresAt } = await reply;
    return { urls: urls.filter((each) => known(each)), urlExpiresAt };
}
async function single<A extends object>(reply: Promise<A>) {
    const address = await reply;
    if (known(address)) return address;
    throw new DriveApiError('Update HushOS to open this file.', 'unsupported', 409);
}
/* Asked for with a file in suite 4 alone, so every other request is what it was. */
const WITH_HASHES = { hashes: '1' } as const;
const withHashes = (hashes?: boolean) => (hashes ? { hashes: true } : {});

/*
 * A visitor holding a link has no session. While the link page is open, reads
 * inside the linked workspace go through the link's own endpoints, so the
 * engines (downloads, previews, thumbnails) need no idea a link is in play.
 */
let activeLink: { token: string; workspaceId: string } | null = null;
export function setActiveLink(link: { token: string; workspaceId: string } | null) {
    activeLink = link;
}
export function viaLink(workspaceId: string) {
    return activeLink && activeLink.workspaceId === workspaceId ? activeLink.token : null;
}
/* Likewise for an operator reviewing a report: reads in the reported workspace come from the snapshot. */
let activeReport: {
    reportId: string;
    workspaceId: string;
    /* URLs to the evidence copies, by version, once the worker answered a request for them. */
    evidenceUrls?: { urls: Record<string, string>; expiresAt: string };
} | null = null;
export function setActiveReport(report: typeof activeReport) {
    activeReport = report;
}
export function setEvidenceUrls(urls: Record<string, string>, expiresAt: string) {
    if (activeReport) activeReport = { ...activeReport, evidenceUrls: { urls, expiresAt } };
}
function viaReport(workspaceId: string) {
    return activeReport && activeReport.workspaceId === workspaceId ? activeReport.reportId : null;
}
function evidenceUrl(versionId: string) {
    const held = activeReport?.evidenceUrls;
    if (!held || new Date(held.expiresAt).getTime() <= Date.now()) return null;
    return held.urls[versionId] ? { url: held.urls[versionId], expiresAt: held.expiresAt } : null;
}

/*
 * A write the server says this account's current keys did not sign: the
 * identity was replaced on another device since this one opened it. The
 * listener reopens it, so the next try signs with the current keys.
 */
let staleIdentity: (() => void) | null = null;
export function onStaleIdentity(listener: () => void) {
    staleIdentity = listener;
}

/* How long a server, or what stands before it, asked to be left alone for: in seconds, or until when. */
function retryAfter(headers: HeadersInit | undefined) {
    const said = headers && new Headers(headers).get('retry-after');
    if (!said) return {};
    const wait = /^\d+$/.test(said) ? Number(said) * 1000 : Date.parse(said) - Date.now();
    return wait > 0 ? { retryAfterMs: wait } : {};
}

/* Like `unwrap`, but keeps the code and data a Drive refusal carries. */
async function unwrapDrive<
    R extends { data: unknown; error: unknown; status: number; headers?: HeadersInit },
>(pending: Promise<R>) {
    const { data, error, status, headers } = await pending.catch((failure: unknown) => {
        // Cut off in the middle of its answer, which Eden reads after `fetch` is through.
        throw Object.assign(
            new DriveApiError(OFFLINE_WORDS, 'unavailable', 502, undefined, { unanswered: true }),
            { cause: failure },
        );
    });
    if (error) {
        const value = (error as { value?: unknown }).value;
        const body =
            value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
        if (body?.code === 'bad-signature') staleIdentity?.();
        throw new DriveApiError(
            typeof body?.message === 'string' ? body.message : 'Please try again.',
            typeof body?.code === 'string'
                ? (body.code as DriveApiError['code'])
                : status === 401
                  ? 'forbidden'
                  : 'unavailable',
            status,
            body?.data,
            // What `fetch` threw, in Eden's own 503, or a network's own page: nobody answered.
            value instanceof Error || nobodyAnswered(status)
                ? { unanswered: true }
                : retryAfter(headers),
        );
    }
    // Every route answers with an object. Anything else is another page's (a proxy's sign-in): nothing
    // is known to be done, so it is no answer and no refusal either.
    if (!data || typeof data !== 'object' || Symbol.asyncIterator in data)
        throw new DriveApiError(OFFLINE_WORDS, 'unavailable', 502, undefined, { unanswered: true });
    // Where each item is answered for itself, one refused for its signature is in an answer that is no refusal.
    const results = (data as { results?: unknown } | null)?.results;
    if (
        Array.isArray(results) &&
        results.some((each: { code?: unknown } | null) => each?.code === 'bad-signature')
    )
        staleIdentity?.();
    return data as NonNullable<R['data']>;
}

/* A request without any has no such field: it is byte for byte the one it was before there were halves. */
const withHalves = (halves?: SignatureHalves) => (halves ? { halves } : {});

/* Every Drive request this browser sends, as sent: reached only through `driveApi`, below. */
const serverApi: DriveApi = {
    capabilities: () => unwrapDrive(api().capabilities.get()),
    workspace: () => unwrapDrive(api().workspace.get()),
    allocateEpochs: (workspaceId, count) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).epochs.post({ count })),
    createRoot: (workspaceId, input, halves) =>
        unwrapDrive(
            api()
                .workspaces({ id: workspaceId })
                .root.post({ ...input, ...withHalves(halves) }),
        ),
    children: (workspaceId, parentId, after, token = viaLink(workspaceId)) => {
        if (token) return linkApi.children(token, parentId, after);
        const reportId = viaReport(workspaceId);
        if (reportId) return reportApi.children(reportId, parentId);
        return unwrapDrive(
            api()
                .nodes({ id: parentId })
                .children.get({ query: after ? { workspaceId, after } : { workspaceId } }),
        );
    },
    createFolders: (workspaceId, folders, halves) =>
        unwrapDrive(api().folders.post({ workspaceId, folders, ...withHalves(halves) })),
    rename: (workspaceId, nodeId, input, halves) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .metadata.post({ workspaceId, ...input, ...withHalves(halves) }),
        ),
    move: (workspaceId, nodeId, input) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .parent.post({ workspaceId, ...input }),
        ),
    trash: (workspaceId, nodeId) =>
        unwrapDrive(api().nodes({ id: nodeId }).trash.post({ workspaceId })),
    restore: (workspaceId, nodeId, toRoot) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .restore.post(toRoot ? { workspaceId, toRoot } : { workspaceId }),
        ),
    trashBatch: (workspaceId, nodeIds) =>
        unwrapDrive(api().workspaces({ id: workspaceId })['trash-batch'].post({ nodeIds })),
    restoreBatch: (workspaceId, nodeIds) =>
        unwrapDrive(api().workspaces({ id: workspaceId })['restore-batch'].post({ nodeIds })),
    purgeBatch: (workspaceId, nodeIds, waiting) =>
        unwrapDrive(
            api().workspaces({ id: workspaceId })['purge-batch'].post({ nodeIds, waiting }),
        ),
    purgeMade: (workspaceId, made) =>
        unwrapDrive(api().workspaces({ id: workspaceId })['purge-batch'].post({ made })),
    purgeFrozen: (workspaceId, frozen, waiting) =>
        unwrapDrive(
            api()
                .workspaces({ id: workspaceId })
                ['purge-batch'].post({ frozen: [frozen], waiting }),
        ),
    beginUpload: (workspaceId, input, halves) =>
        unwrapDrive(api().uploads.post({ workspaceId, ...input, ...withHalves(halves) })),
    uploadState: (workspaceId, uploadId) =>
        unwrapDrive(api().uploads({ id: uploadId }).get({ query: { workspaceId } })),
    uploadPartUrls: (workspaceId, uploadId, from, count) =>
        unwrapDrive(
            api()
                .uploads({ id: uploadId })
                .parts.get({ query: count ? { workspaceId, from, count } : { workspaceId, from } }),
        ),
    uploadParts: (workspaceId, uploadId, input, halves) =>
        unwrapDrive(
            api()
                .uploads({ id: uploadId })
                .parts.post({ workspaceId, ...input, ...withHalves(halves) }),
        ),
    completeUpload: (workspaceId, uploadId, parts, name, halves) =>
        unwrapDrive(
            api()
                .uploads({ id: uploadId })
                .complete.post({ workspaceId, parts, name, ...withHalves(halves) }),
        ),
    attachUpload: (workspaceId, uploadId, attach, halves) =>
        unwrapDrive(
            api()
                .uploads({ id: uploadId })
                .attach.post({ workspaceId, attach, ...withHalves(halves) }),
        ),
    abortUpload: (workspaceId, uploadId) =>
        unwrapDrive(api().uploads({ id: uploadId }).abort.post({ workspaceId })),
    beginUploads: (workspaceId, input) =>
        unwrapDrive(api().uploads['begin-batch'].post({ workspaceId, ...input })),
    completeUploads: (workspaceId, uploads) =>
        unwrapDrive(api().uploads['complete-batch'].post({ workspaceId, uploads })),
    attachUploads: (workspaceId, uploads) =>
        unwrapDrive(api().uploads['attach-batch'].post({ workspaceId, uploads })),
    thumbnailUrls: (workspaceId, versionIds) => {
        const token = viaLink(workspaceId);
        if (token) return linkApi.thumbnailUrls(token, versionIds);
        const reportId = viaReport(workspaceId);
        if (reportId) return reportApi.thumbnailUrls(reportId, versionIds);
        return several(
            unwrapDrive(
                api().thumbnails.get({ query: { workspaceId, versions: versionIds.join(',') } }),
            ),
        );
    },
    downloadUrls: (workspaceId, versionIds, hashes) => {
        const token = viaLink(workspaceId);
        if (token) return linkApi.downloadUrls(token, versionIds, hashes);
        const reportId = viaReport(workspaceId);
        if (reportId) {
            const held = versionIds.flatMap((id) => {
                const found = evidenceUrl(id);
                return found ? [{ versionId: id, url: found.url, expiresAt: found.expiresAt }] : [];
            });
            if (held.length === versionIds.length)
                return Promise.resolve({ urls: held, urlExpiresAt: held[0]!.expiresAt });
            return reportApi.downloadUrls(reportId, versionIds, hashes);
        }
        return several(
            unwrapDrive(
                api().versions.urls.post({ workspaceId, versionIds, ...withHashes(hashes) }),
            ),
        );
    },
    downloadUrl: (workspaceId, versionId, hashes) => {
        const token = viaLink(workspaceId);
        if (token) return linkApi.downloadUrl(token, versionId, hashes);
        const reportId = viaReport(workspaceId);
        if (reportId)
            return reportApi.downloadUrl(reportId, versionId, hashes).then((issued) => {
                const held = evidenceUrl(versionId);
                if (!held) return issued;
                const at = { ...issued, urlExpiresAt: held.expiresAt };
                if ('url' in at) return { ...at, url: held.url };
                // The copy is one object, however the file's own was cut; the list is the file's.
                const bytes = issued.version.ciphertextSize;
                return { ...at, pieces: [{ url: held.url, from: '0', bytes }] };
            });
        return single(
            unwrapDrive(
                api()
                    .versions({ id: versionId })
                    .url.get({ query: { workspaceId, ...(hashes && WITH_HASHES) } }),
            ),
        );
    },
    purge: (workspaceId, nodeId, waiting) =>
        unwrapDrive(api().nodes({ id: nodeId }).delete({ workspaceId, waiting })),
    storageBreakdown: (workspaceId) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).storage.get()),
    discardSupersededVersions: (workspaceId, upTo) =>
        unwrapDrive(
            api()
                .workspaces({ id: workspaceId })
                .versions['discard-superseded'].post(upTo === undefined ? {} : { upTo }),
        ),
    versionTime: (workspaceId) =>
        unwrapDrive(api().workspaces({ id: workspaceId })['version-time'].get()),
    shorterVersionTime: (workspaceId, keep) =>
        unwrapDrive(
            api().workspaces({ id: workspaceId })['version-time'].shorter.get({ query: { keep } }),
        ),
    chooseVersionTime: (workspaceId, keep) =>
        unwrapDrive(api().workspaces({ id: workspaceId })['version-time'].put({ keep })),
    emptyTrash: (workspaceId, counted) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).trash.empty.post(counted)),
    copy: (workspaceId, sourceNodeId, input, halves) =>
        unwrapDrive(
            api()
                .nodes({ id: sourceNodeId })
                .copy.post({ workspaceId, ...input, ...withHalves(halves) }),
        ),
    versions: (workspaceId, nodeId) =>
        unwrapDrive(api().nodes({ id: nodeId }).versions.get({ query: { workspaceId } })),
    restoreVersion: (workspaceId, versionId) =>
        unwrapDrive(api().versions({ id: versionId }).restore.post({ workspaceId })),
    history: (workspaceId, nodeId, after, listsOnce) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .history.get({
                    query: {
                        workspaceId,
                        ...(after ? { after } : {}),
                        ...(listsOnce ? { lists: 'once' as const } : {}),
                    },
                }),
        ),
    discardHistory: (workspaceId, nodeId, currentId, seen) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .history.beneath({ currentId })
                .delete({ workspaceId, ...seen }),
        ),
    restoreVersions: (workspaceId, files, halves) =>
        unwrapDrive(
            api()
                .workspaces({ id: workspaceId })
                .versions.restore.post({ files, ...withHalves(halves) }),
        ),
    removeUnsharedCopy: (workspaceId, nodeId, versionId, created) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                ['while-only']({ versionId })
                .delete({ workspaceId, ...created }),
        ),
    discardVersion: (workspaceId, versionId, whileCurrent) =>
        unwrapDrive(
            whileCurrent
                ? api()
                      .versions({ id: versionId })
                      .beneath({ currentId: whileCurrent })
                      .delete({ workspaceId })
                : api().versions({ id: versionId }).delete({ workspaceId }),
        ),
    share: (workspaceId, nodeId, input) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .shares.post({ workspaceId, ...input }),
        ),
    shareVersion: (workspaceId, nodeId, versionId, input) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .versions({ versionId })
                .shares.post({ workspaceId, ...input }),
        ),
    nodeShares: (workspaceId, nodeId) =>
        unwrapDrive(api().nodes({ id: nodeId }).shares.get({ query: { workspaceId } })),
    revokeShare: (workspaceId, shareId) =>
        unwrapDrive(api().shares({ id: shareId }).delete({ workspaceId })),
    resealShare: (workspaceId, shareId, input) =>
        unwrapDrive(
            api()
                .shares({ id: shareId })
                .envelope.put({ workspaceId, ...input }),
        ),
    sharedWithMe: async () => receivedShares(await unwrapDrive(api().shares.received.get())),
    sharedByMe: async () => givenShares(await unwrapDrive(api().shares.given.get())),
    createLink: (workspaceId, nodeId, input) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .links.post({ workspaceId, ...input }),
        ),
    createVersionLink: (workspaceId, nodeId, versionId, input) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .versions({ versionId })
                .links.post({ workspaceId, ...input }),
        ),
    nodeLinks: (workspaceId, nodeId) =>
        unwrapDrive(api().nodes({ id: nodeId }).links.get({ query: { workspaceId } })),
    updateLink: (workspaceId, linkId, input) =>
        unwrapDrive(
            api()
                .links({ id: linkId })
                .patch({ workspaceId, ...input }),
        ),
    revokeLink: (workspaceId, linkId) =>
        unwrapDrive(api().links({ id: linkId }).delete({ workspaceId })),
    createAddLink: (workspaceId, nodeId, input) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                ['add-links'].post({ workspaceId, ...input }),
        ),
    addLinks: (workspaceId, nodeId) =>
        unwrapDrive(api().nodes({ id: nodeId })['add-links'].get({ query: { workspaceId } })),
    driveAddLinks: (workspaceId) =>
        unwrapDrive(api().workspaces({ id: workspaceId })['add-links'].get()),
    loseAddLink: (workspaceId, linkId, documentVersion) =>
        unwrapDrive(api()['add-links']({ id: linkId }).lost.post({ workspaceId, documentVersion })),
    keepAddLink: (workspaceId, linkId, since) =>
        unwrapDrive(api()['add-links']({ id: linkId }).keep.post({ workspaceId, since })),
    myAddLinks: () => unwrapDrive(api()['add-links'].mine.get()),
    updateAddLink: (workspaceId, linkId, input) =>
        unwrapDrive(
            api()
                ['add-links']({ id: linkId })
                .patch({ workspaceId, ...input }),
        ),
    stopAddLink: (workspaceId, linkId, since) =>
        unwrapDrive(api()['add-links']({ id: linkId }).delete({ workspaceId, since })),
    undoAddLink: (workspaceId, linkId, waitingUntil, since) =>
        unwrapDrive(
            api()['add-links']({ id: linkId }).undo.post({ workspaceId, waitingUntil, since }),
        ),
    waitingFiles: async (after, everyone) => {
        const page = await unwrapDrive(
            api()['add-links'].waiting.get({
                query: { ...(after ? { after } : {}), ...(everyone ? { everyone: '1' } : {}) },
            }),
        );
        // None is left out: what waits is shown, and one whose address this app doesn't know is read from nowhere,
        // so it can't be proven and goes on waiting.
        const files = page.files.map((each) => (known(each) ? each : { ...each, pieces: [] }));
        return { ...page, files };
    },
    waitingCounts: (trash) =>
        unwrapDrive(
            api()['add-links'].waiting.counts.get({
                query: trash ? { trash: trash.workspaceId, upTo: trash.upTo } : {},
            }),
        ),
    takeIn: (workspaceId, readBack, files, halves) =>
        unwrapDrive(
            api()['add-links'].waiting['take-in'].post({
                workspaceId,
                files,
                ...(readBack ? { readBack } : {}),
                ...withHalves(halves),
            }),
        ),
    closeTaken: (workspaceId, files) =>
        unwrapDrive(api()['add-links'].waiting.close.post({ workspaceId, files })),
    deleteWaiting: (workspaceId, linkId, id) =>
        unwrapDrive(
            api()['add-links']({ id: linkId }).waiting({ fileId: id }).delete({ workspaceId }),
        ),
    trashListing: (workspaceId, after) =>
        unwrapDrive(
            api()
                .workspaces({ id: workspaceId })
                .trash.get({ query: after ? { after } : {} }),
        ),
    document: (workspaceId, kind) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).documents({ kind }).get()),
    putDocument: (workspaceId, kind, input) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).documents({ kind }).put(input)),
    changes: (workspaceId, since, limit) =>
        unwrapDrive(
            api()
                .workspaces({ id: workspaceId })
                .changes.get({ query: limit ? { since, limit } : { since } }),
        ),
    shareChanges: (shareId, cursor) =>
        unwrapDrive(
            api()
                .shares({ id: shareId })
                .changes.get({ query: cursor ? { cursor } : {} }),
        ),
    kept: (workspaceId, query) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).kept.get({ query })),
    checkCopies: (workspaceId, input) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).copies.check.post(input)),
    checkMoveOut: (workspaceId, nodeIds) =>
        unwrapDrive(api().workspaces({ id: workspaceId })['move-out'].check.post({ nodeIds })),
    confirmKept: (workspaceId, items) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).kept.confirm.post({ items })),
    replaced: (workspaceId, ask) => {
        const { replaced } = api().workspaces({ id: workspaceId });
        return unwrapDrive('items' in ask ? replaced.look.post(ask) : replaced.get({ query: ask }));
    },
    confirmReplaced: (workspaceId, items) =>
        unwrapDrive(
            api().workspaces({ id: workspaceId }).replaced.confirm.post({ items, pastKeys: true }),
        ),
    signatureHalves: (workspaceId, ids, signal) =>
        unwrapDrive(
            api()
                .workspaces({ id: workspaceId })
                ['signature-halves'].post({ ids }, { fetch: { signal } }),
        ),
    writers: (workspaceId, records, signal) =>
        unwrapDrive(
            api().workspaces({ id: workspaceId }).writers.post(records, { fetch: { signal } }),
        ),
    rekeysDue: (workspaceId) => unwrapDrive(api().workspaces({ id: workspaceId }).rekeys.get()),
    workspaceGrants: (workspaceId) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).grants.get()),
    startRotation: (workspaceId, nodeId, options = {}) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .rotation.post({ workspaceId, ...options }),
        ),
    rotationWork: (workspaceId, nodeId, after) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .rotation.work.get({
                    query: { workspaceId, ...(after ? { after } : {}), ...KNOWS },
                }),
        ),
    rotateNodes: (workspaceId, nodeId, nodes, halves) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .rotation.nodes.post(
                    { workspaceId, nodes, ...withHalves(halves) },
                    { query: KNOWS },
                ),
        ),
    rotationItems: (workspaceId, nodeId, items) =>
        unwrapDrive(
            api()
                .nodes({ id: nodeId })
                .rotation.items.post({ workspaceId, items }, { query: KNOWS }),
        ),
    freezeNodes: (workspaceId, nodeId, nodes) =>
        unwrapDrive(api().nodes({ id: nodeId }).rotation.freeze.post({ workspaceId, nodes })),
    lookAt: (workspaceId, ask) =>
        unwrapDrive(api().workspaces({ id: workspaceId }).kept.look.post(ask)),
    reportOperators: () => unwrapDrive(api().reports.operators.get()),
    report: (input) => unwrapDrive(api().reports.post(input)),
};

/*
 * Fast-open rule 9 (docs/fast-open-design.md): every Drive write this browser sends is asked of
 * the write gate first, classed by its route (@hushos/drive/write-gate DRIVE_ROUTES). Each Drive
 * client registers with it (lib/drive/drive.ts, lib/families/spaces.ts) and refuses a write to the
 * workspace whose rows it drew from the device until its feed is at the server's head.
 */
export const writeGate = createWriteGate();
/* Who signs here (lib/drive/drive.ts): the worker with this account's identity open. */
let ownSignatures: OwnSignatures | null = null;
export function signWith(own: OwnSignatures) {
    ownSignatures = own;
}
export const driveApi: DriveApi = writeGate.wrap(
    serverApi,
    signing(() => ownSignatures),
);

/* A link's visitor routes take no session, and are sent none; the token goes in a header, never the path. */
export const visitorCapabilities = () => unwrapDrive(anonymousApiClient().drive.capabilities.get());
const linkRoutes = () => anonymousApiClient().drive.links;
const linkHeaders = (token: string) => ({ headers: { [LINK_TOKEN_HEADER]: token } });
export const linkApi: LinkApi = {
    open: (token) => unwrapDrive(linkRoutes().open.get(linkHeaders(token))),
    children: (token, parentId, after) =>
        unwrapDrive(
            linkRoutes()
                .nodes({ nodeId: parentId })
                .children.get({ ...linkHeaders(token), query: after ? { after } : {} }),
        ),
    downloadUrl: (token, versionId, hashes) =>
        single(
            unwrapDrive(
                linkRoutes()
                    .versions({ versionId })
                    .url.get({ ...linkHeaders(token), ...(hashes && { query: WITH_HASHES }) }),
            ),
        ),
    downloadUrls: (token, versionIds, hashes) =>
        several(
            unwrapDrive(
                linkRoutes().versions.urls.post(
                    { versionIds, ...withHashes(hashes) },
                    linkHeaders(token),
                ),
            ),
        ),
    thumbnailUrls: (token, versionIds) =>
        several(
            unwrapDrive(
                linkRoutes().thumbnails.get({
                    ...linkHeaders(token),
                    query: { versions: versionIds.join(',') },
                }),
            ),
        ),
};

/* The page of a link that lets people add files: no session either, and the token in the same header. */
const addPage = () => anonymousApiClient().drive['add-links'];
export const addPageApi: AddPageApi = {
    open: (token) => unwrapDrive(addPage().open.get(linkHeaders(token))),
    visit: (token, input) => unwrapDrive(addPage().visits.post(input, linkHeaders(token))),
    begin: (token, input) => unwrapDrive(addPage().files.post(input, linkHeaders(token))),
    partUrls: (token, id, input) =>
        unwrapDrive(addPage().files({ id }).parts.post(input, linkHeaders(token))),
    complete: (token, id, input) =>
        unwrapDrive(addPage().files({ id }).complete.post(input, linkHeaders(token))),
    cancel: (token, id, input) =>
        unwrapDrive(addPage().files({ id }).delete(input, linkHeaders(token))),
    // With the session where there is one: the report is then theirs, as one of an item is.
    report: (token, input) =>
        unwrapDrive(apiClient().drive['add-links'].reports.post(input, linkHeaders(token))),
};

const admin = () => apiClient().admin;
export const reportApi: ReportApi = {
    list: (filter) =>
        unwrapDrive(
            admin().reports.get({
                query: {
                    ...(filter.status ? { status: filter.status } : {}),
                    ...(filter.category ? { category: filter.category } : {}),
                },
            }),
        ),
    get: (reportId) => unwrapDrive(admin().reports({ id: reportId }).get()),
    open: (reportId) => unwrapDrive(admin().reports({ id: reportId }).open.post({})),
    children: (reportId, parentId) =>
        unwrapDrive(admin().reports({ id: reportId }).nodes({ nodeId: parentId }).children.get()),
    downloadUrl: (reportId, versionId, hashes) =>
        single(
            unwrapDrive(
                admin()
                    .reports({ id: reportId })
                    .versions({ versionId })
                    .url.get(...(hashes ? [{ query: WITH_HASHES }] : [])),
            ),
        ),
    downloadUrls: (reportId, versionIds, hashes) =>
        several(
            unwrapDrive(
                admin()
                    .reports({ id: reportId })
                    .versions.urls.post({ versionIds, ...withHashes(hashes) }),
            ),
        ),
    removal: (reportId, nodeIds) =>
        unwrapDrive(admin().reports({ id: reportId }).removal.post({ nodeIds })),
    resolve: (reportId, resolution) =>
        unwrapDrive(admin().reports({ id: reportId }).resolve.post(resolution)),
    hold: (reportId, held) => unwrapDrive(admin().reports({ id: reportId }).hold.post({ held })),
    reopen: (reportId) => unwrapDrive(admin().reports({ id: reportId }).reopen.post({})),
    suspendUploader: (reportId, suspended) =>
        unwrapDrive(admin().reports({ id: reportId }).uploader.post({ suspended })),
    note: (reportId, note) => unwrapDrive(admin().reports({ id: reportId }).notes.post({ note })),
    thumbnailUrls: (reportId, versionIds) =>
        several(
            unwrapDrive(
                admin()
                    .reports({ id: reportId })
                    .thumbnails.get({ query: { versions: versionIds.join(',') } }),
            ),
        ),
    requestEvidence: (reportId) => unwrapDrive(admin().reports({ id: reportId }).evidence.post({})),
    evidenceRequest: (reportId, requestId) =>
        unwrapDrive(admin().reports({ id: reportId }).evidence({ requestId }).get()),
    recordPacket: (reportId) => unwrapDrive(admin().reports({ id: reportId }).packet.post({})),
    keyHolders: (reportId) => unwrapDrive(admin().reports({ id: reportId }).keys.get()),
    reseal: (reportId, keys) => unwrapDrive(admin().reports({ id: reportId }).keys.post({ keys })),
};
