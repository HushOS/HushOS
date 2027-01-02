import { DriveApiError, type DriveApi } from './api';

/*
 * Fast-open rule 9 on the web (docs/fast-open-design.md): rows drawn from the device are for
 * showing, never for writing. Every Drive request the browser sends goes through one DriveApi
 * object; the gate wraps it once, so a request that changes anything is refused while a client
 * that drew rows from the device's copy (or built its catalogue) for that workspace isn't at the
 * server's head. Requests are classed by method (one route each), never by caller.
 */

/* What a refused write says. Asked again once the feed has caught up, it goes. */
export const ROW_UNSETTLED = 'This folder changed on another device. Try again.';
/* The same when no such change was heard of and the feed is out of reach. */
export const NOT_CAUGHT_UP =
    'This folder isn’t up to date yet. Check your connection and try again.';
/* The same while the folder still opens, and nothing has failed: no word of a connection that is fine. */
export const STILL_CATCHING_UP = 'Still catching up. Try again in a moment.';

/*
 * How long queued work waits out a key change before it fails and says so: one that has not finished
 * in half an hour has stalled, and the person is told rather than left with work that never moves.
 */
export const KEY_CHANGE_GIVE_UP_MS = 30 * 60_000;

/*
 * What queued work waiting for the feed says when its place's client closes first: that place's
 * only, never read as a lock of everything (a family folder let go of leaves other uploads alone).
 */
export const DRIVE_CLOSED = 'This place closed before the change was sent. Try again.';

/*
 * A write the gate kept: nothing of it left the browser. Every caller's rollback reads it as a
 * definite "not sent" (`isUnsent`), never as a request that may have landed: a stop puts the ledger
 * back, a family grant queues no removal, a save run counts nothing as maybe made.
 */
export class WriteRefused extends Error {
    readonly unsent = true;
    constructor(message = ROW_UNSETTLED) {
        super(message);
        this.name = 'WriteRefused';
    }
}
/* Errors thrown before a request left, at its dispatch boundary (`dispatch`): unsent too. */
const unsentErrors = new WeakSet<object>();
/* Kept back for the feed alone: asked again once it has caught up, it goes. */
export function isBehind(error: unknown) {
    return error instanceof WriteRefused && error.message !== DRIVE_CLOSED;
}
export function isUnsent(error: unknown) {
    return error instanceof WriteRefused || (error instanceof Object && unsentErrors.has(error));
}
/*
 * Whether a write whose request went out was definitely not made: the server answered that it refused
 * it. Anything else (no answer, a server error, a timeout, an answer that can't be read) may have made
 * it.
 */
export function grantRefused(error: unknown) {
    // Kept back by the write gate: it never left the browser.
    if (isUnsent(error)) return true;
    return (
        error instanceof DriveApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
    );
}
/* `error`, read as unsent from now on (`isUnsent`); itself, so callers keep what they caught. */
export function markUnsent<E>(error: E) {
    if (error instanceof Object) unsentErrors.add(error);
    return error;
}

/*
 * Writes the gate brings no news in for before they resolve: none changes an item (an upload begun
 * and its parts change nothing until it completes; documents, a rotation started, an earlier version discarded, a
 * share or link ended, a link for adding files made, changed, shut or stopped, what waits deleted, a report), or the caller does it once its own work settles (a rotation's batch
 * its keys, a new share or link its ledger entry: DriveClient `fileOwn`).
 */
const UNFILED: ReadonlySet<string> = new Set<keyof DriveApi>([
    'beginUpload',
    'uploadParts',
    'putDocument',
    'startRotation',
    'rotateNodes',
    'discardVersion',
    'discardSupersededVersions',
    'share',
    'shareVersion',
    'createLink',
    'createVersionLink',
    'revokeShare',
    'revokeLink',
    'createAddLink',
    'updateAddLink',
    'stopAddLink',
    'keepAddLink',
    'loseAddLink',
    'deleteWaiting',
    'report',
]);

/*
 * Writes whose reply names every change they made, by its number, and nothing else: the server takes
 * one number for each item a write changes, and none when it changes none (packages/db nextChangeSeq).
 * Any other reply says only where the server stands at least: a listing of items as they are
 * (`rotationWork`), or one that counts what went without naming it (`emptyTrash`).
 */
