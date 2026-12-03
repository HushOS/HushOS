import { DriveApiError, LostAccessError } from '@hushos/drive/api';
import type { DriveNode, FolderListing } from '@hushos/drive/client';
import { describe, expect, test, vi } from 'vitest';
import {
    lostAccess,
    makeSharedFolders,
    openForWriting,
    SHARE_ENDED,
    SHARE_NO_ROOM,
    SHARE_VIEW_ONLY,
    sharedRefusal,
    sharedRoles,
    type Grant,
} from './shared-folder';

/*
 * Who this person is in someone else's folder, and what is written there. `top` is shared; `inner`
 * is in it; `doc` is a file in `inner`. Every workspace but `mayas` is someone else again.
 */
const MAYAS = 'mayas';
const at = (id: string, workspaceId = MAYAS) => ({ id, workspaceId });
const grant = (id: string, role: 'viewer' | 'editor', workspaceId = MAYAS): Grant => ({
    workspaceId,
    node: { id },
    role,
});
const inner = [at('inner'), at('top')];
const doc = at('doc');

describe('who someone is in a shared folder', () => {
    const roles = (...grants: Grant[]) => {
        const found = sharedRoles(grants, inner);
        return { folder: found.folder, doc: found.editor(doc), beside: found.besideIt(doc) };
    };

    test('the nearest grant decides, as the server’s does', () => {
        expect(roles(grant('top', 'editor'))).toEqual({
            folder: 'editor',
            doc: true,
            beside: true,
        });
        expect(roles(grant('top', 'viewer'))).toEqual({
            folder: 'viewer',
            doc: false,
            beside: false,
        });
        // Shared to edit at the top, but this folder to view: nothing is added here.
        expect(roles(grant('top', 'editor'), grant('inner', 'viewer'))).toEqual({
            folder: 'viewer',
            doc: false,
            beside: false,
        });
        expect(roles(grant('top', 'viewer'), grant('inner', 'editor')).folder).toBe('editor');
    });

    test('a file’s own grant decides for the file, and its folder’s for what lands beside it', () => {
        expect(roles(grant('top', 'editor'), grant('doc', 'viewer'))).toEqual({
            folder: 'editor',
            doc: false,
            beside: false,
        });
        // Edited in place, while its folder takes nothing new: no tool, whose result the server refuses.
        expect(roles(grant('top', 'viewer'), grant('doc', 'editor'))).toEqual({
            folder: 'viewer',
            doc: true,
            beside: false,
        });
    });

    test('two grants on one item are the viewer’s, in whichever order they are listed', () => {
        for (const pair of [
            [grant('top', 'editor'), grant('top', 'viewer')],
            [grant('top', 'viewer'), grant('top', 'editor')],
        ])
            expect(roles(...pair).folder).toBe('viewer');
    });

    test('a file shared on its own has no folder here, and a grant in another drive counts for nothing', () => {
        const none = { folder: null, doc: false, beside: false };
        expect(roles(grant('doc', 'editor'))).toEqual(none);
        // The same id in someone else's drive: an id alone never carries a role across drives.
        expect(roles(grant('top', 'editor', 'another'))).toEqual(none);
        expect(roles()).toEqual(none);
    });
});

