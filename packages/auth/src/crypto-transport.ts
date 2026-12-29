import type { CryptoRequests, CryptoResults } from '@hushos/crypto';
import { INTEGRITIES } from '@hushos/crypto/protocol';

// The auth coordinator depends on this boundary, not Worker or a UI framework.
// Native shells can supply an IPC/JSI bridge to a crypto implementation.
export type RequestOptions = {
    /* Called for every progress message the operation posts (transfers). */
    onProgress?: (progress: unknown) => void;
    /*
     * Lock the device if the worker is silent for this long once it has begun the request. Progress
     * resets it. The worker runs requests one at a time, so the time one waits behind another (a
     * chunk being encrypted) is that other's to answer for, never this one's. What goes to the store
     * or comes from it (a part's PUT, a chunk, a thumbnail) leaves the line once it is asked for,
     * and the worker speaks for it while it is out (PART_HEARTBEAT_MS, READ_HEARTBEAT_MS).
     */
    idleTimeoutMs?: number;
    /* Buffers moved to the worker rather than copied: they are detached here once sent. */
    transfer?: Transferable[];
    /*
     * Asked for just before a lock (an editor's last draft, sealed as the key goes): a lock lets this
     * request finish, never longer than LOCK_DRAIN_MS, before the worker goes. Nothing new is taken.
     */
    drainOnLock?: boolean;
    /*
     * The tree opening batch after batch (the drive client's `openPlanned`), and what its photos say:
     * its opens and its checks don't wait for one another, as each check is of rows already open and
     * says nothing of the next.
     */
    build?: boolean;
};

/* How long a lock waits for requests asked for just before it (drainOnLock) before the worker goes. */
export const LOCK_DRAIN_MS = 1_000;
/*
 * What the worker answers a part's send that a cancel overtook (session.ts): not sent, and to be
 * tried again. The transport answers the same for a send it still held when the cancel came.
 */
const PAUSED: CryptoResults['driveUploadSend'] = {
    ok: false,
    status: 0,
    retryable: true,
    message: 'Paused.',
    cancelled: true,
};
/* Fewer records than this are checked where they were asked; more are shared across the pool. */
export const POOL_MIN_RECORDS = 48;

export type TransportOptions = {
    /*
     * Helper workers for checking signatures (docs/fast-open-design.md, rule 6): the page's crypto
     * runs in one worker, and a listing's or the catalogue's driveVerify is split across these. They
     * hold no keys at all: they are told public keys and public records, and nothing else is ever
     * sent to them. 0 (the default) keeps everything in the one worker.
     */
    helpers?: number;
};

export interface CryptoTransport {
    request<K extends keyof CryptoRequests>(
        operation: K,
        input: CryptoRequests[K],
        options?: RequestOptions,
    ): Promise<CryptoResults[K]>;
    lock(): void;
    /* Called when the transport closes itself (worker error, unanswered call). */
    onLock(listener: () => void): void;
}

type WorkerMessage = {
    id: number;
    result?: unknown;
    error?: string;
    /* The worker refused without changing anything, and kept its keys. */
    kept?: boolean;
    /* The saved unlock does not open with the device key it was given (SavedAccessError). */
    invalid?: boolean;
    /* The password itself is wrong, found in the worker (`wrongPassword`). */
    wrongPassword?: boolean;
    /* A family's member list as the server served it is refused (`refusedChain`). */
    refusedChain?: boolean;
    progress?: unknown;
    /* The worker began the request: its turn came. */
    started?: boolean;
};

