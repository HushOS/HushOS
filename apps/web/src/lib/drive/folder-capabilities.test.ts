import { describe, expect, test } from 'vitest';
import {
    folderCapabilities,
    listCapabilities,
    listedPlaceOf,
    placeOf,
    selectionCapabilities,
    type FolderCapabilities,
    type FolderPlace,
} from './folder-capabilities';
import { createSpaceRegistry, type WriteTarget } from './space-registry';

const MINE = 'ws-mine';
const OTHER = 'ws-someone-else';
const changing: (keyof FolderCapabilities)[] = [
    'copy',
    'change',
    'edit',
    'add',
    'makeFolder',
    'tools',
    'tags',
];

describe('a family folder', () => {
    test('shows who can open its items to every member, whatever the sharing setting', () => {
        // Every member sees who outside the family can open the family's items (as in Info),
        // a member who may not share and a folder they may not write included.
        for (const mayShare of [true, false])
            for (const writable of [true, false])
                expect(
                    folderCapabilities({ kind: 'family', writable, waiting: false, mayShare })
                        .whoCanOpen,
                ).toBe(true);
        expect(folderCapabilities({ kind: 'mine' }).whoCanOpen).toBe(true);
        // Someone else's share: who else they shared it with is theirs to know.
        expect(
            folderCapabilities({ kind: 'shared', editor: true, besideIt: true }).whoCanOpen,
        ).toBe(false);
    });

    test('that this device may not write offers nothing that adds to it or changes it', () => {
        const caps = folderCapabilities({
            kind: 'family',
            writable: false,
            waiting: false,
            mayShare: true,
        });
        for (const key of changing) expect(caps[key], key).toBe(false);
        // Reading stays: earlier versions are still there to look at.
        expect(caps.versions).toBe(true);
    });

    test('a key change has not reached: uploads queue, but nothing new is wrapped under its key', () => {
        const caps = folderCapabilities({
            kind: 'family',
            writable: true,
            waiting: true,
            mayShare: true,
        });
        expect(caps.add).toBe(true);
        expect(caps.change).toBe(true);
        expect(caps.makeFolder).toBe(false);
        expect(caps.tools).toBe(false);
        // Renaming waits for nothing, but an edit is a new version under the folder's key.
        expect(caps.edit).toBe(false);
    });

    test('offers Share only when the family’s setting allows this person, and the folder takes a write now', () => {
        for (const writable of [true, false])
            for (const waiting of [true, false])
                for (const mayShare of [true, false]) {
                    const caps = folderCapabilities({
                        kind: 'family',
                        writable,
                        waiting,
                        mayShare,
                    });
                    // A share's record is signed and listed under the folder's key as it is now.
                    expect(caps.share, `${writable} ${waiting} ${mayShare}`).toBe(
                        mayShare && writable && !waiting,
                    );
                    // Tags where the folder takes writes, whatever the sharing setting.
                    expect(caps.tags).toBe(writable);
                    // Never saved to My files or reported from.
                    expect(caps.saveCopy).toBe(false);
                    expect(caps.report).toBe(false);
                }
    });

    test('a selection mixing a family item and one of my own offers Share only if both may be shared', () => {
        const family = { kind: 'family' as const, writable: true, waiting: false };
        expect(selectionCapabilities([{ kind: 'mine' }, { ...family, mayShare: true }]).share).toBe(
            true,
        );
        expect(
            selectionCapabilities([{ kind: 'mine' }, { ...family, mayShare: false }]).share,
        ).toBe(false);
    });

    test('tags its items only where this device may write, even while a key change walks it', () => {
        // The family's tag list is re-sealed with the member list, so the walk holds nothing up.
        expect(
            folderCapabilities({ kind: 'family', writable: true, waiting: true, mayShare: false })
                .tags,
        ).toBe(true);
        expect(
            folderCapabilities({ kind: 'family', writable: true, waiting: false, mayShare: false })
                .tags,
        ).toBe(true);
        // Read-only: its tags show, but nothing changes them from here.
        for (const waiting of [true, false])
            expect(
                folderCapabilities({ kind: 'family', writable: false, waiting, mayShare: false })
                    .tags,
            ).toBe(false);
    });

    test('offers Versions, as My files does', () => {
        expect(
            folderCapabilities({ kind: 'family', writable: true, waiting: false, mayShare: false })
                .versions,
        ).toBe(true);
    });
});