const NAMES_ITS_CHANGES: ReadonlySet<string> = new Set<keyof DriveApi>([
    'createFolders',
    'rename',
    'move',
    'trash',
    'restore',
    'trashBatch',
    'restoreBatch',
    'purgeBatch',
    'purgeMade',
    'purgeFrozen',
    'copy',
    'restoreVersion',
    'restoreVersions',
    'completeUpload',
    'attachUpload',
    'share',
    'shareVersion',
    'resealShare',
    'createLink',
    'createVersionLink',
    'updateLink',
]);

/*
 * What a write names that may be exempt while behind, because this session made it: items (a removal
 * of every one of them), or the upload it completes. Null for none: it wraps under, or changes,
 * something it doesn't name.
 */
export type Naming = { items: readonly string[] } | { upload: string } | null;
/* A place a write touches: its workspace, and what it names there. */
export type Touch = readonly [workspaceId: string, naming: Naming];

type Args<K extends keyof DriveApi> = Parameters<DriveApi[K]>;
export type Route<K extends keyof DriveApi> =
    /* Changes nothing on the server. */
    | { kind: 'read' }
    /* Changes something: refused unless every place it touches is at the head, or all it names was made here. */
    | { kind: 'write'; touches: (...args: Args<K>) => readonly Touch[] }
    /* Sent whatever the feed, for the reason given. */
    | { kind: 'exempt'; why: string };

const read = { kind: 'read' } as const;
/* A write in its workspace (the first argument) that names no item it could be exempt for. */
const whole = {
    kind: 'write',
    touches: (workspaceId: string): readonly Touch[] => [[workspaceId, null]],
} as const;
function naming<K extends keyof DriveApi>(
    ids: (...args: Args<K>) => readonly string[] | null,
): Route<K> {
    return {
        kind: 'write',
        touches: (...args) => {
            const items = ids(...args);
            return [[args[0] as string, items && { items }]];
        },
    };
}

/*
 * Every DriveApi method, classed. Typed over the interface, so a method added to DriveApi without
 * a class here does not compile; apps/web's drive-api test checks each class against the HTTP
 * method its route is sent with.
 */