/* One worker, its requests answered in the order they were asked. */
function workerChannel(createWorker: () => Worker): CryptoTransport {
    const worker = createWorker();
    let sequence = 0;
    let closed = false;
    const pending = new Map<
        number,
        {
            resolve: (value: unknown) => void;
            reject: (error: Error) => void;
            onProgress?: (progress: unknown) => void;
            drain: boolean;
            arm: () => void;
            /* Null while it waits its turn behind another request. */
            timer: ReturnType<typeof setTimeout> | null;
        }
    >();
    /* The oldest request still waiting is the worker's next: its timer starts if the worker hasn't said so yet. */
    function armNext() {
        for (const task of pending.values()) {
            if (task.timer === null) task.arm();
            return;
        }
    }
    const listeners = new Set<() => void>();
    /* The worker goes, once what may still finish (draining) has, or LOCK_DRAIN_MS has passed. */
    let terminated = false;
    function terminate() {
        if (terminated) return;
        terminated = true;
        worker.terminate();
        for (const task of pending.values()) {
            if (task.timer !== null) clearTimeout(task.timer);
            task.reject(new Error('Your account was locked. Please try again.'));
        }
        pending.clear();
    }
    function lock() {
        if (closed) return;
        closed = true;
        // Everything but a request asked for just before the lock is refused now; the worker
        // answers those it already took in order, then goes.
        for (const [id, task] of pending)
            if (!task.drain) {
                if (task.timer !== null) clearTimeout(task.timer);
                task.reject(new Error('Your account was locked. Please try again.'));
                pending.delete(id);
            }
        if (pending.size === 0) terminate();
        else {
            // The worker stops its own ordinary work too (queued operations refused, uploads
            // aborted), so only the draft seal runs while it drains.
            try {
                worker.postMessage({ id: 0, operation: 'lockBegins' });
            } catch {
                terminate();
            }
            setTimeout(terminate, LOCK_DRAIN_MS);
        }
        for (const listener of listeners) listener();
        listeners.clear();
    }
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
        const task = pending.get(event.data.id);
        if (!task) return;
        if (event.data.started === true && event.data.result === undefined && !event.data.error) {
            task.arm();
            return;
        }
        if ('progress' in event.data && event.data.result === undefined && !event.data.error) {
            task.onProgress?.(event.data.progress);
            task.arm();
            return;
        }
        pending.delete(event.data.id);
        if (task.timer !== null) clearTimeout(task.timer);
        // The worker takes the next now (its own word of it may come a moment later).
        if (!closed) armNext();
        // Locked, and the last request it waited for has answered: the worker goes now.
        if (closed && pending.size === 0) queueMicrotask(terminate);
        if (event.data.error)
            task.reject(
                Object.assign(
                    new Error(event.data.error),
                    event.data.kept ? { kept: true } : {},
                    event.data.invalid ? { invalid: true } : {},
                    event.data.wrongPassword ? { wrongPassword: true } : {},
                    event.data.refusedChain ? { refusedChain: true } : {},
                ),
            );
        else task.resolve(event.data.result);
    };
    worker.onerror = () => {
        lock();
        terminate();
    };
    return {
        lock,
        onLock(listener) {
            if (closed) listener();
            else listeners.add(listener);
        },
        request<K extends keyof CryptoRequests>(
            operation: K,
            input: CryptoRequests[K],
            options: RequestOptions = {},
        ) {
            if (closed) return Promise.reject(new Error('Your account is locked.'));
            const id = ++sequence;
            const idle = options.idleTimeoutMs ?? 60_000;
            return new Promise<CryptoResults[K]>((resolve, reject) => {
                // With nothing ahead of it the worker begins it at once; behind another, its timer
                // waits for its turn (the worker's `started`, or the one ahead answering).
                const first = pending.size === 0;
                const task = {
                    resolve: (value: unknown) => resolve(value as CryptoResults[K]),
                    reject,
                    drain: options.drainOnLock === true,
                    onProgress: options.onProgress,
                    timer: (first ? setTimeout(lock, idle) : null) as ReturnType<
                        typeof setTimeout
                    > | null,
                    arm() {
                        if (task.timer !== null) clearTimeout(task.timer);
                        task.timer = setTimeout(lock, idle);
                    },
                };
                pending.set(id, task);
                try {
                    worker.postMessage({ id, operation, input }, options.transfer ?? []);
                } catch {
                    lock();
                }
            });
        },
    };
}

/*
 * A verdict as the Integrity contract has them, and nothing else, but `unchecked`: from a helper
 * that is a check that could not run there (a digest or a signature check that threw), which the
 * keyed worker may well run, so the share is asked of it instead. Nor `newer-app`: a helper is
 * handed version 1 signatures alone, and none of those came after this app.
 */
const VERDICTS: ReadonlySet<unknown> = new Set(
    INTEGRITIES.filter((verdict) => verdict !== 'unchecked' && verdict !== 'newer-app'),
);
/* The base64url length of a version 1 signature: one of version 2 has a head, and is longer. */
const VERSION_ONE = 86;
const isPlain = (signature: string | null) => !signature || signature.length <= VERSION_ONE;
/*
 * Whether a helper's answer holds a verdict the contract knows for every record and version it was
 * asked about, at the same place and nowhere else. Read from what was asked, so a missing or empty
 * place (a sparse array) is no answer either. Anything else, and the keyed worker is asked.
 */
