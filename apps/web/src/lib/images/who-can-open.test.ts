import { describe, expect, test } from 'vitest';
import { saveQuestion } from './edit-save';
import { audience } from './who-can-open';

/*
 * A shared photo's location is asked about before a save leaves it in the history. Who can open the
 * file comes from the sharing index and the folders above it; when either isn't known, the answer
 * is "don't know", which the save takes for shared, never "only you".
 */

const sam = { people: [{ id: 'u1', name: 'Sam' }], links: 0 };
const ask = (whoCanOpen: ReturnType<typeof audience>) =>
    saveQuestion({
        heic: false,
        sinceSave: [{ op: 'rotate', turns: 1 }],
        removeDetails: true,
        locationLeft: true,
        whoCanOpen,
    });

describe('who can open a file, as the list knows it', () => {
    test('an index still on its way, or failed, is not known: the location is asked about', () => {
        const unloaded = audience({
            ready: false,
            complete: true,
            entries: [undefined, undefined],
        });
        expect(unloaded).toBeNull();
        expect(ask(unloaded)).toBe('location');
    });

    test('a folder above the file not known is not known either', () => {
        const partial = audience({ ready: true, complete: false, entries: [undefined] });
        expect(partial).toBeNull();
        expect(ask(partial)).toBe('location');
    });

    test('a loaded index and a whole chain say who, and nobody means only you', () => {
        expect(audience({ ready: true, complete: true, entries: [undefined, sam] })).toEqual({
            kind: 'known',
            people: sam.people,
            links: 0,
        });
        const nobody = audience({ ready: true, complete: true, entries: [undefined, undefined] });
        expect(ask(nobody)).toBeNull();
    });
});
