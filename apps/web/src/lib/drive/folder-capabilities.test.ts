import { describe, expect, test } from 'vitest';
import {
    folderCapabilities,
    placeOf,
    selectionCapabilities,
    type FolderCapabilities,
} from './folder-capabilities';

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
    test('that this device may not write offers nothing that adds to it or changes it', () => {
        const caps = folderCapabilities({ kind: 'family', writable: false, waiting: false });
        for (const key of changing) expect(caps[key], key).toBe(false);
        // Reading stays: earlier versions are still there to look at.
        expect(caps.versions).toBe(true);
    });

    test('a key change has not reached: uploads queue, but nothing new is wrapped under its key', () => {
        const caps = folderCapabilities({ kind: 'family', writable: true, waiting: true });
        expect(caps.add).toBe(true);
        expect(caps.change).toBe(true);
        expect(caps.makeFolder).toBe(false);
        expect(caps.tools).toBe(false);
        // Renaming waits for nothing, but an edit is a new version under the folder's key.
        expect(caps.edit).toBe(false);
    });

    test('is never shared, saved to My files or reported from, however writable', () => {
        for (const writable of [true, false])
            for (const waiting of [true, false]) {
                const caps = folderCapabilities({ kind: 'family', writable, waiting });
                expect(caps.share).toBe(false);
                expect(caps.saveCopy).toBe(false);
                expect(caps.report).toBe(false);
            }
    });

    test('tags its items only where this device may write, even while a key change walks it', () => {
        // The family's tag list is re-sealed with the member list, so the walk holds nothing up.
        expect(folderCapabilities({ kind: 'family', writable: true, waiting: true }).tags).toBe(
            true,
        );
        expect(folderCapabilities({ kind: 'family', writable: true, waiting: false }).tags).toBe(
            true,
        );
        // Read-only: its tags show, but nothing changes them from here.
        for (const waiting of [true, false])
            expect(folderCapabilities({ kind: 'family', writable: false, waiting }).tags).toBe(
                false,
            );
    });

    test('offers Versions, as My files does', () => {
        expect(
            folderCapabilities({ kind: 'family', writable: true, waiting: false }).versions,
        ).toBe(true);
    });
});

describe('a selection', () => {
    test('mixing my own items and a shared one offers neither Share nor Tags', () => {
        const caps = selectionCapabilities([{ kind: 'mine' }, { kind: 'shared', editor: true }]);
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
        const viewer = folderCapabilities({ kind: 'shared', editor: false });
        expect(viewer.change).toBe(false);
        expect(viewer.versions).toBe(false);
        const editor = folderCapabilities({ kind: 'shared', editor: true });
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
});

describe('where an item is', () => {
    test('in My files, an item from another account’s workspace is shared, not mine', () => {
        const view = { family: null, workspaceId: MINE, editor: () => false };
        expect(placeOf(view, { workspaceId: MINE })).toEqual({ kind: 'mine' });
        expect(placeOf(view, { workspaceId: OTHER })).toEqual({ kind: 'shared', editor: false });
    });

    test('in a family folder’s screen, every item is the family’s and carries its write state', () => {
        const view = {
            family: { writable: false, waiting: true },
            workspaceId: MINE,
            editor: () => true,
        };
        expect(placeOf(view, { workspaceId: OTHER })).toEqual({
            kind: 'family',
            writable: false,
            waiting: true,
        });
    });
});
