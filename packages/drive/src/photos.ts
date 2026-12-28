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
    PHOTO_YOURS,
    photoInYours,
    putPhoto,
    setPhotoMarks,
    unpackPhotoIndex,
    type PhotoStanding,
    type PhotoTable,
} from '@hushos/crypto/photo-index';
import { PHOTO_ATTRIBUTE } from '@hushos/crypto/drive';
import { isAlbum } from './album';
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
/* Where it couldn't be kept: as often again, twice as long after each time. */
const KEEP_AGAIN = 4;
/* While the tree opens it says so with every few rows: walked no oftener than this. */
const WALK_MS = 1_000;

export type PhotoIndexSource = Pick<
    DriveClient,
    | 'recentNodes'
    | 'catalogued'
    | 'ancestorsOf'
    | 'subscribeCatalogue'
    | 'catalogueState'
    | 'catalogues'
    | 'withdrawn'
    | 'openPhotos'
    | 'newestFiles'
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
    /*
     * The tree is open, and every entry says what the tree does now. It isn't settled from the moment the
     * tree changes until it was walked again, nor while a photo that changed waits to be read. Until then
     * nothing drawn can be acted on.
     */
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

export function createPhotoIndex(options: PhotoIndexOptions) {
    const { client, workspaceId } = options;
    const listeners = new Set<() => void>();
    const nothing = emptyPhotoTable();
    let state: PhotoIndexState = { revision: 0, settled: false, reading: 0 };
    let run: Run | null = null;
    let stop: (() => void) | null = null;

    function set(next: PhotoIndexState) {
        state = next;
        for (const listener of listeners) listener();
    }
    const tell = (patch: Partial<PhotoIndexState>) =>
        set({ ...state, ...patch, revision: state.revision + 1 });
    const begin = () => {
        run = createRun(options, tell);
        return run.load();
    };
    function end() {
        if (!run) return;
        run.end();
        run = null;
        tell({ settled: false, reading: 0 });
    }

    function heard() {
        const { phase } = client.catalogueState;
        // Locked, the server refused the space, or the client went on to another account's.
        if (phase === 'idle' || client.withdrawn || !client.catalogues(workspaceId)) end();
        // Locked before, and open again.
        else if (!run) void begin();
        else again();
    }
    /* Something changed, and maybe a photo: until the tree was walked again, nobody knows. */
    function again() {
        run?.heard();
        if (state.settled) set({ ...state, settled: false });
    }

    return {
        get table(): PhotoTable {
            return run?.table ?? nothing;
        },
        get state() {
            return state;
        },
        /* The row of a photo drawn ahead of the tree (`look`), until the tree is open. */
        early: (id: string): DriveNode | null => run?.early.get(id) ?? null,
        /* Whether what is drawn is only the newest of it, the rest still to come. */
        get isEarly() {
            return Boolean(run?.early.size);
        },
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        /* What this device kept is drawn first; the tree's word replaces it as it opens. */
        async start() {
            if (stop) return;
            stop = client.subscribeCatalogue(heard);
            await begin();
        },
        /* The backup's folders changed: which photos are shown is worked out again. */
        refresh: again,
        stop() {
            stop?.();
            stop = null;
            end();
        },
    };
}
export type PhotoIndex = ReturnType<typeof createPhotoIndex>;

/*
 * One run of the index, from a start, or an unlock, to the next stop, lock or refusal. The table and all
 * that is scheduled or awaited are the run's own, so whatever comes back after its end changes nothing of
 * the next one's.
 */