function answersFor(
    result: CryptoResults['driveVerify'],
    nodes: CryptoRequests['driveVerify']['nodes'],
) {
    const answered: unknown = result?.nodes;
    if (!Array.isArray(answered) || answered.length !== nodes.length) return false;
    for (let at = 0; at < nodes.length; at++) {
        if (!Object.hasOwn(answered, at)) return false;
        const node = answered[at] as CryptoResults['driveVerify']['nodes'][number] | undefined;
        const asked = nodes[at]!;
        if (!node || node.id !== asked.id || !VERDICTS.has(node.metadata)) return false;
        const versions: unknown = node.versions;
        const wanted = asked.versions ?? [];
        if (!Array.isArray(versions) || versions.length !== wanted.length) return false;
        for (let which = 0; which < wanted.length; which++) {
            if (!Object.hasOwn(versions, which)) return false;
            const version = versions[which] as { id?: unknown; integrity?: unknown } | undefined;
            if (!version || version.id !== wanted[which]!.id || !VERDICTS.has(version.integrity))
                return false;
        }
    }
    return true;
}

/*
 * The page's crypto: one worker that holds the keys and does everything, and, with `helpers`, a
 * few more that only check signatures. A listing's or a catalogue batch's driveVerify is mostly
 * Ed25519 checks over public records (about nine tenths of a batch's time in the worker; opening
 * the rows is the rest), and none of it needs a key except a re-keyed record's, which stays with
 * the worker that has its node key. So does a row signed in version 2, whose writer's keys that
 * worker works out. Before a helper is told anything, the keyed worker runs every
 * check driveVerify makes before the signatures (driveOwnSigner: a family folder is refused there,
 * which a helper's empty ledger can't tell). A helper that errs, stops answering, or answers with
 * anything but verdicts for exactly what it was asked is dropped, and what it had is checked by
 * the keyed worker instead, so a failure costs time, never a verdict.
 */
