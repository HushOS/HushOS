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
     * is wrapped under its key until it has (uploads wait in the queue meanwhile). `mayShare`:
     * the family's sharing setting lets this person share from its folders
     * (docs/family-sharing-design.md 1).
     */
    | { kind: 'family'; writable: boolean; waiting: boolean; mayShare: boolean }
    /*
     * Shared with this person by someone else. `editor`: the share nearest it is an editor's.
     * `besideIt`: they may also add beside it, in its folder, which needs an editor's share on a
     * folder above it: a file shared on its own has none. For a folder on screen, in it.
     */
    | { kind: 'shared'; editor: boolean; besideIt: boolean };

export type FolderCapabilities = {
    versions: boolean;
    /* Copy within the same place. Out of a family folder a copy is offered only by a move that is refused. */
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
    /* Share with people, and links. */
    share: boolean;
    /*
     * Who can open, as the list's column: in My files from this person's own sharing, in a
     * family folder from the folder's shares and links, which every member sees (as in Info).
     */
    whoCanOpen: boolean;
    /* A re-encrypted copy of someone else's item into My files. */
    saveCopy: boolean;
    report: boolean;
    /*
     * Restore and Delete forever, from the Trash: a family folder's trashed items are put back or
     * deleted through its own client, only where this device may write there. What someone else
     * shared and an editor trashed goes to its owner's Trash, never this person's.
     */
    restore: boolean;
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
                whoCanOpen: true,
                saveCopy: false,
                report: false,
                restore: true,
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
                // Sharing as the family's managers set it, and only where a share's record can be
                // signed and listed now (docs/family-sharing-design.md).
                share: place.mayShare && place.writable && !place.waiting,
                // Every member sees who outside the family can open the family's items.
                whoCanOpen: true,
                saveCopy: false,
                report: false,
                // Putting back or deleting is a write like any other: only where this device may.
                restore: place.writable,
            };
        case 'shared':
            return {
                // Earlier versions are an editor's to see, as on the phones.
                versions: place.editor,
                copy: true,
                change: place.editor,
                edit: place.editor,
                // Into the owner's drive, and of their storage.
                add: place.editor,
                makeFolder: place.editor,
                // Their results land beside the source.
                tools: place.editor && place.besideIt,
                tags: false,
                share: false,
                whoCanOpen: false,
                saveCopy: true,
                report: true,
                restore: false,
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
        family: { writable: boolean; waiting: boolean; mayShare: boolean } | null;
        workspaceId: string;
        /*
         * For an item shared with this person: whether the share nearest it is an editor's, and
         * whether the one over the folder on screen is too (lib/drive/shared-folder.ts).
         */
        editor: (item: T) => boolean;
        besideIt: (item: T) => boolean;
    },
    item: T,
): FolderPlace {
    if (view.family) return { kind: 'family', ...view.family };
    return item.workspaceId === view.workspaceId
        ? { kind: 'mine' }
        : { kind: 'shared', editor: view.editor(item), besideIt: view.besideIt(item) };
}

/*
 * Where an item shown outside a folder screen is: Home's Recent and tag lists, search, the Trash,
 * Shared with me. Each item carries its own place there, as the folder screen it lives in would
 * give it: a family folder's (as `family` finds its workspace on this device), this account's own,
 * or someone else's share.
 */
export function listedPlaceOf<T extends { workspaceId: string }>(
    view: {
        workspaceId: string;
        /*
         * The family folder an item is in, with what this device may do there; null for none.
         * `mayShare` unknown here reads as not: Share is offered from the item's folder screen.
         */
        family: (item: T) => { writable: boolean; waiting: boolean; mayShare?: boolean } | null;
        editor: (item: T) => boolean;
    },
    item: T,
): FolderPlace {
    const family = view.family(item);
    if (family) return { kind: 'family', ...family, mayShare: family.mayShare ?? false };
    // Someone else's item away from its folder is the top of a share (Shared with me): nothing of
    // its owner's above it here to put a tool's result in.
    return item.workspaceId === view.workspaceId
        ? { kind: 'mine' }
        : { kind: 'shared', editor: view.editor(item), besideIt: false };
}

export type ListCapabilities = FolderCapabilities & {
    /* Move: one picker, so one place (and its tree) to pick in. */
    move: boolean;
    /* Move to Trash. */
    trash: boolean;
};

/*
 * What a list's selection offers: what every item in it may, as in a folder (selectionCapabilities).
 * A list can hold items of several places at once, which a folder never does: what is picked in one
 * place (a folder to move or copy into, a tag list, the folder a tool's result lands in) is then
 * not offered, while what each item does in its own place (rename, colour, trash, download) is.
 *
 * `top`: the item is the top of something shared with this person (Shared with me's rows), with
 * nothing of its owner's above it here. Move and Copy have no folder of that share to go to, and
 * Move to Trash would take it out of its owner's drive for everyone it is shared with, into the
 * owner's Trash, where this person can't put it back; all three are done inside the shared folder.
 */
export function listCapabilities(
    items: readonly { workspaceId: string; place: FolderPlace; top?: boolean }[],
): ListCapabilities {
    const caps = selectionCapabilities(items.map((item) => item.place));
    const onePlace = items.every((item) => item.workspaceId === items[0]?.workspaceId);
    const below = items.every((item) => !item.top);
    return {
        ...caps,
        copy: caps.copy && onePlace && below,
        tags: caps.tags && onePlace,
        tools: caps.tools && onePlace,
        move: caps.change && onePlace && below,
        trash: caps.change && below,
    };
}