describe('a selection', () => {
    test('mixing my own items and a shared one offers neither Share nor Tags', () => {
        const caps = selectionCapabilities([
            { kind: 'mine' },
            { kind: 'shared', editor: true, besideIt: true },
        ]);
        expect(caps.share).toBe(false);
        expect(caps.tags).toBe(false);
        // Nor Save a copy, which only someone else's items have.
        expect(caps.saveCopy).toBe(false);
    });

    test('that is empty offers nothing', () => {
        const caps = selectionCapabilities([]);
        for (const value of Object.values(caps)) expect(value).toBe(false);
    });
});

describe('something shared with this person', () => {
    test('by a viewer offers no change and no earlier versions; by an editor, both', () => {
        const viewer = folderCapabilities({ kind: 'shared', editor: false, besideIt: false });
        expect(viewer.change).toBe(false);
        expect(viewer.versions).toBe(false);
        const editor = folderCapabilities({ kind: 'shared', editor: true, besideIt: true });
        expect(editor.change).toBe(true);
        expect(editor.versions).toBe(true);
        // Either way it can be saved to My files or reported, and never shared on or tagged.
        for (const caps of [viewer, editor]) {
            expect(caps.saveCopy).toBe(true);
            expect(caps.report).toBe(true);
            expect(caps.share).toBe(false);
            expect(caps.tags).toBe(false);
        }
    });

    test('takes uploads, new folders and tools’ results from an editor, and nothing from a viewer', () => {
        const adds = (place: FolderPlace) => {
            const { add, makeFolder, tools } = folderCapabilities(place);
            return { add, makeFolder, tools };
        };
        expect(adds({ kind: 'shared', editor: true, besideIt: true })).toEqual({
            add: true,
            makeFolder: true,
            tools: true,
        });
        // Whatever is said of the folder above, a viewer's item is not read into a tool here.
        for (const besideIt of [true, false])
            expect(adds({ kind: 'shared', editor: false, besideIt })).toEqual({
                add: false,
                makeFolder: false,
                tools: false,
            });
        // A file shared on its own: its folder isn't this person's to put a result in.
        expect(adds({ kind: 'shared', editor: true, besideIt: false }).tools).toBe(false);
    });

    test('selected beside something a tool can’t save beside offers no tool for either', () => {
        const editors = { kind: 'shared' as const, editor: true };
        expect(
            selectionCapabilities([
                { ...editors, besideIt: true },
                { ...editors, besideIt: false },
            ]).tools,
        ).toBe(false);
    });
});

describe('where an item is', () => {
    test('in My files, an item from another account’s workspace is shared, not mine', () => {
        const view = {
            family: null,
            workspaceId: MINE,
            editor: () => false,
            besideIt: () => false,
        };
        expect(placeOf(view, { workspaceId: MINE })).toEqual({ kind: 'mine' });
        expect(placeOf(view, { workspaceId: OTHER })).toEqual({
            kind: 'shared',
            editor: false,
            besideIt: false,
        });
    });

    test('in a family folder’s screen, every item is the family’s and carries its write state', () => {
        const view = {
            family: { writable: false, waiting: true, mayShare: true },
            workspaceId: MINE,
            editor: () => true,
            besideIt: () => true,
        };
        expect(placeOf(view, { workspaceId: OTHER })).toEqual({
            kind: 'family',
            writable: false,
            waiting: true,
            mayShare: true,
        });
    });
});

describe('the Trash', () => {
    test('puts back and deletes forever only where this device may write, never a share', () => {
        expect(folderCapabilities({ kind: 'mine' }).restore).toBe(true);
        expect(
            folderCapabilities({ kind: 'family', writable: true, waiting: true, mayShare: false })
                .restore,
        ).toBe(true);
        for (const waiting of [true, false])
            expect(
                folderCapabilities({ kind: 'family', writable: false, waiting, mayShare: false })
                    .restore,
            ).toBe(false);
        // What an editor trashed in someone else's folder is in its owner's Trash, not this one.
        expect(folderCapabilities({ kind: 'shared', editor: true, besideIt: true }).restore).toBe(
            false,
        );
    });
});

/*
 * Home and search show a family folder's item away from its folder's page. Its place is found
 * the way Home finds it (the space registry's familyAccess, then listedPlaceOf), so it offers what
 * its folder's own screen offers, and nothing more where the family's client refuses changes.
 */
