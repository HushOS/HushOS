import { beforeEach, describe, expect, test, vi } from 'vitest';
import { seeSharesWith } from './see-shares';

/*
 * What counts as seen of a family's lists of shares. A device carries a departed person's share into
 * the next key change only if it saw it listed before they left, so a list read once someone has left,
 * and while the member list still says they haven't, must never count: whoever left still holds the
 * folder's key and can have the server serve a record of theirs from after, and its recipient, an
 * outsider, would be given the new key.
 */

const view = {
    rosterVersion: 4,
    members: [
        { userId: 'alice', status: 'active' },
        { userId: 'bob', status: 'active' },
        { userId: 'old', status: 'left' },
    ],
} as never;
const here = (...active: string[]) => ({
    head: { version: 4 },
    members: active.map((userId) => ({ userId, state: 'active' })),
    due: { grants: [] },
});
const group = vi.fn();
const kept: string[] = [];
/* Each folder's state now: whether it is open and writable, and whether its list can be read. */
const folders = new Map<string, 'ok' | 'unreadable' | 'gone'>();
const read: string[] = [];
/* The member list version each folder's list was checked under, where it isn't the view's. */
const checkedAt = new Map<string, number>();
let onRead = (_workspaceId: string) => {};
const see = (holds?: () => boolean) =>
    seeSharesWith(view, {
        group,
        ...(holds ? { holds } : {}),
        folders: () => [...folders.keys()],
        folder: (workspaceId) =>
            folders.get(workspaceId) === 'gone' || !folders.has(workspaceId)
                ? null
                : {
                      seenFamilyShares: async (id) => {
                          read.push(id);
                          onRead(id);
                          if (folders.get(id) === 'unreadable') throw new Error('Not readable.');
                          return {
                              rosterVersion: checkedAt.get(id) ?? 4,
                              keep: () => void kept.push(id),
                          };
                      },
                  },
    });

beforeEach(() => {
    group.mockReset().mockResolvedValue(here('alice', 'bob'));
    kept.length = 0;
    read.length = 0;
    onRead = () => {};
    checkedAt.clear();
    folders.clear();
    folders.set('w1', 'ok').set('w2', 'ok');
});

describe('seeing a family’s lists of shares', () => {
    test('keeps every folder’s once everyone on the member list is still here, before and after', async () => {
        expect(await see()).toBe('seen');
        expect(kept).toEqual(['w1', 'w2']);
        expect(group).toHaveBeenCalledTimes(2);
    });

    test('someone left whom a manager is told to mark left: nothing is read or kept', async () => {
        group.mockResolvedValue({
            ...here('alice', 'bob'),
            due: { grants: [], markLeft: ['bob'] },
        });
        expect(await see()).toBe('left');
        expect(read).toEqual([]);
        expect(kept).toEqual([]);
    });

    test('a member isn’t told who is due, and sees it from who the server still lists', async () => {
        group.mockResolvedValue(here('alice'));
        expect(await see()).toBe('left');
        expect(kept).toEqual([]);
    });

    test('someone who leaves while the lists are read: nothing read counts', async () => {
        group.mockResolvedValueOnce(here('alice', 'bob')).mockResolvedValueOnce(here('alice'));
        expect(await see()).toBe('left');
        expect(read).toEqual(['w1', 'w2']);
        expect(kept).toEqual([]);
    });

    test('a member list accepted while the lists are read, marking someone left, hides nobody', async () => {
        // Bob leaves as they are read, and a manager marks him left before the second look: the
        // server's members and its newest list agree again, and the lists were read while he was out.
        const marked = { ...here('alice'), head: { version: 5 } };
        group.mockResolvedValueOnce(here('alice', 'bob')).mockResolvedValueOnce(marked);
        expect(await see()).toBe('left');
        // Let back in by then: everyone is here again, under another list.
        const back = { ...here('alice', 'bob'), head: { version: 6 } };
        group.mockResolvedValueOnce(here('alice', 'bob')).mockResolvedValueOnce(back);
        expect(await see()).toBe('left');
        expect(kept).toEqual([]);
    });

    test('a list checked under another member list doesn’t count', async () => {
        checkedAt.set('w1', 3);
        expect(await see()).toBe('seen');
        expect(kept).toEqual(['w2']);
    });

    test('when who is here can’t be read the second time, nothing is kept', async () => {
        group
            .mockResolvedValueOnce(here('alice', 'bob'))
            .mockRejectedValueOnce(new Error('No network.'));
        await expect(see()).rejects.toThrow('No network.');
        expect(kept).toEqual([]);
    });

    test('lists whose read outlasted a removal’s hold count for nothing: they may hold what was shared after it', async () => {
        let held = true;
        onRead = (id) => {
            if (id === 'w2') held = false;
        };
        expect(await see(() => held)).toBe('seen');
        expect(read).toEqual(['w1', 'w2']);
        expect(kept).toEqual([]);
    });

    test('a folder let go of while another’s list is read is never read or opened again', async () => {
        onRead = (id) => {
            if (id === 'w1') folders.set('w2', 'gone');
        };
        expect(await see()).toBe('seen');
        expect(read).toEqual(['w1']);
    });

    test('a list that can’t be read holds up no other', async () => {
        folders.set('w1', 'unreadable');
        expect(await see()).toBe('seen');
        expect(kept).toEqual(['w2']);
    });
});
