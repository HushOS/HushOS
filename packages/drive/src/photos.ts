import type { OpenedPhoto } from '@hushos/crypto/photo';
import {
    dropPhoto,
    emptyPhotoTable,
    packPhotoIndex,
    photoAt,
    photoEntryOf,
    photosShown,
    photoMarksAt,
    PHOTO_SHOWN,
    putPhoto,
    setPhotoMarks,
    unpackPhotoIndex,
    type PhotoStanding,
    type PhotoTable,
} from '@hushos/crypto/photo-index';
import { PHOTO_ATTRIBUTE } from '@hushos/crypto/drive';
import type { DriveClient, DriveNode, Rpc } from './client';

/*
 * A space's photos as the Photos page draws them (docs/photos-design.md 4.2): the index this device kept,
 * at once, and then the tree. The index is only ever a copy: once the tree is open, what the tree doesn't
 * have goes from it, and what changed is read again. Every rule about what an entry says is
 * photo-index.ts's (crates/hushos-core/fixtures/photo-index-cases.md); this keeps the index in step.
 *
 * Reading 50,000 values for the first time takes a while, so it is done a few at a time, the newest first,
 * in the crypto worker, and the page shows them as they come. A walk of the whole tree gives way to the page
 * every few milliseconds.
 */

/* Values opened in one go: other work the worker is asked for waits this long at most. */
const OPEN_BATCH = 100;
/* How long the page is held at most before it gets its turn. */
const TURN_MS = 8;
/*
 * How often the page hears of photos while they are read. How often they are kept: 4 MB at 50,000 photos,
 * so not for each of a thousand that come in one by one. What wasn't kept is read again.
 */
const TELL_MS = 250;
const KEEP_MS = 10_000;
/* While the tree opens it says so with every few rows: walked no oftener than this. */
const WALK_MS = 1_000;

export type PhotoIndexSource = Pick<
    DriveClient,
    | 'recentNodes'
    | 'catalogued'
    | 'ancestorsOf'
    | 'subscribeCatalogue'
    | 'catalogueState'
    | 'withdrawn'
    | 'openPhotos'
    | 'keptPhotoIndex'
    | 'keepPhotoIndex'
>;
export type PhotoIndexOptions = {
    client: PhotoIndexSource;
    rpc: Rpc;
    userId: string;
    workspaceId: string;
    /* What a file is by its name and type; null for neither. */
    kindOf: (name: string, mime: string | null) => 'picture' | 'video' | null;
    /* The folders this person's phones back up to, as last known here (`refresh` when that changes). */
    backupFolders?: () => ReadonlySet<string>;
    keepMs?: number;
};
export type PhotoIndexState = {
    /* Grows with every change to the table: what was drawn from it is drawn again. */
    revision: number;
    /* The tree is open, and the table says what it says; until then nothing drawn can be acted on. */
    settled: boolean;
    /* Photos still to be read. */
    reading: number;
};

