import {
    deviceZone,
    photoAt,
    photoHalves,
    photoIdAt,
    PHOTO_ENTRY_BYTES,
    PHOTO_OWN,
    PHOTO_SHOWN,
    timelineOf,
} from '@hushos/crypto/photo-index';
import type { DriveClient, DriveNode } from '@hushos/drive/client';
import type { PhotoIndex } from '@hushos/drive/photos';

/*
 * What Photos draws (docs/photos-design.md 4): the photo index of the person's own drive and of each family
 * folder on this device, each kept in step by its own client (@hushos/drive/photos), and their photos in one
 * order. Yours is the own drive, and what this person's own phones put in the family's folder; a family's is
 * everything in its folders. Indexes run only while the page is open. Kept free of the app's clients
 * (photos.ts binds them), so it is tested on its own.
 */

type Space = {
    workspaceId: string;
    groupId: string | null;
    /* The family's name, where a folder here has it. */
    family: string | null;
    client: DriveClient;
    index: PhotoIndex;
    /*
     * 'idle': nothing has begun to open its tree. 'whole': every photo of it was in the index once since
     * the page opened; a change later doesn't take that back. 'failed': its tree couldn't be opened, so
     * what it holds isn't known.
     */
    read: 'idle' | 'pending' | 'whole' | 'failed';
    leave: () => void;
};
type SpaceEntry = {
    workspaceId: string;
    groupId: string;
    family: string | null;
    client: DriveClient;
    searchable: boolean;
};

export function createPhotoSpaces({
    own,
    families,
    onFamilies,
    openIndex,
}: {
    own: { workspaceId: string; client: DriveClient };
    families: () => readonly SpaceEntry[];
    onFamilies: (listener: () => void) => () => void;
    openIndex: (
        client: DriveClient,
        workspaceId: string,
        backupFolders: () => ReadonlySet<string>,
    ) => PhotoIndex;
}) {
    let backupFolders: ReadonlySet<string> = new Set();
    let spaces: readonly Space[] = [];
    let version = 0;
    const listeners = new Set<() => void>();
    const tell = () => {
        version++;
        for (const listener of listeners) listener();
    };
    function add({
        workspaceId,
        groupId,
        family,
        client,
    }: Pick<Space, 'workspaceId' | 'groupId' | 'family' | 'client'>): Space {
        const index = openIndex(client, workspaceId, () => backupFolders);
        const reading = () => {
            const { phase } = client.catalogueState;
            return phase === 'failed' || phase === 'idle' ? phase : 'pending';
        };
        const space: Space = {
            workspaceId,
            groupId,
            family,
            client,
            index,
            read: reading(),
            leave() {
                unwatch();
                index.stop();
            },
        };
        index.subscribe(() => {
            if (index.state.settled && !index.state.reading) space.read = 'whole';
            tell();
        });
        const unwatch = client.subscribeCatalogue(() => {
            const now = space.read === 'whole' ? 'whole' : reading();
            if (now === space.read) return;
            space.read = now;
            tell();
        });
        void index.start();
        return space;
    }
    /* The folders a family's latest check accepted, and no other: one that closes goes from the page at once. */
    function follow() {
        const open = families().filter(({ searchable }) => searchable);
        const kept = spaces.filter(
            (space) =>
                space.groupId === null ||
                open.some(
                    ({ workspaceId, client }) =>
                        workspaceId === space.workspaceId && client === space.client,
                ),
        );
        const added = open
            .filter((entry) => !kept.some((space) => space.workspaceId === entry.workspaceId))
            .map(add);
        const left = spaces.filter((space) => !kept.includes(space));
        if (!added.length && !left.length) return;
        spaces = [...kept, ...added];
        for (const space of left) space.leave();
        tell();
    }
    return {
        start() {
            spaces = [add({ ...own, groupId: null, family: null })];
            // Whoever drew before had no spaces at all: that isn't a library without photos.
            tell();
            follow();
            const unfollow = onFamilies(follow);
            return () => {
                unfollow();
                const those = spaces;
                spaces = [];
                for (const space of those) space.leave();
            };
        },
        /* The folders this person's phones back up to, once they are known: what is a photo goes by them. */
        backsUpTo(folders: ReadonlySet<string>) {
            if (folders === backupFolders) return;
            backupFolders = folders;
            for (const { index } of spaces) index.refresh();
        },
        /* Asks again for what couldn't be opened. */
        retry() {
            for (const { workspaceId, client, read } of spaces)
                // How it went is the catalogue's to say.
                if (read === 'failed') void client.buildCatalogue(workspaceId).catch(() => {});
        },
        spaces: () => spaces,
        version: () => version,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
    };
}
export type PhotoSpaces = ReturnType<typeof createPhotoSpaces>;