describe('a folder opened for writing', () => {
    const node = (id: string, extra: Partial<DriveNode> = {}) =>
        ({ ...at(id), kind: 'folder', keyEpoch: 1, openError: null, ...extra }) as DriveNode;
    function world(grants: Grant[], listing: Partial<FolderListing> | Error = {}) {
        const list = vi.fn(async (): Promise<FolderListing> => {
            if (listing instanceof Error) throw listing;
            return {
                folder: node('inner'),
                ancestors: [node('top')],
                children: [node('doc', { kind: 'file' })],
                ...listing,
            };
        });
        return {
            list,
            open: (replacesId: string | null = null) =>
                openForWriting(
                    { workspaceId: MAYAS, folderId: 'inner', replacesId },
                    { shares: async () => grants, list },
                ),
        };
    }

    test('an editor gets it as listed now, with the file an upload replaces', async () => {
        const { open } = world([grant('top', 'editor')], {
            folder: node('inner', { keyEpoch: 9 }),
        });
        expect((await open()).parent.keyEpoch).toBe(9);
        expect((await open('doc')).replaces?.id).toBe('doc');
    });

    test('a share that ended says so, with another drive’s still standing', async () => {
        // Nothing of Maya's is asked for: her drive is not this person's to look in any more.
        const { open, list } = world([grant('top', 'editor', 'another')]);
        await expect(open()).rejects.toThrow(SHARE_ENDED);
        expect(list).not.toHaveBeenCalled();
        // Another share of hers still stands, and this folder is no longer in it.
        const gone = new DriveApiError('This item no longer exists.', 'not-found', 404);
        await expect(world([grant('elsewhere', 'editor')], gone).open()).rejects.toThrow(
            SHARE_ENDED,
        );
        await expect(world([grant('elsewhere', 'editor')]).open()).rejects.toThrow(SHARE_ENDED);
    });

    test('a role lowered since the folder was drawn is refused before anything is sealed', async () => {
        await expect(world([grant('top', 'viewer')]).open()).rejects.toThrow(SHARE_VIEW_ONLY);
        await expect(
            world([grant('top', 'editor'), grant('inner', 'viewer')]).open(),
        ).rejects.toThrow(SHARE_VIEW_ONLY);
        // A file shared to view inside a folder shared to edit: added beside, never replaced.
        const mixed = world([grant('top', 'editor'), grant('doc', 'viewer')]);
        await expect(mixed.open('doc')).rejects.toThrow(SHARE_VIEW_ONLY);
        await expect(mixed.open()).resolves.toBeDefined();
    });

    /* By its type, not its words: what an upload reserved in the owner's drive is let go of on it. */
    test('every way of no longer being an editor there is lost access, and nothing else is', async () => {
        const gone = new DriveApiError('This item no longer exists.', 'not-found', 404);
        const refused = new DriveApiError('You do not have permission.', 'forbidden', 403);
        for (const open of [
            world([]).open,
            world([grant('top', 'editor')], gone).open,
            world([grant('top', 'editor')], refused).open,
            world([grant('elsewhere', 'editor')]).open,
            world([grant('top', 'viewer')]).open,
        ])
            await expect(open()).rejects.toBeInstanceOf(LostAccessError);
        for (const error of [
            new TypeError('Failed to fetch'),
            new DriveApiError('A group manager has paused changes.', 'held', 403),
            new DriveApiError('Drive is temporarily unavailable.', 'unavailable', 503),
        ])
            await expect(world([grant('top', 'editor')], error).open()).rejects.toBe(error);
    });

    test('a listing of any other folder is never written into', async () => {
        const grants = [grant('top', 'editor'), grant('inner', 'editor', 'mine')];
        for (const folder of [node('other'), node('inner', { workspaceId: 'mine' })])
            await expect(world(grants, { folder }).open()).rejects.toThrow(SHARE_ENDED);
    });

    test('one whose key didn’t open here is refused, not written under a key this device lacks', async () => {
        const { open } = world([grant('top', 'editor')], {
            folder: node('inner', { openError: 'Open the containing folder first.' }),
        });
        await expect(open()).rejects.toThrow('Open the containing folder first.');
    });

    test('a listing that didn’t arrive is not taken for a share that ended', async () => {
        await expect(
            world([grant('top', 'editor')], new TypeError('Failed to fetch')).open(),
        ).rejects.toThrow('Failed to fetch');
        const down = new DriveApiError('Drive is temporarily unavailable.', 'unavailable', 503);
        await expect(world([grant('top', 'editor')], down).open()).rejects.toThrow(down.message);
    });
});

describe('a new folder in someone else’s', () => {
    const into = (keyEpoch: number) => ({ ...at('top'), keyEpoch }) as DriveNode;
    const stale = new DriveApiError('This item changed since you last saw it.', 'stale', 409);
    const noPause = async () => {};

    test('refused for the owner’s key change is made under the key found by looking again', async () => {
        // The server takes only the folder's key as it is now.
        const make = async (parent: DriveNode) => {
            if (parent.keyEpoch !== 5) throw stale;
            return 'made';
        };
        const epochs = [3, 5];
        await expect(
            makeSharedFolders(into(1), make, async () => into(epochs.shift()!), noPause),
        ).resolves.toBe('made');
    });

    test('stops, in words, once the share ended or became a viewer’s', async () => {
        const refused = (status: number) => async () => {
            throw new DriveApiError('No.', status === 404 ? 'not-found' : 'forbidden', status);
        };
        const look = vi.fn();
        await expect(makeSharedFolders(into(1), refused(404), look, noPause)).rejects.toThrow(
            SHARE_ENDED,
        );
        await expect(makeSharedFolders(into(1), refused(403), look, noPause)).rejects.toThrow(
            SHARE_VIEW_ONLY,
        );
        // Not asked again: that is this person's access, not a key on its way.
        expect(look).not.toHaveBeenCalled();
        // Found ended by the look itself, between two tries: not made anyway.
        const make = vi.fn(async () => {
            throw stale;
        });
        await expect(
            makeSharedFolders(
                into(1),
                make,
                async () => {
                    throw new Error(SHARE_ENDED);
                },
                noPause,
            ),
        ).rejects.toThrow(SHARE_ENDED);
        expect(make).toHaveBeenCalledOnce();
    });

    test('gives up on a key change that never settles', async () => {
        const make = vi.fn(async () => {
            throw stale;
        });
        await expect(
            makeSharedFolders(into(1), make, async () => into(1), noPause),
        ).rejects.toThrow(stale.message);
        expect(make.mock.calls.length).toBeLessThanOrEqual(10);
    });
});

describe('what a refusal says', () => {
    test('the owner’s storage is never spoken of as this person’s to free', () => {
        const full = new DriveApiError(
            'Not enough storage for this file. Free some space or upgrade your plan.',
            'over-quota',
            402,
        );
        expect(sharedRefusal(full)).toBe(SHARE_NO_ROOM);
        expect(lostAccess(SHARE_NO_ROOM)).toBe(false);
    });

    test('a family manager’s pause, a key change and a broken connection keep their own words', () => {
        for (const error of [
            new DriveApiError('A group manager has paused changes.', 'held', 403),
            new DriveApiError('Keys are being rotated.', 'rotating', 409),
            new DriveApiError('Drive is temporarily unavailable.', 'unavailable', 503),
            new TypeError('Failed to fetch'),
        ])
            expect(sharedRefusal(error), error.message).toBeNull();
    });
});
