import type { UploadPartProgress } from '@hushos/crypto';
import type { AddPage } from '@hushos/drive/add-links-client';
import { DriveApiError, type PartUrls } from '@hushos/drive/api';
import type { Rpc } from '@hushos/drive/client';
import { MAX_PART_URLS_PER_REQUEST, PART_URL_TTL_SECONDS } from '@hushos/drive/protocol';
import { backoffDelay, nobodyAnswered, type Reach } from '@hushos/drive/reach';
import { isNetworkFailure, OFFLINE_WORDS } from '@/lib/platform/network';

/*
 * The files somebody without an account sends through a "Can add files" link
 * (docs/editable-links-design.md 3 and 10): what goes next, and what each answer of the server means
 * for the rest. The transfer manager (@hushos/drive/transfers) isn't used: it needs a drive, and
 * keeps a journal in the browser. Nothing here is kept: the files are this page's until it closes.
 */

/* The server's own limit of files open at once for one visit. */
const OPEN_AT_ONCE = 5;
/* Pieces on their way at once, of all files, and of one. */
const PIECES_AT_ONCE = 4;
const MAX_TRIES = 8;
/* How often one file is begun anew by itself: it changed while it was read, or arrived in part. */
const MAX_RESTARTS = 3;
const URL_SPARE_MS = 60_000;
const EMIT_MS = 150;

export type SendStatus =
    | 'waiting'
    | 'preparing'
    /* Its location can't be left out: it goes only if the person says so. */
    | 'held'
    | 'sending'
    | 'finishing'
    | 'sent'
    /* All of it was sent, and what the server said to that never came: it may have it. */
    | 'unsure'
    /* There was no room for it. */
    | 'full'
    | 'failed';
export type SendItem = {
    id: string;
    name: string;
    size: number;
    status: SendStatus;
    /* 0 to 1. */
    progress: number;
    error: string | null;
};
/* What stops every file that hasn't begun. */
export type SendPause =
    | { why: 'later'; until: number }
    /* The link is being opened again. */
    | { why: 'opening' }
    /* It has a password the page doesn't know. */
    | { why: 'password' }
    | { why: 'gone' };
export type SendState = {
    items: SendItem[];
    pause: SendPause | null;
    /* The page's, as it was last opened. */
    title: string;
};

/* A file as it goes: without its location, where that was asked and could be done. */
export type ReadyFile = {
    name: string;
    mime: string | null;
    modified: string | null;
    size: number;
    bytes: Blob;
    thumbnail: Uint8Array | null;
};

/* The link has a password, and the one the page knew isn't it. */
export class PasswordNeeded extends Error {
    constructor() {
        super('This link has a password.');
        this.name = 'PasswordNeeded';
    }
}

export const DID_NOT_SEND = 'Couldn’t send this. Try again.';
export const NOT_WHOLE = 'This didn’t arrive whole. Try again.';

/* What the server's answer means for the file that got it, and for the rest. */
export type Answer =
    | { to: 'wait'; seconds: number }
    | { to: 'try-again' }
    | { to: 'full' }
    | { to: 'open-again' }
    | { to: 'gone' }
    /* `incomplete`: the server put it together, and it wasn't whole. */
    | { to: 'start-over'; incomplete?: true }
    | { to: 'unsure' }
    | { to: 'fail'; error: unknown };
type During = 'begin' | 'later' | 'end';
export function answerOf(error: unknown, during: During): Answer {
    // The end may be asked for as often as it takes, so one whose answer can't be read is.
    if (!(error instanceof DriveApiError))
        return during === 'end' || isLineError(error) ? { to: 'try-again' } : { to: 'fail', error };
    if (error.status === 429) {
        const seconds = (error.data as { retryInSeconds?: unknown } | undefined)?.retryInSeconds;
        return typeof seconds === 'number' && seconds > 0
            ? { to: 'wait', seconds }
            : { to: 'try-again' };
    }
    if (error.status >= 500 || error.status === 408) return { to: 'try-again' };
    if (error.status === 402) return { to: 'full' };
    if (error.status === 403) return { to: 'open-again' };
    // Later, 404 is the link's or the upload's own end: beginning a new one tells which.
    if (error.status === 404) return { to: during === 'begin' ? 'gone' : 'start-over' };
    if (error.status === 409 && error.code === 'invalid')
        return { to: 'start-over', incomplete: true };
    if (error.status === 409 && error.code !== 'unsupported') return { to: 'start-over' };
    return { to: 'fail', error };
}