type Run = ReturnType<typeof createRun>;
function createRun(
    {
        client,
        rpc,
        userId,
        workspaceId,
        kindOf,
        backupFolders = () => new Set(),
        keepMs = KEEP_MS,
    }: PhotoIndexOptions,
    told: (patch: Partial<PhotoIndexState>) => void,
) {
    let table = emptyPhotoTable();
    /* By file, what is in the table; and beside the table, where each stands in the tree as last seen. */
    const made = new Map<string, Made>();
    let standing: (PhotoStanding | null)[] = [];
    /* The photos to read, the newest last. */
    let due: Photo[] = [];
    /* Those in the table as they were before their file changed, until they're read again. */
    const behind = new Set<string>();
    let over = false;
    let running = false;
    /* What this device kept is in the table, or there is none: nothing is worked out before that. */
    let loaded = false;
    /* The newest photos of a device that held nothing, drawn while its tree is on its way (`look`). */
    const early = new Map<string, Photo>();
    let looked = false;
    /* The tree changed since the last walk began. */
    let stale = true;
    /* The last walk was of the whole tree. */
    let whole = false;
    /* Changes to the table since it was last kept, and how often keeping it failed since. */
    let unkept = 0;
    let failures = 0;
    let walkedAt = -Infinity;
    let toldAt = 0;
    let keptAt = -Infinity;
    let keepLater: ReturnType<typeof setTimeout> | undefined;

    function tell() {
        toldAt = performance.now();
        // Every entry is what the tree has now: a photo that isn't there yet is `reading`.
        told({ settled: whole && !stale && !behind.size, reading: due.length });
    }

    /* A turn for the page once this has held it for a while; false when the run ended meanwhile. */
    function pacer() {
        let since = performance.now();
        return async () => {
            if (performance.now() - since < TURN_MS) return true;
            await turn();
            since = performance.now();
            return !over;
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
        behind.delete(id);
        unkept++;
    }
    function drop(id: string) {
        const slot = made.get(id)?.slot;
        if (slot === undefined) return;
        const last = dropPhoto(table, slot);
        standing[slot] = standing[last]!;
        standing.length = last;
        made.delete(id);
        behind.delete(id);
        if (slot < last) made.get(photoAt(table, slot).id)!.slot = slot;
        unkept++;
    }

    const inAlbum = (folderId: string) => {
        const folder = client.catalogued(folderId);
        return folder !== null && isAlbum(folder);
    };
    /* Which photos are in the timeline, and which of a family's in Yours, as the tree now has them. */
    function judge() {
        const shown = photosShown(table, standing);
        for (let slot = 0; slot < table.count; slot++) {
            const marks = photoMarksAt(table, slot);
            const now =
                (marks & ~(PHOTO_SHOWN | PHOTO_YOURS)) |
                (shown[slot] ? PHOTO_SHOWN : 0) |
                (photoInYours(marks, standing[slot]!) ? PHOTO_YOURS : 0);
            if (now === marks) continue;
            setPhotoMarks(table, slot, now);
            unkept++;
        }
    }

    /*
     * One walk of the tree: what left it leaves the table, what is new or changed is to be read. `all`:
     * every row is open, so one that isn't there is gone. False once the run is over.
     */
    async function walk(all: boolean) {
        const onward = pacer();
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
                    if (held) behind.add(node.id);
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
                album: inAlbum(node.parentId!),
            };
        }
        const gone: string[] = [];
        for (const id of made.keys()) {
            if (!(await onward())) return false;
            if (here.has(id)) continue;
            const node = all ? null : client.catalogued(id);
            // While the tree opens, a row not there yet may still come; one in the Trash won't.
            const left =
                all ||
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
        whole = all;
        if (all) early.clear();
        walkedAt = performance.now();
        tell();
        return true;
    }

    /*
     * With nothing kept here, the whole feed is pulled before one row opens: at 50,000 files, half a minute.
     * What the space's newest changes brought is drawn meanwhile, and goes again where the tree, once it is
     * open, doesn't have it, as with an index this device kept.
     */
    async function look() {
        const newest = await client.newestFiles(workspaceId, () => !over);
        if (!newest) return;
        const photos = newest.files.filter(({ node }) =>
            kindOf(node.name, node.metadata?.mime ?? null),
        );
        const said: (OpenedPhoto | null)[] = [];
        for (let at = 0; at < photos.length; at += OPEN_BATCH) {
            const batch = photos.slice(at, at + OPEN_BATCH).map(({ node }) => node);
            said.push(...(await client.openPhotos(batch)));
            // The tree opens now, and says all of this itself.
            if (!newest.early()) return;
        }
        if (!photos.length) return;
        const folders = backupFolders();
        for (const [index, { node, above }] of photos.entries()) {
            const photo = node as Photo;
            put(photo, said[index]!, Boolean(node.metadata?.attributes?.[PHOTO_ATTRIBUTE]));
            standing[made.get(node.id)!.slot] = {
                name: node.name,
                mime: node.metadata?.mime ?? null,
                folderId: node.parentId!,
                backedUp: above.some((id) => folders.has(id)),
                // The folder isn't open yet; the tree says so as it opens.
                album: false,
            };
            early.set(node.id, photo);
        }
        judge();
        tell();
    }

    /* The next few photos' values, the newest first. */
    async function read() {
        const batch = due.splice(-OPEN_BATCH).reverse();
        const said = await client.openPhotos(batch);
        if (over) return;
        const folders = backupFolders();
        for (const [index, node] of batch.entries()) {
            // What the tree has now. Gone meanwhile, or changed: said of what it was, so it's dropped, and
            // the walk that news brings has the photo read as it is.
            const now = client.catalogued(node.id);
            const above = client.ancestorsOf(node.id);
            if (
                !now ||
                now.currentVersion?.id !== node.currentVersion.id ||
                now.metadataVersion !== node.metadataVersion ||
                now.trashedAt !== null ||
                above.some(({ trashedAt }) => trashedAt !== null)
            )
                continue;
            put(node, said[index]!, true);
            standing[made.get(node.id)!.slot] = {
                name: now.name,
                mime: now.metadata?.mime ?? null,
                folderId: now.parentId!,
                backedUp: above.some(({ id }) => folders.has(id)),
                album: inAlbum(now.parentId!),
            };
        }
    }

    /*
     * The sealed copy for the next time. It's a help and no more: where it can't be kept (a full disk, a
     * browser that keeps nothing) the index goes on without, and tries again a few times, later each time.
     */
    async function keep() {
        const changes = unkept;
        keptAt = performance.now();
        try {
            const { sealed } = await rpc('drivePhotoIndexSeal', {
                userId,
                workspaceId,
                body: packPhotoIndex(table),
            });
            if (over) return;
            await client.keepPhotoIndex(workspaceId, sealed);
            unkept -= changes;
            failures = 0;
        } catch (error) {
            failures++;
            if (!over) console.warn('The photo index could not be kept.', error);
        }
    }

    async function work() {
        if (running || over || !loaded) return;
        running = true;
        try {
            for (;;) {
                const { phase } = client.catalogueState;
                if (phase !== 'opening' && phase !== 'ready') break;
                // The client opened another account's meanwhile.
                if (!client.catalogues(workspaceId)) break;
                const all = phase === 'ready';
                const since = performance.now() - walkedAt;
                // The first look at the whole tree waits for nothing.
                if (stale && ((all && !whole) || since >= (all ? TELL_MS : WALK_MS))) {
                    stale = false;
                    if (!(await walk(all))) return;
                } else if (due.length) {
                    await read();
                    if (over) return;
                    if (!due.length || performance.now() - toldAt >= TELL_MS) {
                        judge();
                        tell();
                    }
                    await turn();
                } else if (stale) await after(TELL_MS);
                if (over) return;
                const done = !stale && !due.length;
                if (whole && unkept && failures <= KEEP_AGAIN) {
                    const wait = keptAt + keepMs * 2 ** failures - performance.now();
                    // At the end of a long reading at once: a page may be left at any time.
                    if (wait <= 0 || (done && !failures && unkept >= OPEN_BATCH)) {
                        judge();
                        await keep();
                        continue;
                    }
                    if (done)
                        keepLater ??= setTimeout(() => {
                            keepLater = undefined;
                            go();
                        }, wait);
                }
                if (done) break;
            }
        } finally {
            running = false;
        }
    }
    // The worker was locked or replaced under it: what is drawn stays, and the next change tries again.
    const go = () =>
        void work().catch((error: unknown) => {
            if (!over) console.error('The photo index could not be kept in step.', error);
        });

    /* What this device kept, or null: also where it can't be read, since the tree has it all. */
    async function kept() {
        try {
            const sealed = await client.keptPhotoIndex(workspaceId);
            if (!sealed || over) return null;
            const { body } = await rpc('drivePhotoIndexOpen', { userId, workspaceId, sealed });
            const index = body && unpackPhotoIndex(body);
            // The web knows no earlier account keys: an index made with some isn't one it wrote.
            return index && !index.earlierKeys ? index : null;
        } catch (error) {
            if (!over) console.warn('The kept photo index could not be read.', error);
            return null;
        }
    }
    function heard() {
        stale = true;
        if (!loaded) return;
        const { phase, pulled } = client.catalogueState;
        if (phase === 'pulling' && pulled > 0 && !looked && !table.count) {
            looked = true;
            // A help and no more: without it they come with the tree.
            look().catch(() => {});
        }
        // Not in the task that opened the last rows.
        void turn().then(go);
    }

    return {
        get table() {
            return table;
        },
        early,
        /* What this device kept, drawn at once: the tree's word replaces it as it opens. */
        async load() {
            const index = await kept();
            if (over) return;
            if (index && !client.withdrawn) {
                table = index;
                standing = Array.from({ length: index.count }, () => null);
                tell();
                const onward = pacer();
                for (let slot = 0; slot < index.count; slot++) {
                    const { id, versionId, detailsVersion } = photoAt(index, slot);
                    made.set(id, { slot, versionId, detailsVersion });
                    if (!(await onward())) return;
                }
            }
            loaded = true;
            // Not begun yet: the tree says so when it is.
            if (client.catalogueState.phase !== 'idle') heard();
        },
        heard,
        end() {
            over = true;
            clearTimeout(keepLater);
        },
    };
}
