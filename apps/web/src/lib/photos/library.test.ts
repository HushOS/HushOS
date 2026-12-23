// @vitest-environment node
import { describe, expect, test } from 'vitest';
import { groupOf, libraryOf, whoseOf, type Source, type Sources } from './library';

/*
 * What the page says it has: a family asked for is never answered with one's own photos, and "No photos
 * yet" is said only once everything was read.
 */

const LEE = { id: 'lee', name: 'The Lees' };
type Spaces = NonNullable<Sources['spaces']>;
const own = (read: Spaces[number]['read']) => ({ family: false, read });
const house = (read: Spaces[number]['read']) => ({ family: true, read });
const all: Sources = {
    list: 'read',
    familyIndex: 'whole',
    spaces: [own('whole'), house('whole')],
    backup: 'read',
};

describe('a family’s photos', () => {
    test.each([
        ['while it isn’t known', { family: undefined, standing: 'waiting' }, 'loading'],
        ['once there is none', { family: undefined, standing: 'known' }, 'no-family'],
        ['when it couldn’t be asked', { family: undefined, standing: 'failed' }, 'failed'],
    ] as const)('are never one’s own %s', (_, known, said) => {
        const whose = whoseOf('family', known);
        // Even with photos of one's own at hand.
        expect(libraryOf(whose, 9, all).shows).toBe(said);
        expect(groupOf(whose)).not.toBeNull();
    });
    test('are the family’s once it is known, and one’s own where they were asked for', () => {
        expect(groupOf(whoseOf('family', { family: LEE, standing: 'known' }))).toBe('lee');
        expect(groupOf(whoseOf(undefined, { family: LEE, standing: 'known' }))).toBeNull();
        expect(whoseOf(undefined, { family: undefined, standing: 'failed' })).toBe('yours');
    });
});

/* Each source in every state it has, and what that is: to wait for, read, or couldn't be. */
const STATES = {
    list: [
        ['waiting', 'waits'],
        ['read', 'read'],
        ['failed', 'failed'],
    ],
    familyIndex: [
        ['none', 'read'],
        ['pending', 'waits'],
        ['whole', 'read'],
        ['partial', 'failed'],
    ],
    spaces: [
        // Not begun is not a drive without photos.
        [null, 'waits'],
        [[own('idle')], 'waits'],
        [[own('pending'), house('failed')], 'waits'],
        [[own('failed'), house('whole')], 'failed'],
        [[own('whole'), house('failed')], 'failed'],
        [[own('whole')], 'read'],
        // A family without a folder open here.
        [[], 'read'],
    ],
    backup: [
        ['waiting', 'waits'],
        ['read', 'read'],
        ['failed', 'failed'],
    ],
} as const;
type Row = readonly [sources: Sources, states: Record<Source, string>];
const every: Row[] = STATES.list.flatMap(([list, a]) =>
    STATES.familyIndex.flatMap(([familyIndex, b]) =>
        STATES.spaces.flatMap(([spaces, c]) =>
            STATES.backup.map(([backup, d]): Row => [
                { list, familyIndex, spaces: spaces && [...spaces], backup },
                { list: a, familyIndex: b, spaces: c, backup: d },
            ]),
        ),
    ),
);

describe('whatever each source says', () => {
    test('no photos is said only once all are read, that it failed only once none is waited for', () => {
        expect(every).toHaveLength(3 * 4 * 7 * 3);
        for (const [sources, states] of every)
            for (const whose of ['yours', LEE] as const) {
                const said = Object.values(states);
                const { shows } = libraryOf(whose, 0, sources);
                expect([sources, shows === 'loading']).toEqual([sources, said.includes('waits')]);
                expect([sources, shows === 'empty']).toEqual([
                    sources,
                    said.every((state) => state === 'read'),
                ]);
                expect(['loading', 'empty', 'failed']).toContain(shows);
            }
    });
    test('photos show all the same, and what couldn’t be read is named, for trying that again', () => {
        for (const [sources, states] of every)
            for (const count of [0, 1]) {
                const { shows, failed } = libraryOf('yours', count, sources);
                if (count) expect(shows).toBe('photos');
                const those = Object.keys(states).filter((of) => states[of as Source] === 'failed');
                expect([sources, [...failed].sort()]).toEqual([sources, those.sort()]);
            }
    });
});

describe('a family’s folder that nothing is opening', () => {
    const idle = { ...all, spaces: [own('whole'), house('idle')] };
    test('is waited for until the opening of them is over, and then it failed', () => {
        expect(libraryOf(LEE, 0, { ...idle, familyIndex: 'pending' }).shows).toBe('loading');
        expect(libraryOf(LEE, 0, { ...idle, familyIndex: 'whole' }).shows).toBe('loading');
        expect(libraryOf(LEE, 0, { ...idle, familyIndex: 'partial' })).toEqual({
            shows: 'failed',
            failed: ['familyIndex', 'spaces'],
        });
    });
    test('is waited for while it is being opened again, and one’s own drive always is', () => {
        const again = { ...all, familyIndex: 'partial' } as const;
        expect(libraryOf(LEE, 0, { ...again, spaces: [house('pending')] }).shows).toBe('loading');
        expect(libraryOf('yours', 0, { ...again, spaces: [own('idle')] }).shows).toBe('loading');
    });
});