/*
 * Whether the answer to a file's end, asked again, says the first try didn't land. The server takes
 * one in once and says so however often it is asked, so its own refusal over the file is one. That it
 * knows no such upload, or no longer lets this page ask, isn't; nor is what a proxy says.
 */
const saysNo = (error: unknown) =>
    error instanceof Stop &&
    (error.answer.to === 'full' ||
        (error.answer.to === 'start-over' && error.answer.incomplete === true));

/* No answer at all, or none in time. */
export const isLineError = (error: unknown) =>
    error instanceof Error && (error.name === 'TimeoutError' || isNetworkFailure(error.message));

/*
 * Whether the server may have done what was asked, and only its answer was lost: all but a refusal in
 * its own words. `unavailable` stands for an answer that had none.
 */
const mayHaveLanded = (error: unknown) =>
    !(error instanceof DriveApiError) ||
    error.status >= 500 ||
    error.status === 408 ||
    (error.code === 'unavailable' && error.status !== 429);

/* Nobody said anything: no line, or something else than HushOS on it. */
const unanswered = (error: unknown) =>
    !(error instanceof DriveApiError) || error.line.unanswered === true;

/* The worker let go of the link's keys, as when somebody signed in here locks HushOS. */
const isShut = (error: unknown) =>
    error instanceof Error && error.message === 'Open the link again.';

type Entry = {
    item: SendItem;
    file: File;
    /* As the person had it when they chose the file, or said of this one since. */
    keepLocation: boolean;
    ready: ReadyFile | null;
    /*
     * Sealed: asked again, the server takes it for the same file. Its box goes with the end, and is
     * this page's alone until then, like the rest: closed before, nothing of the file arrives.
     */
    prepared: Prepared | null;
    turn: AbortController | null;
};
type Prepared = Awaited<ReturnType<AddPage['prepare']>>;
class Stop extends Error {
    constructor(readonly answer: Answer) {
        super('Stopped.');
    }
}

export type SenderOptions = {
    page: AddPage;
    rpc: Rpc;
    /* The file as it goes, or null where its location was to be left out and can't be. */
    ready(
        file: File,
        how: { keepLocation: boolean; signal: AbortSignal },
    ): Promise<ReadyFile | null>;
    /* Opens the link again: PasswordNeeded where the page doesn't know the password. */
    reopen(): Promise<AddPage>;
    /* As they are when a file is sealed. */
    from(): string | null;
    now?: () => number;
    random?: () => number;
    /* Whether HushOS answers this device (@hushos/drive/reach): while it doesn't, all of it waits. */
    reach: Reach;
};
export type Sender = ReturnType<typeof createSender>;

