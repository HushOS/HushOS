/*
 * What the folder screen offers for an item, decided here and nowhere else
 * (docs/folder-capabilities.md). My files, a family folder and a folder shared
 * with this person are one screen (components/drive/folder-view.tsx); what
 * differs between them is this table. The phones keep the same table
 * (iOS FolderCapabilities, Android FolderCapabilities), cell for cell.
 */

/* Where an item is, as far as what may be done with it goes. */
export type FolderPlace =
    | { kind: 'mine' }
    /*
     * In a family folder. `writable`: this person may write there and this device could check
     * the family's keys. `waiting`: a key change has not reached the folder yet, so nothing new
     * is wrapped under its key until it has (uploads wait in the queue meanwhile).
     */
    | { kind: 'family'; writable: boolean; waiting: boolean }
    /* Shared with this person by someone else; `editor`: the share nearest it is an editor's. */
    | { kind: 'shared'; editor: boolean };

export type FolderCapabilities = {
    versions: boolean;
    /* Copy within the same place; only Move crosses between My files and a family folder. */
    copy: boolean;
    /* Rename, move, colour, delete. */
    change: boolean;
    /* Edit a file in place: its saves are new versions wrapped under its key, so a key change waits. */
    edit: boolean;
    /* Upload and paste: an upload waits out a key change in the queue. */
    add: boolean;
    /* A new folder is wrapped under this one's key, so it waits for a key change. */
    makeFolder: boolean;
    /* Edit, convert, edit pages, extract, compress: their results are new files beside the source. */
    tools: boolean;
    /* Change the tags an item carries, and the tag list they come from. */
    tags: boolean;
    /* Share with people, links, and the Who can open column. */
    share: boolean;
    /* A re-encrypted copy of someone else's item into My files. */
    saveCopy: boolean;
    report: boolean;
};

export function folderCapabilities(place: FolderPlace): FolderCapabilities {
    switch (place.kind) {
        case 'mine':
            return {
                versions: true,
                copy: true,
                change: true,
                edit: true,
                add: true,
                makeFolder: true,
                tools: true,
                tags: true,
                share: true,
                saveCopy: false,
                report: false,
            };
        case 'family':
            return {
                versions: true,
                copy: place.writable,
                change: place.writable,
                edit: place.writable && !place.waiting,
                add: place.writable,
                makeFolder: place.writable && !place.waiting,
                tools: place.writable && !place.waiting,
                // The family folder's own tag list, sealed under its key: a key change re-seals
                // it with the member list, not by the walk, so like a colour it waits for nothing.
                // A read-only folder shows its tags without offering to change them.
                tags: place.writable,
                // Family sharing comes later (docs/folder-capabilities.md).
                share: false,
                saveCopy: false,
                report: false,
            };
        case 'shared':
            return {
                // Earlier versions are an editor's to see, as on the phones.
                versions: place.editor,
                copy: true,
                change: place.editor,
                edit: place.editor,
                // The web adds nothing to a folder shared with this person yet (the phones do,
                // for an editor): docs/folder-capabilities.md names the gap.
                add: false,
                makeFolder: false,
                tools: false,
                tags: false,
                share: false,
                saveCopy: true,
                report: true,
            };
    }
}

/* What a selection may have done to it: only what every item in it may. */
export function selectionCapabilities(places: FolderPlace[]): FolderCapabilities {
    const all = places.map(folderCapabilities);
    const first = all[0] ?? folderCapabilities({ kind: 'mine' });
    const keys = Object.keys(first) as (keyof FolderCapabilities)[];
    return Object.fromEntries(
        keys.map((key) => [key, all.length > 0 && all.every((caps) => caps[key])]),
    ) as FolderCapabilities;
}

/*
 * Where an item seen in a folder screen is: in a family folder's screen, that family folder;
 * otherwise this account's own if it is in this account's workspace, and shared if not.
 */
export function placeOf<T extends { workspaceId: string }>(
    view: {
        family: { writable: boolean; waiting: boolean } | null;
        workspaceId: string;
        /* For an item shared with this person: whether the share nearest it is an editor's. */
        editor: (item: T) => boolean;
    },
    item: T,
): FolderPlace {
    if (view.family) return { kind: 'family', ...view.family };
    return item.workspaceId === view.workspaceId
        ? { kind: 'mine' }
        : { kind: 'shared', editor: view.editor(item) };
}
