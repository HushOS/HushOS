import { describe, expect, test } from 'vitest';
import { FILE_KINDS, fileKindRank, fileTypeHue, folderColour, toColour } from './colour';

describe('a folder’s colour', () => {
    test('its own colour is the one it is drawn in', () => {
        expect(folderColour({ metadata: { attributes: { colour: '#123456' } } })).toBe('#123456');
    });

    test.each([
        ['a preset’s name', 'blue'],
        ['three digits', '#fff'],
        ['upper case', '#ABCDEF'],
        ['a space', ' #123456'],
        ['seven digits', '#1234567'],
        ['an OKLCH string', 'oklch(0.7 0.1 250)'],
    ])('a colour it cannot read (%s) draws the plain folder colour', (_, colour) => {
        expect(folderColour({ metadata: { attributes: { colour } } })).toBeNull();
    });

    test('a folder with no colour, or whose metadata did not open, draws the plain folder colour', () => {
        expect(folderColour({ metadata: { attributes: { other: '#123456' } } })).toBeNull();
        expect(folderColour({ metadata: {} })).toBeNull();
        expect(folderColour({ metadata: null })).toBeNull();
    });

    test('what a person types is stored lower case, or refused', () => {
        expect(toColour(' #7C5CBF ')).toBe('#7c5cbf');
        expect(toColour('#7c5cb')).toBeNull();
        expect(toColour('purple')).toBeNull();
    });
});

describe('a file’s type colour', () => {
    test.each([
        ['README'],
        ['.env'],
        ['archive.unknownext'],
        ['trailing.'],
        ['file.constructor'],
        ['a.__proto__'],
        // The Kelvin sign, not a K: folded as ASCII only, as the core folds it (colour.rs).
        ['deck.\u212Aey'],
    ])('%s has no type colour, so it keeps the plain label', (name) => {
        expect(fileTypeHue(name)).toBeNull();
        expect(fileKindRank(name)).toBe(FILE_KINDS.length);
    });
});