export const DRIVE_ROUTES: { [K in keyof DriveApi]: Route<K> } = {
    // Reads: listings, feeds, URLs to fetch or put bytes at, histories, who can open what.
    capabilities: read,
    workspace: read,
    children: read,
    trashListing: read,
    storageBreakdown: read,
    versions: read,
    history: read,
    versionTime: read,
    shorterVersionTime: read,
    nodeShares: read,
    nodeLinks: read,
    addLinks: read,
    driveAddLinks: read,
    myAddLinks: read,
    waitingFiles: read,
    waitingCounts: read,
    sharedWithMe: read,
    sharedByMe: read,
    changes: read,
    shareChanges: read,
    document: read,
    rekeysDue: read,
    signatureHalves: read,
    writers: read,
    workspaceGrants: read,
    reportOperators: read,
    kept: read,
    // Sent by POST for the length of its list.
    lookAt: read,
    replaced: read,
    // Sent by POST for the length of its list.
    checkCopies: read,
    // Sent by POST for the length of its list.
    checkMoveOut: read,
    // Sent by POST for the length of its list.
    rotationItems: read,
    downloadUrl: read,
    // Sent by POST for the length of its list; signs URLs and stores nothing.
    downloadUrls: read,
    thumbnailUrls: read,
    uploadState: read,
    // Signs URLs for an upload already begun, and at most gives that longer.
    uploadPartUrls: read,

    // Writes.
    createRoot: whole,
    // Wraps new keys under its parents: never exempt (the created-ids exemption only removes).
    createFolders: whole,
    rename: whole,
    move: whole,
    trash: naming((_, nodeId) => [nodeId]),
    // Put back at the top folder, it is wrapped under a key the request doesn't name.
    restore: naming((_, nodeId, toRoot) => (toRoot ? null : [nodeId])),
    trashBatch: naming((_, nodeIds) => nodeIds),
    restoreBatch: naming((_, nodeIds) => nodeIds),
    purgeBatch: naming((_, nodeIds) => nodeIds),
    purgeMade: naming((_, made) => made.map((item) => item.id)),
    purgeFrozen: naming((_, frozen) => [frozen.id]),
    purge: naming((_, nodeId) => [nodeId]),
    emptyTrash: whole,
    discardSupersededVersions: whole,
    chooseVersionTime: whole,
    discardHistory: naming((_, nodeId) => [nodeId]),
    copy: whole,
    restoreVersion: whole,
    restoreVersions: naming((_, files) => files.map((file) => file.nodeId)),
    removeUnsharedCopy: naming((_, nodeId) => [nodeId]),
    discardVersion: whole,
    share: whole,
    shareVersion: whole,
    resealShare: whole,
    revokeShare: whole,
    createLink: whole,
    createVersionLink: whole,
    updateLink: whole,
    revokeLink: whole,
    createAddLink: whole,
    updateAddLink: whole,
    stopAddLink: whole,
    keepAddLink: whole,
    loseAddLink: whole,
    undoAddLink: whole,
    takeIn: whole,
    closeTaken: whole,
    deleteWaiting: whole,
    putDocument: whole,
    startRotation: whole,
    rotateNodes: whole,
    freezeNodes: whole,
    // A GET, but its first empty page finishes the rotation on the server (rotationWork ->
    // finishRotation), clearing the previous envelopes: a key-management write.
    rotationWork: whole,
    report: { kind: 'write', touches: (input) => [[input.workspaceId, null]] },
    beginUpload: {
        kind: 'write',
        touches: (workspaceId, input): readonly Touch[] => [
            [workspaceId, null],
            // A move across places: the file it moves, in the workspace it leaves. Its completion (or
            // attach) deletes that file only if nothing has changed it since: the server keeps the
            // number of its last change from here (moveStanding).
            ...(input.moveOf
                ? [[input.moveOf.workspaceId, { items: [input.moveOf.nodeId] }] as const]
                : []),
        ],
    },
    // Both for an upload whose begin went through the gate: exempt when this session began it.
    uploadParts: {
        kind: 'write',
        touches: (workspaceId, upload): readonly Touch[] => [[workspaceId, { upload }]],
    },
    completeUpload: {
        kind: 'write',
        touches: (workspaceId, upload): readonly Touch[] => [[workspaceId, { upload }]],
    },
    // Wraps the content key again, under keys the request doesn't name.
    attachUpload: whole,
    // A phone's backup sends these; the web has no use for them.
    beginUploads: whole,
    completeUploads: whole,
    attachUploads: whole,
    allocateEpochs: {
        kind: 'exempt',
        why: 'takes unused key numbers and nothing else; what is sealed and sent with them is asked of the gate itself',
    },
    confirmKept: {
        kind: 'exempt',
        why: 'changes no item and wraps no key; each is named with its change number, which the server checks',
    },
    confirmReplaced: {
        kind: 'exempt',
        why: 'changes no item and wraps no key; each is named with its change number, which the server checks',
    },
    abortUpload: {
        kind: 'exempt',
        why: 'drops an upload this device began, wraps no key and touches no item; it is what a lock’s and a sign-out’s clean-up send',
    },
};

/*
 * A client that draws rows from the device: says whether a write to `workspaceId` naming `naming` may
 * go now (null) or why not, and hears what this session did there.
 */
export type WriteGateSource = {
    writeRefusal(workspaceId: string, naming: Naming): string | null;
    /* Which session of the source this is: an answer to a request of another is dropped. */
    session?(): unknown;
    /* Items this session made, and the upload it began. */
    noteMade(workspaceId: string, made: { items: readonly string[]; upload?: string }): void;
    /* The change numbers a write's reply names; `mine` when they are exactly the changes it made. */
    noteChanged?(workspaceId: string, seqs: readonly number[], mine: boolean): void;
    /* Brings in the news of a write that landed, where it can't be told from the reply (`named`). */
    fileOwn?(workspaceId: string, named: boolean): Promise<unknown>;
};

/*
 * How an admitted write leaves. `run` is what the caller does first, if anything; `check` refuses it, and is asked
 * right before each time it is sent, with no wait in between.
 */
export type Leaving = { run?: () => Promise<void>; check: () => void };
export type Sending = (
    method: keyof DriveApi,
    args: unknown[],
    send: (...args: unknown[]) => Promise<unknown>,
    leaving: Leaving,
) => Promise<unknown>;
export const sendAsGiven: Sending = async (_method, args, send, { run, check }) => {
    if (run) await run();
    check();
    return send(...args);
};

export type WriteGate = ReturnType<typeof createWriteGate>;

