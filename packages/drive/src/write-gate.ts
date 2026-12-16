import type { DriveApi, MoveOf } from './api';

/*
 * Fast-open rule 9 on the web (docs/fast-open-design.md): rows drawn from the device are for
 * showing, never for writing. Every Drive request the browser sends goes through one DriveApi
 * object; the gate wraps it once, so a request that changes anything is refused while a client
 * that drew rows from the device's copy (or built its catalogue) for that workspace isn't at the
 * server's head. Requests are classed by method (one route each), never by caller.
 */

/* What a refused write says. Asked again once the feed has caught up, it goes. */
export const ROW_UNSETTLED = 'This folder changed on another device. Try again in a moment.';

/* What a write says when the client of its place closed (a lock, a family folder let go of) meanwhile. */
export const SESSION_ENDED = 'Unlock your account first.';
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
export function isUnsent(error: unknown) {
    return error instanceof WriteRefused || (error instanceof Object && unsentErrors.has(error));
}
/* `error`, read as unsent from now on (`isUnsent`); itself, so callers keep what they caught. */
export function markUnsent<E>(error: E) {
    if (error instanceof Object) unsentErrors.add(error);
    return error;
}

/*
 * Writes whose own news the gate doesn't file before they resolve: no change reaches the feed (an
 * upload begun has no change until it completes, epochs, documents, a rotation started), or the
 * caller files it once its worker state settles (a rotation's batch, `DriveClient` runRotation).
 */
const UNFILED: ReadonlySet<string> = new Set([
    'beginUpload',
    'allocateEpochs',
    'putDocument',
    'startRotation',
    'rotateNodes',
    // Shares and links aren't nodes: nothing to file, and a grant's ledger entry follows at once.
    'share',
    'shareVersion',
    'createLink',
    'createVersionLink',
    'updateLink',
    'revokeShare',
    'revokeLink',
    'resealShare',
]);

/* A place a write touches: its workspace, and the existing items it names (null: none that may be exempt). */
export type Touch = readonly [workspaceId: string, ids: readonly string[] | null];

type Args<K extends keyof DriveApi> = Parameters<DriveApi[K]>;
export type Route<K extends keyof DriveApi> =
    /* Changes nothing on the server. */
    | { kind: 'read' }
    /* Changes something: refused unless every place it touches is at the head, or all it names was made here. */
    | { kind: 'write'; touches: (...args: Args<K>) => readonly Touch[] }
    /* Sent whatever the feed, for the reason given. */
    | { kind: 'exempt'; why: string };

const read = { kind: 'read' } as const;
/* The file a move across places takes out of the workspace it leaves. */
const movedFrom = (moveOf: MoveOf | undefined): Touch[] =>
    moveOf ? [[moveOf.workspaceId, [moveOf.nodeId]]] : [];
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
        touches: (...args) => [[args[0] as string, ids(...args)]],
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
    nodeShares: read,
    nodeLinks: read,
    sharedWithMe: read,
    sharedByMe: read,
    changes: read,
    shareChanges: read,
    document: read,
    rekeysDue: read,
    workspaceGrants: read,
    reportOperators: read,
    downloadUrl: read,
    // Sent by POST for the length of its list; signs URLs and stores nothing.
    downloadUrls: read,
    thumbnailUrls: read,
    uploadState: read,
    // Signs URLs for an upload already begun; stores nothing.
    uploadPartUrls: read,

    // Writes.
    allocateEpochs: whole,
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
    purge: naming((_, nodeId) => [nodeId]),
    emptyTrash: whole,
    discardSupersededVersions: whole,
    copy: whole,
    restoreVersion: whole,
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
    putDocument: whole,
    startRotation: whole,
    rotateNodes: whole,
    // A GET, but its first empty page finishes the rotation on the server (rotationWork ->
    // finishRotation), clearing the previous envelopes: a key-management write.
    rotationWork: whole,
    report: { kind: 'write', touches: (input) => [[input.workspaceId, null]] },
    beginUpload: {
        kind: 'write',
        touches: (workspaceId, input): readonly Touch[] => [
            [workspaceId, null],
            // A move across places: the file it moves, in the workspace it leaves.
            ...movedFrom(input.moveOf),
        ],
    },
    // Ends an upload whose begin went through the gate: exempt when this session began it. A move
    // across places deletes its source here (settleMove), so the source's place is asked too.
    completeUpload: {
        kind: 'write',
        touches: (workspaceId, uploadId, _parts, moveOf): readonly Touch[] => [
            [workspaceId, [uploadId]],
            ...movedFrom(moveOf),
        ],
    },
    // Wraps the content key again, under keys the request doesn't name; a move's source as above.
    attachUpload: {
        kind: 'write',
        touches: (workspaceId, _uploadId, _input, moveOf): readonly Touch[] => [
            [workspaceId, null],
            ...movedFrom(moveOf),
        ],
    },
    abortUpload: {
        kind: 'exempt',
        why: 'drops an upload this device began, wraps no key and touches no item; it is what a lock’s and a sign-out’s clean-up send',
    },
};