/* The photos of a page, newest first. `groupId`: a family's; null for this person's own. */
export function photosOf(spaces: readonly Space[], groupId: string | null) {
    const those = groupId === null ? spaces : spaces.filter((space) => space.groupId === groupId);
    const tables = those.map(({ index, groupId: family }) => ({
        table: index.table,
        wanted: groupId === null && family !== null ? PHOTO_SHOWN | PHOTO_OWN : PHOTO_SHOWN,
    }));
    const { source, slot, months } = timelineOf(tables);
    /* A photo as the index has it, for drawing it: nothing more is known of it until its row is open. */
    const at = (photo: number) => {
        const space = those[source[photo]!]!;
        const entry = photoAt(tables[source[photo]!]!.table, slot[photo]!);
        const { state, at: moment } = entry.taken;
        const local = state === 'local' || state === 'local-no-offset';
        return {
            ...entry,
            workspaceId: space.workspaceId,
            groupId: space.groupId,
            family: space.family,
            /* What the clock said, as if it were UTC's: where the photo stands. */
            clock: local ? moment : moment + deviceZone(moment) * 60_000,
        };
    };
    const ids: string[] = [];
    let halves: ReadonlyMap<string, readonly string[]>[] | undefined;
    return {
        months,
        count: slot.length,
        at,
        /* Its id alone: spelled out once, as a selection reads thousands of them. */
        idAt: (photo: number) =>
            (ids[photo] ??= photoIdAt(tables[source[photo]!]!.table, slot[photo]!)),
        /* Where a photo stands in the order, or -1. */
        indexOf(id: string) {
            // By its first bytes: spelling out 50,000 ids to compare them would hold the page.
            const starts = Number.parseInt(id.slice(0, 8), 16);
            const views = tables.map(
                ({ table: { bytes } }) =>
                    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            );
            for (let photo = 0; photo < slot.length; photo++)
                if (
                    views[source[photo]!]!.getUint32(slot[photo]! * PHOTO_ENTRY_BYTES) === starts &&
                    at(photo).id === id
                )
                    return photo;
            return -1;
        },
        /* Its row, once it is open here and still where the photos are; null before, and once it is gone. */
        row(photo: number): DriveNode | null {
            const { client } = those[source[photo]!]!;
            const { id, versionId } = at(photo);
            const node = client.catalogued(id);
            return node && node.currentVersion?.id === versionId && isLive(client, node)
                ? node
                : null;
        },
        /* The same, once the server's word on it is in: only then does anything open it or act on it. */
        settled(photo: number): DriveNode | null {
            const { client } = those[source[photo]!]!;
            const node = this.row(photo);
            return node && client.rowSettled(node.id) ? node : null;
        },
        /*
         * Photos with what stands hidden behind each: a Live Photo's video, a JPEG's RAW, where they are
         * in one folder and settled too. What moves, copies, downloads or deletes a photo takes them along.
         */
        whole: (nodes: readonly DriveNode[]): DriveNode[] => {
            halves ??= tables.map(({ table }) => photoHalves(table));
            // Once each: a copy of a JPEG beside it has the same RAW.
            const whole = nodes.flatMap((node) => {
                const at = those.findIndex((space) => space.workspaceId === node.workspaceId);
                if (at < 0) return [node];
                const { client } = those[at]!;
                const behind = (halves![at]!.get(node.id) ?? []).flatMap((id) => {
                    const half = client.catalogued(id);
                    return half &&
                        half.parentId === node.parentId &&
                        isLive(client, half) &&
                        client.rowSettled(id)
                        ? [half]
                        : [];
                });
                return [node, ...behind];
            });
            return [...new Map(whole.map((node) => [node.id, node])).values()];
        },
        clients: those.map(({ client }) => client),
        /* Whether a space's photos are among these: no more, once it closed. */
        holds: (workspaceId: string) => those.some((space) => space.workspaceId === workspaceId),
        /*
         * How reading each of them went. Null while nothing was begun: the own drive is always one of
         * `spaces`, so none at all isn't a library without photos.
         */
        read: spaces.length
            ? those.map(({ groupId: family, read }) => ({ family: family !== null, read }))
            : null,
    };
}
export type Photos = ReturnType<typeof photosOf>;
export type Photo = ReturnType<Photos['at']>;

const isLive = (client: DriveClient, node: DriveNode) =>
    node.trashedAt === null &&
    node.openError === null &&
    client.ancestorsOf(node.id).every(({ trashedAt }) => trashedAt === null);