export function createBrowserCryptoTransport(
    createWorker: () => Worker,
    options: TransportOptions = {},
): CryptoTransport {
    const primary = workerChannel(createWorker);
    const wanted = Math.max(0, Math.floor(options.helpers ?? 0));
    let helpers: CryptoTransport[] | null = null;
    let closed = false;
    // The keyed worker gone (a lock, or it failed): the helpers go with it.
    primary.onLock(() => {
        closed = true;
        for (const helper of helpers ?? []) helper.lock();
        helpers = [];
    });
    /*
     * A pooled check is one unit in the keyed worker's order, as one driveVerify is on a single
     * worker: from its preflight until every share, fallback and re-keyed part is back and merged,
     * nothing else is sent to the keyed worker, and what is asked meanwhile waits behind it, in
     * the order it was asked. Only the work inside the check runs in parallel. So nothing can land
     * between its preflight and a retry (a family forgotten), between its checks and a fallback
     * (another identity opened), or between it and the opens and checks asked after it.
     * `waiting` counts the pooled checks under way and what waits behind them; `tail` is when the
     * last of those may go.
     *
     * But the tree's own opens and checks while it is built (`build`): with nothing else waiting they
     * run beside one another, as one unit that everything asked meanwhile waits behind. A check of
     * re-keyed records is none of them: it reads the keys that an open may replace. `building` counts
     * those of `waiting` that are.
     */
    let waiting = 0;
    let building = 0;
    let tail: Promise<unknown> = Promise.resolve();
    /*
     * Part sends waiting on the page behind a pooled check. An upload's cancel goes to the worker
     * at once, so one of these would reach it after the cancel and be taken for a resume
     * (session.ts, cancelledSince): the cancel answers them here instead (`cancelHeld`).
     */
    const heldSends = new Set<{
        input: CryptoRequests['driveUploadSend'];
        pause: () => void;
    }>();
    function inTurn<T>(
        post: () => Promise<T>,
        send?: CryptoRequests['driveUploadSend'],
        build = false,
    ): Promise<T> {
        if (waiting === 0 || (build && waiting === building)) return post();
        waiting++;
        let paused = false;
        let pause!: () => void;
        const answered = new Promise<T>((resolve) => {
            pause = () => {
                paused = true;
                resolve(PAUSED as T);
            };
        });
        const held = send ? { input: send, pause } : null;
        if (held) heldSends.add(held);
        let result!: Promise<T>;
        // Posted in its turn, then the next may be: the keyed worker queues them as it always has.
        const posted = tail.then(() => {
            waiting--;
            if (held) heldSends.delete(held);
            if (!paused) result = post();
        });
        tail = posted;
        return Promise.race([answered, posted.then(() => (paused ? answered : result))]);
    }
    /* A cancel passing the page: the sends it names that wait here are answered as the worker would. */
    function cancelHeld(cancel: CryptoRequests['driveUploadCancel']) {
        for (const held of heldSends)
            if (
                held.input.objectId === cancel.objectId &&
                (cancel.index === undefined || held.input.index === cancel.index)
            ) {
                heldSends.delete(held);
                held.pause();
            }
    }
    function asOne<T>(run: () => Promise<T>, build = false): Promise<T> {
        // With nothing ahead it starts at once, its preflight posted now, as a request would be.
        const starts = waiting === 0 || (build && waiting === building);
        const done = starts ? run() : tail.then(run);
        waiting++;
        if (build) building++;
        const finished = () => {
            waiting--;
            if (build) building--;
        };
        const before = tail;
        tail = done.then(finished, finished).then(() => before);
        return done;
    }
    /* The helpers, started once Drive is about to need them. */
    function pool() {
        if (closed || wanted === 0) return [];
        if (!helpers) {
            helpers = [];
            for (let index = 0; index < wanted; index++) {
                let helper: CryptoTransport;
                try {
                    helper = workerChannel(createWorker);
                } catch {
                    break;
                }
                helper.onLock(() => {
                    helpers = helpers?.filter((other) => other !== helper) ?? null;
                });
                helpers.push(helper);
            }
        }
        return helpers;
    }
    /* A driveVerify: in the keyed worker, or, when it is large enough, across the pool as one unit. */
    function verify(
        input: CryptoRequests['driveVerify'],
        options: RequestOptions,
    ): Promise<CryptoResults['driveVerify']> {
        const plain: number[] = [];
        const rekeyed: number[] = [];
        input.nodes.forEach((node, index) =>
            (node.metadataRekey ||
            !isPlain(node.metadataSignature) ||
            node.versions?.some((version) => version.rekey || !isPlain(version.signature))
                ? rekeyed
                : plain
            ).push(index),
        );
        if (partsFor(pool().length, plain, rekeyed) < 2)
            return inTurn(() => primary.request('driveVerify', input, options));
        return asOne(
            () => pooled(input, options, plain, rekeyed),
            options.build === true && !rekeyed.length,
        );
    }
    /*
     * How many checks would run at once: a share per helper, one for each POOL_MIN_RECORDS records
     * and no more than there are helpers, and the re-keyed records in the keyed worker. One alone is
     * no parallel work, only a preflight and a round trip more: the keyed worker checks it all.
     */
    function partsFor(helpers: number, plain: number[], rekeyed: number[]) {
        if (plain.length < POOL_MIN_RECORDS) return 0;
        const shares = Math.min(helpers, Math.ceil(plain.length / POOL_MIN_RECORDS));
        return shares + (rekeyed.length ? 1 : 0);
    }
    async function pooled(
        input: CryptoRequests['driveVerify'],
        options: RequestOptions,
        plain: number[],
        rekeyed: number[],
    ): Promise<CryptoResults['driveVerify']> {
        const keyed = (nodes: CryptoRequests['driveVerify']['nodes']) =>
            primary.request('driveVerify', { ...input, nodes }, options);
        // The helpers that are still there now that its turn came.
        const available = [...pool()];
        if (partsFor(available.length, plain, rekeyed) < 2) return keyed(input.nodes);
        let self: CryptoResults['driveOwnSigner'];
        try {
            // Refused (a family folder, a trust set that doesn't read): the keyed check answers,
            // with nothing run in the keyed worker in between.
            self = await primary.request(
                'driveOwnSigner',
                {
                    workspaceId: input.workspaceId,
                    signers: input.signers,
                    ...(input.writers ? { writers: input.writers } : {}),
                },
                { idleTimeoutMs: options.idleTimeoutMs },
            );
        } catch {
            return keyed(input.nodes);
        }
        const shares = Math.min(available.length, Math.ceil(plain.length / POOL_MIN_RECORDS));
        const size = Math.ceil(plain.length / shares);
        // Once a part has failed the check has: no fallback goes out for it after that, to run in
        // the keyed worker under whatever is asked next.
        let failed: { error: unknown } | null = null;
        const settles = <T>(work: Promise<T>) =>
            work.catch((error: unknown) => {
                failed ??= { error };
                throw error;
            });
        const parts: { indices: number[]; check: Promise<CryptoResults['driveVerify']> }[] = [];
        for (let share = 0; share < shares; share++) {
            const indices = plain.slice(share * size, (share + 1) * size);
            const nodes = indices.map((index) => input.nodes[index]!);
            const helper = available[share]!;
            parts.push({
                indices,
                check: settles(
                    helper
                        .request(
                            'driveVerifyAs',
                            { workspaceId: input.workspaceId, signers: input.signers, self, nodes },
                            { idleTimeoutMs: options.idleTimeoutMs },
                        )
                        .then((result) => {
                            if (!answersFor(result, nodes))
                                throw new Error('A helper answered for other records.');
                            return result;
                        })
                        .catch((cause: unknown) => {
                            // A helper that failed, refused or answered amiss is not asked again: it
                            // holds no keys, and every check it should have made a keyed one can.
                            helper.lock();
                            if (failed) throw cause;
                            return keyed(nodes);
                        }),
                ),
            });
        }
        if (rekeyed.length)
            parts.push({
                indices: rekeyed,
                check: settles(keyed(rekeyed.map((index) => input.nodes[index]!))),
            });
        // The turn is held until every part has settled, fallbacks included, whatever failed.
        const settled = await Promise.allSettled(parts.map((part) => part.check));
        const answers = settled.map((outcome) => {
            if (outcome.status === 'rejected') throw failed?.error ?? outcome.reason;
            return outcome.value;
        });
        const out: CryptoResults['driveVerify']['nodes'] = Array.from({
            length: input.nodes.length,
        });
        parts.forEach((part, which) =>
            part.indices.forEach((index, at) => {
                out[index] = answers[which]!.nodes[at]!;
            }),
        );
        return { nodes: out };
    }
    return {
        lock: () => primary.lock(),
        onLock: (listener) => primary.onLock(listener),
        request<K extends keyof CryptoRequests>(
            operation: K,
            input: CryptoRequests[K],
            options: RequestOptions = {},
        ) {
            // Drive is opening: the helpers start now, ready for its first listing's checks.
            if (operation === 'driveOpenWorkspace') pool();
            if (operation === 'driveVerify')
                return verify(input as CryptoRequests['driveVerify'], options) as Promise<
                    CryptoResults[K]
                >;
            // Never held behind a pooled check: a draft sealed as the lock comes, which the lock
            // lets finish only if it was sent (drainOnLock), and an upload's cancel, which the
            // worker takes at once. Neither reads what a check reads.
            if (operation === 'driveUploadCancel')
                cancelHeld(input as CryptoRequests['driveUploadCancel']);
            if (options.drainOnLock || operation === 'driveUploadCancel')
                return primary.request(operation, input, options);
            // Held behind a pooled check: its buffers are the queue's now, moved as they would be
            // posted, so a caller that lets go of them meanwhile (a tool's outputs dropped on
            // cancel) can't make the later post fail and lock the account.
            // Locked: refused as the keyed worker would, with the caller's buffers left alone.
            if (closed) return Promise.reject(new Error('Your account is locked.'));
            if (waiting > 0 && options.transfer?.length) {
                try {
                    const owned = structuredClone(
                        { input, transfer: options.transfer },
                        { transfer: options.transfer },
                    );
                    input = owned.input;
                    options = { ...options, transfer: owned.transfer };
                } catch {
                    return Promise.reject(
                        new Error('This was cancelled before it could be sent. Please try again.'),
                    );
                }
            }
            return inTurn(
                () => primary.request(operation, input, options),
                operation === 'driveUploadSend'
                    ? (input as CryptoRequests['driveUploadSend'])
                    : undefined,
                options.build === true &&
                    (operation === 'driveOpenNodes' || operation === 'driveOpenPhotos'),
            );
        },
    };
}