/*
 * A client that draws rows from the device: says whether a write to `workspaceId` naming `ids` may
 * go now (null) or why not, and hears what this session made there.
 */
export type WriteGateSource = {
    writeRefusal(workspaceId: string, ids: readonly string[] | null): string | null;
    /* `stamp` is what `stamp()` said as the request was made: a reply for another session is dropped. */
    noteCreated(workspaceId: string, ids: readonly string[], stamp?: unknown): void;
    /* What this session's own write changed, as its reply says (a created item's later own change). */
    noteChanged?(
        workspaceId: string,
        nodes: readonly { id: string; changeSeq: number }[],
        stamp?: unknown,
        newest?: number,
    ): void;
    /* Which session of the source a request made now belongs to. */
    stamp?(): unknown;
    /* Whether it draws rows for this workspace: the write's place is its, as long as it stays open. */
    answersFor?(workspaceId: string): boolean;
    /* Files this workspace's feed now (after a write of this session), so its own news isn't news. */
    fileOwn?(workspaceId: string): Promise<unknown>;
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
        for (const [workspaceId, ids] of touches)
            for (const source of sources) {
                const refused = source.writeRefusal(workspaceId, ids);
                if (refused) return refused;
            }
        return null;
    }
    /* Told only to the sources registered as the request was made, each with its stamp then. */
    type Learners = { source: WriteGateSource; stamp: unknown }[];
    function created(learners: Learners, workspaceId: string, ids: readonly string[]) {
        if (!ids.length) return;
        for (const { source, stamp } of learners)
            if (sources.has(source)) source.noteCreated(workspaceId, ids, stamp);
    }
    /* The nodes a write's reply names, at the change it made: told to the sources asked with it. */
    function ownChanges(learners: Learners, workspaceId: unknown, result: unknown) {
        if (typeof workspaceId !== 'string' || !result || typeof result !== 'object') return;
        const reply = result as {
            node?: unknown;
            nodes?: unknown;
            results?: unknown;
            changeSeq?: unknown;
        };
        const listed = (value: unknown) => (Array.isArray(value) ? value : []);
        const named = [reply.node, ...listed(reply.nodes), ...listed(reply.results)].flatMap(
            (node) =>
                node &&
                typeof node === 'object' &&
                typeof (node as { id?: unknown }).id === 'string' &&
                typeof (node as { changeSeq?: unknown }).changeSeq === 'number'
                    ? [node as { id: string; changeSeq: number }]
                    : [],
        );
        const newest = typeof reply.changeSeq === 'number' ? reply.changeSeq : 0;
        if (!named.length && !newest) return;
        for (const { source, stamp } of learners)
            if (sources.has(source)) source.noteChanged?.(workspaceId, named, stamp, newest);
    }
    /*
     * Exemption: what this session made itself (new folders, copies, uploads' new files and the
     * uploads it began) may be written while behind, so a save run's clean-up can remove its own
     * outputs. Learnt from the server's answers, so nothing a caller forgets can miss it.
     */
    function learn(learners: Learners, method: keyof DriveApi, args: unknown[], result: unknown) {
        const workspaceId = args[0] as string;
        const note = (ids: readonly string[]) => created(learners, workspaceId, ids);
        // Only ids minted in the request that the reply names back, in the workspace asked: a reply
        // naming anything else is no answer (the caller refuses it) and exempts nothing.
        const echoed = (
            minted: readonly string[],
            replied: readonly { id: string; workspaceId?: string }[],
        ) =>
            minted.filter((id) =>
                replied.some(
                    (node) =>
                        node.id === id &&
                        (node.workspaceId === undefined || node.workspaceId === workspaceId),
                ),
            );
        if (method === 'createFolders') {
            const asked = args[1] as Args<'createFolders'>[1];
            const { nodes } = result as Awaited<ReturnType<DriveApi['createFolders']>>;
            note(
                echoed(
                    asked.map((folder) => folder.id),
                    nodes,
                ),
            );
        } else if (method === 'copy') {
            const input = args[2] as Args<'copy'>[2];
            const { node } = result as Awaited<ReturnType<DriveApi['copy']>>;
            note(echoed([input.node.id], [node]));
        } else if (method === 'beginUpload') {
            const { upload } = result as Awaited<ReturnType<DriveApi['beginUpload']>>;
            const input = args[1] as Args<'beginUpload'>[1];
            note([upload.id]);
            if (!input.node.existing && upload.nodeId === input.node.id) note([input.node.id]);
        } else if (method === 'attachUpload') {
            // Published as a new sibling under an id minted here; a same-node attach makes nothing.
            const input = args[2] as Args<'attachUpload'>[2];
            const { node } = result as Awaited<ReturnType<DriveApi['attachUpload']>>;
            if (input.mode === 'sibling' && node) note(echoed([input.node.id], [node]));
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
    /* `api` with every write asked of the gate first: refused, nothing is sent. */
    function wrap(api: DriveApi): DriveApi {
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
                const learners = [...sources].map((source) => ({
                    source,
                    stamp: source.stamp?.(),
                }));
                const places = touches(...args);
                // Never a wait for the feed inside an operation: behind, refused at once, unsent,
                // so the caller's own checks hold up to the send (docs/fast-open-design.md, rule 9).
                if (refusal(places)) throw new WriteRefused();
                // The clients answering for the places it touches, and their sessions now.
                const owners = learners.filter(({ source }) =>
                    places.some(([workspaceId]) => source.answersFor?.(workspaceId)),
                );
                if (beforeSend) {
                    // The caller's last checks and local side effects, only now it is admitted. It
                    // ends with its own throwing checks (a session, a family's write state, a cancel);
                    // what it throws leaves the request unsent.
                    try {
                        await beforeSend.run?.();
                        // The caller's final throwing checks (a cancel, a generation, a session, a
                        // family's write state), run synchronously with the head check and the send:
                        // nothing can change between them and the request leaving.
                        beforeSend.check?.();
                    } catch (error) {
                        throw markUnsent(error);
                    }
                    // Admitted again at once, nothing awaited between this and the send: behind
                    // again meanwhile, it is refused unsent and the caller undoes what the hook did.
                    // Unless what the hook did commits the caller to sending (a stop's ledger entry
                    // taken out): then the request goes, as the person asked.
                    if (!beforeSend.commits && refusal(places)) throw new WriteRefused();
                }
                const result = await send(...args);
                learn(learners, method, args, result);
                ownChanges(learners, args[0], result);
                // A route that makes no change in the feed has nothing of its own to file; a
                // rotation's batch is filed by its caller, once the worker's keys have settled.
                if (UNFILED.has(method)) return result;
                // Its own news filed before it resolves: the operation's next step finds its client
                // at the head, and a poll reporting this change later finds it filed (no news).
                await Promise.all(
                    owners.map(({ source }) =>
                        Promise.all(
                            places.map(([workspaceId]) =>
                                Promise.resolve(source.fileOwn?.(workspaceId)).catch(() => {}),
                            ),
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
     * Sends a write (`send`, which must call one write of a gated api, synchronously) with
     * `beforeSend` run at its real dispatch boundary, after the gate has admitted it: the caller's
     * last checks (a stop, a Trash run's session and family) and its local side effects (a stop's
     * ledger entry taken out), none of them made and then left waiting for the feed. What it throws
     * leaves the request unsent (`isUnsent`).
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
    /* How many clients answer for the gate now: none a page has let go of stays (`register`). */
    const registered = () => sources.size;
    return { register, refusal, wrap, gates, dispatch, registered };
}