describe('a list outside a folder screen', () => {
    const FAMILY = 'ws-family';
    type Fake = { close(): void; knows(id: string): boolean };
    const client = (): Fake => ({ close() {}, knows: () => false });
    const parent: WriteTarget = {
        id: 'folder',
        keyEpoch: 2,
        workspaceId: FAMILY,
        parentKeyEpoch: 2,
    };
    function setup() {
        const state = { refusal: null as string | null, behind: false };
        const spaces = createSpaceRegistry<Fake>(client);
        spaces.register(FAMILY, {
            groupId: 'g1',
            client: client(),
            refuseWrite: () => state.refusal,
            refuseChange: () => state.refusal,
            waitsForKeyChange: (folder) => state.behind && folder.id === parent.id,
        });
        // `above`: the folder the item sits in, null where this device doesn't know it.
        const place = (item: { workspaceId: string }, above: WriteTarget | null = parent) =>
            listedPlaceOf(
                {
                    workspaceId: MINE,
                    family: (node) => spaces.familyAccess(node, above ?? undefined),
                    editor: () => false,
                },
                item,
            );
        const caps = (item: { workspaceId: string }, above?: WriteTarget | null) =>
            listCapabilities([{ workspaceId: item.workspaceId, place: place(item, above) }]);
        return { state, spaces, place, caps };
    }

    test('a family file whose folder may be written offers what its folder does', () => {
        const { caps } = setup();
        const can = caps({ workspaceId: FAMILY });
        for (const key of ['change', 'move', 'copy', 'tags', 'versions', 'tools', 'trash'] as const)
            expect(can[key], key).toBe(true);
        // Never shared on, saved or reported, as in its folder.
        expect(can.share).toBe(false);
        expect(can.saveCopy).toBe(false);
        expect(can.report).toBe(false);
    });

    test('a family file whose folder this device may not write offers no change, only its versions', () => {
        const { state, caps } = setup();
        state.refusal = 'HushOS couldn’t check this folder’s keys on this device.';
        const can = caps({ workspaceId: FAMILY });
        for (const key of ['change', 'move', 'copy', 'tags', 'tools', 'trash', 'edit'] as const)
            expect(can[key], key).toBe(false);
        expect(can.versions).toBe(true);
    });

    test('a key change yet to reach its folder holds back the tools, not a rename or its tags', () => {
        const { state, caps } = setup();
        state.behind = true;
        const can = caps({ workspaceId: FAMILY });
        expect(can.tools).toBe(false);
        expect(can.edit).toBe(false);
        expect(can.change).toBe(true);
        expect(can.tags).toBe(true);
        // Its folder not known on this device: nothing is made beside it either.
        state.behind = false;
        expect(caps({ workspaceId: FAMILY }, null).tools).toBe(false);
    });

    test('a family folder forgotten here is read-only, never taken for My files', () => {
        const { spaces, place } = setup();
        spaces.forget(FAMILY);
        expect(place({ workspaceId: FAMILY })).toEqual({
            kind: 'family',
            writable: false,
            waiting: false,
            // Outside its folder screen the sharing setting isn't known: Share is not offered.
            mayShare: false,
        });
    });

    test('a selection across My files and a family folder renames and trashes, but picks no one place', () => {
        const { place } = setup();
        const can = listCapabilities([
            { workspaceId: MINE, place: place({ workspaceId: MINE }) },
            { workspaceId: FAMILY, place: place({ workspaceId: FAMILY }) },
        ]);
        expect(can.change).toBe(true);
        expect(can.trash).toBe(true);
        // One picker, one tag list, one folder for a tool's result: none spans two places.
        for (const key of ['move', 'copy', 'tags', 'tools'] as const)
            expect(can[key], key).toBe(false);
    });

    test('the top of a share received: a viewer’s changes nothing, an editor’s is renamed but never moved, copied or trashed', () => {
        // As Shared with me places its rows (components/drive/list-actions.tsx).
        const received = (role: 'viewer' | 'editor') =>
            listCapabilities([
                {
                    workspaceId: OTHER,
                    place: listedPlaceOf(
                        {
                            workspaceId: MINE,
                            family: () => null,
                            editor: () => role === 'editor',
                        },
                        { workspaceId: OTHER },
                    ),
                    top: true,
                },
            ]);
        const viewer = received('viewer');
        for (const key of ['change', 'versions', 'move', 'copy', 'trash', 'tags'] as const)
            expect(viewer[key], key).toBe(false);
        expect(viewer.saveCopy).toBe(true);
        expect(viewer.report).toBe(true);
        const editor = received('editor');
        expect(editor.change).toBe(true);
        expect(editor.versions).toBe(true);
        // Nor does a tool take it: its result would go into a folder this person can't see.
        for (const key of ['move', 'copy', 'trash', 'tools'] as const)
            expect(editor[key], key).toBe(false);
    });
});