export function createSender(options: SenderOptions) {
    const { rpc, now = Date.now, random = Math.random, reach } = options;
    let page = options.page;
    const entries = new Map<string, Entry>();
    const listeners = new Set<() => void>();
    let state: SendState = { items: [], pause: null, title: page.title };
    let pause: SendPause | null = null;
    let waking: ReturnType<typeof setTimeout> | undefined;
    let soon: ReturnType<typeof setTimeout> | undefined;
    /*
     * The smallest there was no room for, as the server counts it: sealed, its thumbnail with it. Nothing
     * as large is asked for again until the person says so.
     */
    let refusedSize = Infinity;
    /* Opened again without a file beginning since. */
    let reopened = 0;
    let closed = false;
    const pieces = slots(PIECES_AT_ONCE);

    function emit() {
        clearTimeout(soon);
        soon = undefined;
        state = { items: [...entries.values()].map(({ item }) => item), pause, title: page.title };
        for (const listener of listeners) listener();
    }
    const emitSoon = () => {
        soon ??= setTimeout(emit, EMIT_MS);
    };
    function set(entry: Entry, change: Partial<SendItem>) {
        entry.item = { ...entry.item, ...change };
        if (entries.has(entry.item.id)) emit();
    }
    function stopAll(why: SendPause | null) {
        pause = why;
        clearTimeout(waking);
        if (why?.why === 'later')
            // Looked at again on time, and after a phone that slept past it.
            waking = setTimeout(() => resume(), Math.max(0, why.until - now()));
        emit();
    }

    function schedule() {
        if (closed || pause) return;
        let open = [...entries.values()].filter(({ turn }) => turn).length;
        for (const entry of entries.values()) {
            if (open >= OPEN_AT_ONCE) break;
            if (entry.item.status !== 'waiting' || entry.turn) continue;
            open++;
            void run(entry, (entry.turn = new AbortController()));
        }
    }

    async function run(entry: Entry, turn: AbortController) {
        const { signal } = turn;
        let at = page;
        const end = (change: Partial<SendItem>) => {
            entry.turn = null;
            set(entry, change);
        };
        try {
            if (!entry.ready) {
                set(entry, { status: 'preparing', error: null });
                const { keepLocation } = entry;
                // What makes it ready is loaded with the first file: that waits for a line like the rest.
                const ready = await insist(
                    () => options.ready(entry.file, { keepLocation, signal }),
                    'later',
                    signal,
                );
                if (signal.aborted) return;
                if (!ready) return end({ status: 'held' });
                entry.ready = ready;
            }
            // What stopped the rest while it was made ready stops it too.
            if (pause) return end({ status: 'waiting' });
            at = page;
            for (let restarts = 0; ; restarts++) {
                try {
                    await send(entry, entry.ready, at, signal);
                    break;
                } catch (error) {
                    if (!(error instanceof Stop) || error.answer.to !== 'start-over') throw error;
                    if (restarts >= MAX_RESTARTS) throw new Error(NOT_WHOLE, { cause: error });
                }
            }
            letGo(entry);
            reopened = 0;
            end({ status: 'sent', progress: 1 });
        } catch (error) {
            if (signal.aborted) return;
            const answer: Answer =
                error instanceof Stop ? error.answer : { to: 'fail', error: error as unknown };
            switch (answer.to) {
                case 'wait': {
                    end({ status: 'waiting', progress: 0 });
                    const until = now() + answer.seconds * 1000;
                    if (!pause || (pause.why === 'later' && pause.until < until))
                        stopAll({ why: 'later', until });
                    break;
                }
                case 'full':
                    letGo(entry);
                    end({ status: 'full', progress: 0 });
                    break;
                case 'gone':
                    end({ status: 'waiting', progress: 0 });
                    linkGone();
                    break;
                case 'unsure':
                    letGo(entry);
                    end({ status: 'unsure', progress: 0 });
                    break;
                case 'open-again':
                    end({ status: 'waiting', progress: 0 });
                    // The first of several asks; the rest wait for what comes of it.
                    if (at === page && !pause) await openAgain();
                    break;
                default:
                    letGo(entry);
                    end({
                        status: 'failed',
                        progress: 0,
                        error: wordsOf(answer.to === 'fail' ? answer.error : null),
                    });
            }
        } finally {
            if (entry.turn === turn) entry.turn = null;
            if (signal.aborted) letGo(entry);
            schedule();
        }
    }
    function letGo(entry: Entry) {
        entry.ready = null;
        if (entry.prepared) forget(entry.prepared.file.objectId);
        entry.prepared = null;
    }
    const forget = (objectId: string) =>
        void rpc('driveUploadForget', { objectId }).catch(() => {});

    /* It takes nothing any more, so what is on its way stops too. One the server is putting together hears it itself. */
    function linkGone() {
        for (const entry of entries.values()) {
            if (!entry.turn || entry.item.status === 'finishing') continue;
            entry.turn.abort();
            entry.turn = null;
            entry.item = { ...entry.item, status: 'waiting', progress: 0 };
        }
        stopAll({ why: 'gone' });
    }

    async function openAgain() {
        if (reopened >= MAX_RESTARTS) return linkGone();
        reopened++;
        stopAll({ why: 'opening' });
        for (let tries = 1; !closed; tries++) {
            try {
                page = await options.reopen();
                return stopAll(null);
            } catch (error) {
                if (error instanceof PasswordNeeded) return stopAll({ why: 'password' });
                if (answerOf(error, 'begin').to !== 'try-again') return linkGone();
                if (unanswered(error) && (await outlasted())) tries = 0;
                else await pauseFor(tries, error);
            }
        }
    }

    /* After a try nobody answered: waits out an outage, or false where HushOS is there and the try counts. */
    async function outlasted(signal?: AbortSignal) {
        const live = () => !closed && !signal?.aborted;
        try {
            return (await stoppable(reach.wait(live), signal)) === 'back';
        } finally {
            reach.prune();
        }
    }
    /* A wait before trying again: longer each time, and no shorter than was asked for. */
    async function pauseFor(tries: number, error?: unknown, signal?: AbortSignal) {
        const asked = (error instanceof DriveApiError && error.line.retryAfterMs) || 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waited = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(asked, backoffDelay(tries, random)));
        });
        await stoppable(waited, signal).finally(() => clearTimeout(timer));
    }
    /* `ask`, again while the server only has to be asked again. An outage, and too many at once, cost no try. */
    async function insist<T>(
        ask: () => Promise<T>,
        during: During,
        signal: AbortSignal,
    ): Promise<T> {
        let spent = 0;
        let before = false;
        for (let tries = 1; ; tries++) {
            signal.throwIfAborted();
            try {
                return await ask();
            } catch (error) {
                signal.throwIfAborted();
                // Asked before, 404 may be of what that began and has ended since, not of the link.
                const answer = answerOf(error, before && during === 'begin' ? 'later' : during);
                before = true;
                if (answer.to !== 'try-again') throw new Stop(answer);
                const busy = error instanceof DriveApiError && error.status === 429;
                if (unanswered(error) && (await outlasted(signal))) tries = 0;
                else if (!busy && ++spent >= MAX_TRIES) throw error;
                else await pauseFor(tries, error, signal);
            }
        }
    }

    /* One go at a file, from its first piece to the server's word that it has it. */
    async function send(entry: Entry, ready: ReadyFile, at: AddPage, signal: AbortSignal) {
        if (!entry.prepared) {
            const { name, mime, modified, size, thumbnail } = ready;
            try {
                entry.prepared = await at.prepare(
                    size,
                    { name, mime, modified, from: options.from() },
                    thumbnail,
                );
            } catch (error) {
                throw isShut(error) ? new Stop({ to: 'open-again' }) : error;
            }
        }
        const { file, box } = entry.prepared;
        const { id, objectId } = file;
        const size = Number(file.ciphertextSize);
        // The server may hold a place for it: not where it refused to begin.
        let open = false;
        // Its end was asked for, and what came of that isn't known.
        let unsure = false;
        try {
            if (size >= refusedSize) throw new Stop({ to: 'full' });
            const begun = await insist(() => at.begin(file), 'begin', signal).catch(
                (error: unknown) => {
                    open = !(error instanceof Stop);
                    throw error;
                },
            );
            open = true;
            // Taken off the list while the server made its place.
            signal.throwIfAborted();
            set(entry, { status: 'sending', progress: 0 });
            const parts = await sendPieces(entry, ready, at, file, begun, signal);
            set(entry, { status: 'finishing', progress: 1 });
            await insist(
                async () => {
                    try {
                        const answer: { received?: boolean } | null = await at.complete(
                            file,
                            box,
                            parts,
                        );
                        // Not the server's: a page of the network's own, say.
                        if (answer?.received !== true) throw new Error(DID_NOT_SEND);
                    } catch (error) {
                        unsure ||= mayHaveLanded(error);
                        throw error;
                    }
                },
                'end',
                signal,
            );
        } catch (caught) {
            const error = unsure && !saysNo(caught) ? new Stop({ to: 'unsure' }) : caught;
            // Told to wait, nothing began: the same file is asked for again then.
            if (error instanceof Stop && error.answer.to === 'wait') throw error;
            if (error instanceof Stop && error.answer.to === 'full')
                refusedSize = Math.min(refusedSize, size);
            entry.prepared = null;
            await rpc('driveUploadCancel', { objectId }).catch(() => {});
            forget(objectId);
            // Its place among the open ones goes at once, not in a day.
            if (open) void at.cancel(id).catch(() => {});
            throw error;
        }
    }

    async function sendPieces(
        entry: Entry,
        { bytes }: ReadyFile,
        at: AddPage,
        { id, objectId, chunkCount, ciphertextSize }: Prepared['file'],
        begun: PartUrls,
        outer: AbortSignal,
    ) {
        // The first piece that fails for good stops the others.
        const stopped = new AbortController();
        const { signal } = stopped;
        const stop = (reason: unknown) => {
            if (signal.aborted) return;
            stopped.abort(reason);
            void rpc('driveUploadCancel', { objectId }).catch(() => {});
        };
        const stopToo = () => stop(outer.reason);
        outer.addEventListener('abort', stopToo, { once: true });
        // How long each still works, from when it came: this device's clock may be hours from the server's.
        const urls = new Map<number, { url: string; until: number }>();
        const remember = ({ parts }: PartUrls) => {
            const until = now() + PART_URL_TTL_SECONDS * 1000;
            for (const { partNumber, url } of parts) urls.set(partNumber, { url, until });
        };
        remember(begun);
        let fetching: Promise<void> | null = null;
        async function urlOf(part: number) {
            // The first ask may be another piece's, for those after it.
            for (let asked = 0; asked <= PIECES_AT_ONCE; asked++) {
                const known = urls.get(part);
                if (known && known.until - now() > URL_SPARE_MS) return known.url;
                fetching ??= insist(
                    () => at.partUrls(id, part, MAX_PART_URLS_PER_REQUEST),
                    'later',
                    signal,
                )
                    .then(remember)
                    .finally(() => {
                        fetching = null;
                    });
                await fetching;
            }
            throw new Error(DID_NOT_SEND);
        }
        const total = Number(ciphertextSize);
        const loaded = new Map<number, number>();
        const moved = (part: number, value: number) => {
            loaded.set(part, value);
            let sum = 0;
            for (const one of loaded.values()) sum += one;
            entry.item = { ...entry.item, progress: Math.min(1, sum / total) };
            emitSoon();
        };
        const digests = new Map<number, string>();
        const etags = new Map<number, string>();
        async function sendPiece(part: number) {
            const index = part - 1;
            let spent = 0;
            for (let tries = 1; ; tries++) {
                const result = await pieces(signal, async () => {
                    const url = await urlOf(part);
                    signal.throwIfAborted();
                    const { digest } = await rpc('driveUploadEncrypt', {
                        objectId,
                        file: bytes,
                        index,
                    });
                    // Other bytes than were sent before under this key and nonce: a new key for all of it.
                    const before = digests.get(part);
                    if (before !== undefined && before !== digest)
                        throw new Stop({ to: 'start-over' });
                    digests.set(part, digest);
                    signal.throwIfAborted();
                    return rpc(
                        'driveUploadSend',
                        { objectId, index, url },
                        {
                            idleTimeoutMs: 120_000,
                            onProgress: (value) => {
                                const told = value as UploadPartProgress;
                                if (told.objectId === objectId && told.index === index)
                                    moved(part, told.loaded);
                            },
                        },
                    );
                });
                signal.throwIfAborted();
                if (result.ok) {
                    etags.set(part, result.etag);
                    return moved(part, result.bytes);
                }
                moved(part, 0);
                // Almost always an address that ran out: another, and once more.
                if (result.status === 403) urls.delete(part);
                // The store has closed this upload: it ran out, or its link was shut for a while.
                else if (result.status === 404) throw new Stop({ to: 'start-over' });
                else if (!result.retryable) throw new Error(DID_NOT_SEND);
                if (nobodyAnswered(result.status) && (await outlasted(signal))) tries = 0;
                else if (++spent >= MAX_TRIES) throw new Error(DID_NOT_SEND);
                else await pauseFor(tries, undefined, signal);
            }
        }
        let next = 1;
        const lane = async () => {
            while (next <= chunkCount) await sendPiece(next++);
        };
        const lanes = Array.from({ length: Math.min(PIECES_AT_ONCE, chunkCount) }, () =>
            lane().catch(stop),
        );
        await Promise.all(lanes);
        outer.removeEventListener('abort', stopToo);
        signal.throwIfAborted();
        return [...etags].map(([partNumber, etag]) => ({ partNumber, etag }));
    }

    function change(id: string, statuses: SendStatus[], to: Partial<Entry>) {
        const entry = entries.get(id);
        if (!entry || !statuses.includes(entry.item.status)) return;
        Object.assign(entry, to);
        set(entry, { status: 'waiting', progress: 0, error: null });
    }
    /* Ends what stopped the rest: waited long enough, or opened again (`opened`). */
    function resume(opened?: AddPage) {
        if (opened) {
            page = opened;
            reopened = 0;
            emit();
        }
        if (pause) stopAll(null);
        schedule();
    }

    return {
        /* The page as it was last opened. */
        page: () => page,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        getState: () => state,
        /* `keepLocation`: for these, whatever is chosen for the next ones. */
        add(files: readonly File[], { keepLocation }: { keepLocation: boolean }) {
            for (const file of files) {
                const id = crypto.randomUUID();
                const { name, size } = file;
                entries.set(id, {
                    item: { id, name, size, status: 'waiting', progress: 0, error: null },
                    file,
                    keepLocation,
                    ready: null,
                    prepared: null,
                    turn: null,
                });
            }
            emit();
            schedule();
        },
        /* Off the list. One the server is putting together can't be taken back any more. */
        remove(id: string) {
            const entry = entries.get(id);
            if (!entry || entry.item.status === 'finishing') return;
            entries.delete(id);
            if (entry.turn) entry.turn.abort();
            else letGo(entry);
            emit();
            schedule();
        },
        retry(id: string) {
            change(id, ['failed', 'unsure'], {});
            schedule();
        },
        /* Those with a location that stays go too. */
        sendHeld() {
            for (const id of entries.keys()) change(id, ['held'], { keepLocation: true });
            schedule();
        },
        removeHeld() {
            for (const [id, { item }] of entries) if (item.status === 'held') entries.delete(id);
            emit();
        },
        /* There may be room again. */
        tryFull() {
            refusedSize = Infinity;
            for (const id of entries.keys()) change(id, ['full'], {});
            schedule();
        },
        resume,
        close() {
            closed = true;
            clearTimeout(waking);
            clearTimeout(soon);
            for (const entry of entries.values())
                if (entry.turn) entry.turn.abort();
                else letGo(entry);
            entries.clear();
            listeners.clear();
            reach.prune();
        },
    };
}

