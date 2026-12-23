// @vitest-environment node
import { describe, expect, test } from 'vitest';
import { groupOf, libraryOf, whoseOf } from './library';

/*
 * What the page says it has: a family asked for is never answered with one's own photos, and "No photos
 * yet" is said only once everything was read.
 */

const LEE = { id: 'lee', name: 'The Lees' };
const read = (count: number, how: 'pending' | 'whole' | 'failed' = 'whole') => ({
    count,
    read: how,
});
const all = {
    whose: 'yours',
    photos: read(0),
    familyIndex: 'whole',
    backupFolders: 'read',
} as const;

describe('a family’s photos', () => {
    test.each([
        ['while it isn’t known', { family: undefined, standing: 'waiting' }, 'loading'],
        ['once there is none', { family: undefined, standing: 'known' }, 'no-family'],
        ['when it couldn’t be asked', { family: undefined, standing: 'failed' }, 'failed'],
    ] as const)('are never one’s own %s', (_, known, said) => {
        const whose = whoseOf('family', known);
        // Even with photos of one's own at hand.
        expect(libraryOf({ ...all, whose, photos: read(9) })).toBe(said);
        expect(groupOf(whose)).not.toBeNull();
    });
    test('are the family’s once it is known, and one’s own where they were asked for', () => {
        expect(groupOf(whoseOf('family', { family: LEE, standing: 'known' }))).toBe('lee');
        expect(groupOf(whoseOf(undefined, { family: LEE, standing: 'known' }))).toBeNull();
        expect(whoseOf(undefined, { family: undefined, standing: 'failed' })).toBe('yours');
    });
});

describe('a page without photos', () => {
    test('is empty only when everything was read', () => {
        expect(libraryOf(all)).toBe('empty');
        expect(libraryOf({ ...all, familyIndex: 'none' })).toBe('empty');
    });
    test.each([
        ['the drive', { photos: read(0, 'pending') }, { photos: read(0, 'failed') }],
        ['the family', { familyIndex: 'pending' }, { familyIndex: 'partial' }],
        ['the backup’s folders', { backupFolders: 'pending' }, { backupFolders: 'failed' }],
    ] as const)('waits for %s, and says when it couldn’t be read', (_, waiting, failed) => {
        for (const whose of ['yours', LEE] as const) {
            expect(libraryOf({ ...all, whose, ...waiting })).toBe('loading');
            expect(libraryOf({ ...all, whose, ...failed })).toBe('failed');
        }
        // What there is shows all the same.
        expect(
            libraryOf({
                ...all,
                ...failed,
                photos: { ...read(1), ...('photos' in failed ? failed.photos : {}), count: 1 },
            }),
        ).toBe('photos');
    });
});
