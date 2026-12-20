import type { DriveNode, UnopenedItem } from '@hushos/drive/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * What an owner is told when items that don't open hold a key change open, and how often. Told the
 * wrong way out, they delete a folder of good files that only lost its name, or find that nothing
 * they do helps.
 */
const signOuts = vi.hoisted(() => [] as (() => void)[]);
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: { onSignedOut: (told: () => void) => void signOuts.push(told) },
}));
const { newlyUnopened, unopenedWords } = await import('./unopened-items');

const row = (id: string, name: string, openError: string | null = null) =>
    ({ id, name, openError }) as DriveNode;
/* Project and Photos are known here; Reports only to the server, with what is in it. */
const client = {
    catalogued: (id: string) =>
        ({ project: row('project', 'Project'), photos: row('photos', 'Photos') })[id] ?? null,
    listFolder: async (id: string) => {
        if (id !== 'reports') throw new Error('This folder no longer exists.');
        return {
            folder: row('reports', 'Reports'),
            ancestors: [],
            children: [row('tax', 'tax.pdf'), row('noise', 'Unreadable item', 'Damaged')],
        };
    },
};
const item = (what: UnopenedItem['what'], parentId = 'project', id = `${parentId}-${what}`) =>
    ({ id, parentId, what }) satisfies UnopenedItem;
const words = (items: UnopenedItem[], family = false) =>
    unopenedWords(client, items, { within: 'project', family });

describe('what to do about items that don’t open', () => {
    test.each<[string, UnopenedItem[], string, string]>([
        [
            'a lost name is given again, never deleted',
            [item('name')],
            'An item in “Project” has an unreadable name',
            'Rename it so HushOS can finish securing “Project”.',
        ],
        [
            'a key that is gone leaves only deleting forever, in a folder only the server knows',
            [item('key', 'reports')],
            'An item in “Reports” doesn’t open',
            'Delete it forever so HushOS can finish securing “Project”.',
        ],
        [
            'an earlier version goes on its own, its file named and kept',
            [item('earlier-version', 'reports', 'tax')],
            'An earlier version of “tax.pdf” doesn’t open',
            'Delete that version so HushOS can finish securing “Project”.',
        ],
        [
            'many in different folders are placed by the item whose access was stopped',
            [item('key', 'photos'), item('version', 'reports')],
            '2 items in “Project” don’t open',
            'Delete them forever so HushOS can finish securing “Project”.',
        ],
        [
            'of several kinds, what can be saved comes first and alone',
            [item('key'), item('earlier-version'), item('name')],
            'An item in “Project” has an unreadable name',
            'Rename it first, so HushOS can finish securing “Project”.',
        ],
        [
            'no name is made up where none can be read',
            [item('key', 'gone')],
            'An item doesn’t open',
            'Delete it forever so HushOS can finish securing “Project”.',
        ],
    ])('%s', async (_what, items, title, description) => {
        expect(await words(items)).toEqual({ title, description });
    });

    test('a family’s manager isn’t sent to rename what the folder won’t let be renamed yet', async () => {
        expect((await words([item('name')], true)).description).toBe(
            'HushOS can’t finish until it can be read.',
        );
    });
});

describe('saying so', () => {
    const stored = new Map<string, string>();
    beforeEach(() => {
        stored.clear();
        vi.stubGlobal('localStorage', {
            getItem: (key: string) => stored.get(key) ?? null,
            setItem: (key: string, value: string) => void stored.set(key, value),
            removeItem: (key: string) => void stored.delete(key),
        });
    });
    afterEach(() => vi.unstubAllGlobals());
    const told = (items: UnopenedItem[], user = 'me', stands = true) =>
        newlyUnopened(user, items, () => stands);

    test('happens once for the same items in any order, and again when they change', async () => {
        const [a, b] = [item('key', 'p', 'a'), item('key', 'p', 'b')];
        expect(await told([a, b])).toBe(true);
        expect(await told([b, a])).toBe(false);
        expect(await told([a])).toBe(true);
        expect(await told([a, { ...b, what: 'name' }])).toBe(true);
        // Another account of this browser was told nothing.
        expect(await told([a], 'someone-else')).toBe(true);
    });

    test('leaves nothing behind a sign-out, however late its answer', async () => {
        stored.set('hushos-sounds', 'on');
        await told([item('key')]);
        for (const signedOut of signOuts) signedOut();
        expect(await told([item('key')], 'me', false)).toBe(false);
        expect([...stored.keys()]).toEqual(['hushos-sounds']);
    });
});