export function createWriteGate() {
    const sources = new Set<WriteGateSource>();
    function register(source: WriteGateSource) {
        sources.add(source);
        return () => void sources.delete(source);
    }
    /* Why a write touching these places may not go now, or null. */
    function refusal(touches: readonly Touch[]) {
        for (const [workspaceId, naming] of touches)
            for (const source of sources) {
                const refused = source.writeRefusal(workspaceId, naming);
                if (refused) return refused;
            }
        return null;
    }
    /* The sources as a request is made, each with its session then: only those still in it hear its answer. */
    type Asked = { source: WriteGateSource; session: unknown }[];
    const still = (asked: Asked) =>
        asked.flatMap(({ source, session }) =>
            sources.has(source) && source.session?.() === session ? [source] : [],
        );
    /*
     * The change numbers a write's reply names, told to the sources: this session's own when they are
     * exactly what it changed (NAMES_ITS_CHANGES). An upload's completion sent again after its answer
     * was lost is not: it answers with the file as it is by then, maybe changed by someone else, and
     * says so (`published` false). Whether the reply said all it changed.
     */
    function heardReply(
        asked: Asked,
        method: keyof DriveApi,
        workspaceId: string,
        result: unknown,
    ) {
        if (!result || typeof result !== 'object') return false;
        const reply = result as Partial<
            Record<'node' | 'nodes' | 'results' | 'changeSeq' | 'status' | 'published', unknown>
        >;
        const listed = (value: unknown) => (Array.isArray(value) ? value : []);
        const rows = [reply, reply.node, ...listed(reply.nodes), ...listed(reply.results)];
        const seqs = rows.flatMap((row) => {
            const seq = (row as { changeSeq?: unknown } | null | undefined)?.changeSeq;
            return typeof seq === 'number' ? [seq] : [];
        });
        const mine =
            NAMES_ITS_CHANGES.has(method) &&
            (reply.status !== 'completed' || reply.published === true);
        if (seqs.length)
            for (const source of still(asked)) source.noteChanged?.(workspaceId, seqs, mine);
        // It isn't all that it changed where nobody heard of one of them.
        if (listed(reply.results).some((each) => each?.status === 'unanswered')) return false;
        // Nothing changed is said too (`changeSeq` null: a link's end date).
        return mine && (seqs.length > 0 || reply.changeSeq === null);
    }
    /*
     * Exemption: what this session made itself (new folders, copies, uploads' new files) may be removed
     * while behind, so a save run's clean-up can remove its own outputs, and an upload it began may be
     * completed. Learnt from the server's answers, so nothing a caller forgets can miss it.
     */
    function learn(asked: Asked, method: keyof DriveApi, args: unknown[], result: unknown) {
        const workspaceId = args[0] as string;
        // Only ids minted in the request that the reply names back, in the workspace asked: a reply
        // naming anything else is no answer (the caller refuses it) and exempts nothing.
        const made = (
            minted: readonly string[],
            replied: readonly { id: string; workspaceId?: string }[],
            upload?: string,
        ) => {
            const items = minted.filter((id) =>
                replied.some(
                    (node) => node.id === id && (node.workspaceId ?? workspaceId) === workspaceId,
                ),
            );
            for (const source of still(asked)) source.noteMade(workspaceId, { items, upload });
        };
        if (method === 'createFolders') {
            const folders = args[1] as Args<'createFolders'>[1];
            const { nodes } = result as Awaited<ReturnType<DriveApi['createFolders']>>;
            made(
                folders.map((folder) => folder.id),
                nodes,
            );
        } else if (method === 'copy') {
            const input = args[2] as Args<'copy'>[2];
            const { node } = result as Awaited<ReturnType<DriveApi['copy']>>;
            made([input.node.id], [node]);
        } else if (method === 'beginUpload') {
            const { upload } = result as Awaited<ReturnType<DriveApi['beginUpload']>>;
            const { node } = args[1] as Args<'beginUpload'>[1];
            made(node.existing ? [] : [node.id], [{ id: upload.nodeId }], upload.id);
        } else if (method === 'attachUpload') {
            // Published as a new sibling under an id minted here; a same-node attach makes nothing.
            const input = args[2] as Args<'attachUpload'>[2];
            const { node } = result as Awaited<ReturnType<DriveApi['attachUpload']>>;
            if (input.mode === 'sibling' && node) made([input.node.id], [node]);
        }
    }
    /*
     * What runs at the dispatch boundary of the next gated write called (`dispatch`): once the gate
     * has let it through, and then the request goes with no wait for the feed in between.
     */
    let atDispatch: {
        run?: () => void | Promise<void>;
        check?: () => void;
        commits: boolean;
    } | null = null;
    const wrapped = new WeakSet<object>();
    /* `api` with every write asked of the gate first: refused, nothing is sent. `sending` signs what leaves. */
    function wrap(api: DriveApi, sending: Sending = sendAsGiven): DriveApi {
        const gated = {} as Record<string, unknown>;
        for (const method of Object.keys(DRIVE_ROUTES) as (keyof DriveApi)[]) {
            const route = DRIVE_ROUTES[method] as Route<keyof DriveApi>;
            // Looked up as sent: an api with methods set on it later is gated all the same.
            const send = (...args: unknown[]) =>
                Reflect.apply(api[method] as (...args: unknown[]) => Promise<unknown>, api, args);
            if (route.kind !== 'write') {
                gated[method] = send;
                continue;
            }
            const touches = route.touches as (...args: unknown[]) => readonly Touch[];
            gated[method] = async (...args: unknown[]) => {
                // Taken as the call is made: it belongs to this request.
                const beforeSend = atDispatch;
                atDispatch = null;
                const asked: Asked = [...sources].map((source) => ({
                    source,
                    session: source.session?.(),
                }));
                const places = touches(...args);
                // Never a wait for the feed inside an operation: behind, refused at once, unsent,
                // so the caller's own checks hold up to the send (docs/fast-open-design.md, rule 9).
                const refuse = () => {
                    const refused = refusal(places);
                    if (refused) throw new WriteRefused(refused);
                };
                refuse();
                // The caller's local side effects, only now it is admitted, and signed if it is to be;
                // then its final throwing checks (a cancel, a generation, a session, a family's write
                // state) with the head check and the send, synchronously: nothing changes between them
                // and the request leaving. What either throws leaves it unsent.
                const run = beforeSend?.run;
                const result = await sending(method, args, send, {
                    run:
                        run &&
                        (async () => {
                            try {
                                await run();
                            } catch (error) {
                                throw markUnsent(error);
                            }
                        }),
                    check: () => {
                        try {
                            beforeSend?.check?.();
                        } catch (error) {
                            throw markUnsent(error);
                        }
                        // Behind again meanwhile, it is refused unsent and the caller undoes what `run` did.
                        // Unless that commits the caller to sending (a stop's ledger entry taken out): then
                        // the request goes, as the person asked.
                        if (!beforeSend?.commits) refuse();
                    },
                });
                learn(asked, method, args, result);
                const named = heardReply(asked, method, args[0] as string, result);
                if (!UNFILED.has(method))
                    await Promise.all(
                        still(asked).map((source) =>
                            Promise.resolve(source.fileOwn?.(args[0] as string, named)).catch(
                                () => {},
                            ),
                        ),
                    );
                return result;
            };
        }
        const out = gated as unknown as DriveApi;
        wrapped.add(out);
        return out;
    }
    /* Whether `api` is one of this gate's (`wrap`): its writes are sent through `dispatch`. */
    function gates(api: object) {
        return wrapped.has(api);
    }
    /*
     * Sends a write (`send`, which must call one write of a gated api, synchronously) with the
     * caller's local side effects (`beforeSend`: a stop's ledger entry taken out) and final checks
     * (`check`: a stop, a Trash run's session and family) made at its real dispatch boundary, after
     * the gate has admitted it. What they throw leaves the request unsent (`isUnsent`).
     */
    function dispatch<T>(
        beforeSend: (() => void | Promise<void>) | undefined,
        send: () => Promise<T>,
        how: { commits?: boolean; check?: () => void } = {},
    ): Promise<T> {
        const hook = { run: beforeSend, check: how.check, commits: how.commits === true };
        atDispatch = hook;
        let sending: Promise<T>;
        try {
            sending = send();
        } finally {
            // Never left for a later write, whatever `send` did.
            const unused = atDispatch === hook;
            atDispatch = null;
            // `send` called no gated write (a caller's mistake): what it sent skipped the stop.
            if (unused) sending = Promise.reject(new Error('Nothing was sent through the gate.'));
        }
        return sending;
    }
    return { register, wrap, gates, dispatch };
}