const after = (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
/* Gives the page its turn. */
const turn = () => after(0);
/* What an entry was made from: the same again, and it isn't made again. */
type Made = { slot: number; versionId: string; detailsVersion: number };
type Photo = DriveNode & { currentVersion: NonNullable<DriveNode['currentVersion']> };

function changedAt({ metadata, currentVersion, createdAt }: Photo) {
    for (const said of [metadata?.modified, currentVersion.createdAt, currentVersion.readyAt]) {
        const at = said ? Date.parse(said) : NaN;
        if (!Number.isNaN(at)) return at;
    }
    return Date.parse(createdAt) || 0;
}

export function createPhotoIndex({
    client,
    rpc,
    userId,
    workspaceId,
    kindOf,
    backupFolders = () => new Set(),
    keepMs = KEEP_MS,
}: PhotoIndexOptions) {
    let table = emptyPhotoTable();
    let state: PhotoIndexState = { revision: 0, settled: false, reading: 0 };
    const listeners = new Set<() => void>();
    /* By file, what is in the table; and beside the table, where each stands in the tree as last seen. */
    const made = new Map<string, Made>();
    let standing: (PhotoStanding | null)[] = [];
    /* The photos to read, the newest last. */
    let due: Photo[] = [];
    /* Moved by a stop, a lock and a refusal: work begun before writes nothing after. */
    let session = 0;
    let running = false;
    /* What this device kept is in the table, or there is none: nothing is worked out before that. */
    let loaded = false;
    let loadingIn = -1;
    /* The tree changed since the last walk began. */
    let stale = true;
    /* Changes to the table since it was last kept. */
    let unkept = 0;
    let walkedAt = -Infinity;
    let toldAt = 0;
    let keptAt = -Infinity;
    let keepLater: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | null = null;

    function tell(patch: Partial<PhotoIndexState> = {}) {
        toldAt = performance.now();
        state = { ...state, ...patch, revision: state.revision + 1 };
        for (const listener of listeners) listener();
    }
    function forget() {
        session++;
        table = emptyPhotoTable();
        made.clear();
        standing = [];
        due = [];
        stale = true;
        unkept = 0;
        running = false;
        loaded = false;
        walkedAt = -Infinity;
        clearTimeout(keepLater);
        keepLater = undefined;
        tell({ settled: false, reading: 0 });
    }

    /* A turn for the page once this has held it for a while; false when it was stopped meanwhile. */
    function pacer(startedIn: number) {
        let since = performance.now();
        return async () => {
            if (performance.now() - since < TURN_MS) return true;
            await turn();
            since = performance.now();
            return session === startedIn;
        };
    }

    function put(node: Photo, said: OpenedPhoto | null, asked: boolean) {
        const { id, metadataVersion, currentVersion, metadata, name } = node;
        const entry = photoEntryOf({
            id,
            versionId: currentVersion.id,
            // One that couldn't be asked about is asked again at the next start: no details have number 0.
            detailsVersion: asked && !said ? 0 : metadataVersion,
            kind: kindOf(name, metadata?.mime ?? null) ?? 'picture',
            changedAt: changedAt(node),
            thumbnail: (node.content?.thumbnailBytes ?? 0) > 0,
            said: said?.state === 'open' ? said : null,
        });
        const slot = made.get(id)?.slot ?? table.count;
        putPhoto(table, slot, entry);
        made.set(id, { slot, versionId: currentVersion.id, detailsVersion: metadataVersion });
        unkept++;
    }
    function drop(id: string) {
        const slot = made.get(id)?.slot;
        if (slot === undefined) return;
        const last = dropPhoto(table, slot);
        standing[slot] = standing[last]!;
        standing.length = last;
        made.delete(id);
        if (slot < last) made.get(photoAt(table, slot).id)!.slot = slot;
        unkept++;
    }

    /* Which photos are in the timeline, as the tree now has them (`photosShown`). */
    function judge() {
        const shown = photosShown(table, standing);
        for (let slot = 0; slot < table.count; slot++) {
            const marks = photoMarksAt(table, slot);
            const now = shown[slot] ? marks | PHOTO_SHOWN : marks & ~PHOTO_SHOWN;
            if (now === marks) continue;
            setPhotoMarks(table, slot, now);
            unkept++;
        }
    }

    /*
     * One walk of the tree: what left it leaves the table, what is new or changed is to be read. `whole`:
     * every row is open, so one that isn't there is gone.
     */
    async function walk(startedIn: number, whole: boolean) {
        const onward = pacer(startedIn);
        const folders = backupFolders();
        const backed = new Map<string, boolean>();
        const isBacked = (node: DriveNode) => {
            let known = backed.get(node.parentId!);
            if (known === undefined)
                backed.set(
                    node.parentId!,
                    (known =
                        folders.has(node.parentId!) ||
                        client.ancestorsOf(node.id).some(({ id }) => folders.has(id))),
                );
            return known;
        };
        const photos = client.recentNodes(
            (node) =>
                node.kind === 'file' && node.currentVersion !== null && node.openError === null,
        ) as Photo[];
        const here = new Set<string>();
        const reads: { node: Photo; at: number }[] = [];
        for (const node of photos) {
            if (!(await onward())) return false;
            if (!kindOf(node.name, node.metadata?.mime ?? null)) continue;
            here.add(node.id);
            const held = made.get(node.id);
            if (
                held?.versionId !== node.currentVersion.id ||
                held.detailsVersion !== node.metadataVersion
            ) {
                if (node.metadata?.attributes?.[PHOTO_ATTRIBUTE]) {
                    // Drawn as it was until it's read; one never seen comes then.
                    reads.push({ node, at: changedAt(node) });
                    continue;
                }
                put(node, null, false);
            }
            standing[made.get(node.id)!.slot] = {
                name: node.name,
                mime: node.metadata?.mime ?? null,
                folderId: node.parentId!,
                backedUp: isBacked(node),
            };
        }
        const gone: string[] = [];
        for (const id of made.keys()) {
            if (!(await onward())) return false;
            if (here.has(id)) continue;
            const node = whole ? null : client.catalogued(id);
            // While the tree opens, a row not there yet may still come; one in the Trash won't.
            const left =
                whole ||
                (node !== null &&
                    (node.trashedAt !== null ||
                        client.ancestorsOf(id).some(({ trashedAt }) => trashedAt !== null)));
            if (left) gone.push(id);
        }
        reads.sort((a, b) => a.at - b.at);
        due = reads.map(({ node }) => node);
        // In one go, and told at once: taking a photo out gives another its slot.
        for (const id of gone) drop(id);
        judge();
        walkedAt = performance.now();
        tell({ settled: whole, reading: due.length });
        return true;
    }

    /* The next few photos' values, the newest first. */
    async function read(startedIn: number) {
        const batch = due.splice(-OPEN_BATCH).reverse();
        const said = await client.openPhotos(batch);
        if (session !== startedIn) return;
        const folders = backupFolders();
        for (const [index, node] of batch.entries()) {
            // Gone while it was read. One that changed is due again: the walk goes by what it was made from.
            const now = client.catalogued(node.id);
            const above = client.ancestorsOf(node.id);
            if (!now || now.trashedAt !== null || above.some(({ trashedAt }) => trashedAt !== null))
                continue;
            put(node, said[index]!, true);
            standing[made.get(node.id)!.slot] = {
                name: node.name,
                mime: node.metadata?.mime ?? null,
                folderId: node.parentId!,
                backedUp: above.some(({ id }) => folders.has(id)),
            };
        }
    }

    async function keep(startedIn: number) {
        unkept = 0;
        keptAt = performance.now();
        const { sealed } = await rpc('drivePhotoIndexSeal', {
            userId,
            workspaceId,
            body: packPhotoIndex(table),
        });
        if (session === startedIn) await client.keepPhotoIndex(workspaceId, sealed);
    }

    async function run() {
        if (running || !stop) return;
        const startedIn = session;
        running = true;
        try {
            for (;;) {
                const { phase } = client.catalogueState;
                if (phase !== 'opening' && phase !== 'ready') break;
                const whole = phase === 'ready';
                const since = performance.now() - walkedAt;
                // The first look at the whole tree waits for nothing.
                if (stale && ((whole && !state.settled) || since >= (whole ? TELL_MS : WALK_MS))) {
                    stale = false;
                    if (!(await walk(startedIn, whole))) return;
                } else if (due.length) {
                    await read(startedIn);
                    if (session !== startedIn) return;
                    if (!due.length || performance.now() - toldAt >= TELL_MS) {
                        judge();
                        tell({ reading: due.length });
                    }
                    await turn();
                } else if (stale) await after(TELL_MS);
                if (session !== startedIn) return;
                const done = !stale && !due.length;
                if (whole && unkept) {
                    const wait = keptAt + keepMs - performance.now();
                    // At the end of a long reading at once: a page may be left at any time.
                    if (wait <= 0 || (done && unkept >= OPEN_BATCH)) {
                        judge();
                        await keep(startedIn);
                    } else if (done)
                        keepLater ??= setTimeout(() => {
                            keepLater = undefined;
                            go();
                        }, wait);
                }
                if (session !== startedIn) return;
                if (done && !stale) break;
            }
        } finally {
            if (session === startedIn) running = false;
        }
    }
    // The worker was locked or replaced under it: what is drawn stays, and the next change tries again.
    const failed = (error: unknown) =>
        console.error('The photo index could not be kept in step.', error);
    const go = () => void run().catch(failed);

    /* What this device kept, drawn at once: the tree's word replaces it as it opens. */
    async function load() {
        const startedIn = session;
        if (loadingIn === startedIn) return;
        loadingIn = startedIn;
        try {
            const sealed = await client.keptPhotoIndex(workspaceId);
            const opened =
                sealed && (await rpc('drivePhotoIndexOpen', { userId, workspaceId, sealed }));
            if (session !== startedIn || client.withdrawn) return;
            const kept = opened?.body ? unpackPhotoIndex(opened.body) : null;
            // The web knows no earlier account keys: an index made with some isn't one it wrote.
            if (kept && !kept.earlierKeys) {
                table = kept;
                standing = Array.from({ length: kept.count }, () => null);
                tell();
                const onward = pacer(startedIn);
                for (let slot = 0; slot < kept.count; slot++) {
                    const { id, versionId, detailsVersion } = photoAt(kept, slot);
                    made.set(id, { slot, versionId, detailsVersion });
                    if (!(await onward())) return;
                }
            }
            loaded = true;
        } finally {
            if (loadingIn === startedIn) loadingIn = -1;
        }
        // Not begun yet: the tree says so when it is.
        if (client.catalogueState.phase !== 'idle') heard();
    }

    function heard() {
        if (!stop) return;
        const { phase } = client.catalogueState;
        // Locked, or the server refused the space: nothing of it stays.
        if (phase === 'idle' || client.withdrawn) {
            if (loaded || loadingIn === session) forget();
            return;
        }
        stale = true;
        // Not in the task that opened the last rows.
        if (loaded) void turn().then(go);
        // Locked before, and open again.
        else load().catch(failed);
    }

    return {
        get table(): PhotoTable {
            return table;
        },
        get state() {
            return state;
        },
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        /* What this device kept is drawn first; the tree's word replaces it as it opens. */
        async start() {
            if (stop) return;
            stop = client.subscribeCatalogue(heard);
            await load().catch(failed);
        },
        /* The backup's folders changed: which photos are shown is worked out again. */
        refresh: heard,
        stop() {
            stop?.();
            stop = null;
            forget();
        },
    };
}
export type PhotoIndex = ReturnType<typeof createPhotoIndex>;