/* Whether anything chosen would be lost with the page. */
export const wouldLose = ({ items, pause }: SendState) =>
    items.some(({ status }) =>
        pause?.why === 'gone'
            ? // Its answer still comes.
              status === 'finishing'
            : !['sent', 'failed', 'full', 'unsure'].includes(status),
    );
/* Whether files are on their way now, for the screen to stay on. */
export const isSending = ({ items }: SendState) =>
    items.some(({ status }) => ['preparing', 'sending', 'finishing'].includes(status));

/* "You can send more in 40 minutes.", as the server says it, counted down. */
export function sendMoreIn(until: number, now: number) {
    const minutes = Math.max(1, Math.ceil((until - now) / 60_000));
    return `You can send more in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

/* What went wrong with one file: the server's words and ours are for people, the rest are not. */
function wordsOf(error: unknown) {
    if (isLineError(error)) return OFFLINE_WORDS;
    if (error instanceof DriveApiError && error.status < 500) return error.message;
    if (error instanceof Error && UNREADABLE.test(error.message))
        return 'This file changed or can’t be read. Choose it again.';
    return error instanceof Error && FOR_PEOPLE.test(error.message) ? error.message : DID_NOT_SEND;
}
/* The file was changed, moved or deleted since it was chosen, in each browser's words. */
const UNREADABLE = /could not be read|could not be found|can ?not be found|i\/o read operation/i;
const FOR_PEOPLE = /^(Names? |Use a name|This name|Enter a name|This didn’t|This file)/;

/* Resolves with `work`, or rejects as soon as `signal` says stop. */
function stoppable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    return new Promise<T>((resolve, reject) => {
        const stop = () => reject(signal.reason as Error);
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
        void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
}

/* At most `count` pieces of work at once, first come first served. */
function slots(count: number) {
    const queue: (() => void)[] = [];
    let free = count;
    return async <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
        if (free > 0) free--;
        else await new Promise<void>((resolve) => queue.push(resolve));
        try {
            signal.throwIfAborted();
            return await work();
        } finally {
            const next = queue.shift();
            if (next) next();
            else free++;
        }
    };
}
