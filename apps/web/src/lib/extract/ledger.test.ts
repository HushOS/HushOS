import { describe, expect, it } from 'vitest';
import { ExtractLedger, ExtractMismatch, fitsBelow, readManifest } from './ledger';
import { MANIFEST, type Manifest } from './protocol';

/*
 * The page's checks on the extraction worker's plan and results: a worker taken over by a hostile
 * archive must not get a name past Drive's rules, two items under one name, a folder before its
 * parent, a tree deeper than the caps, or a file the plan didn't name, into the new folder.
 */

const good = (): Manifest => ({
    folders: [
        { parent: 0, name: 'docs' },
        { parent: 1, name: 'notes' },
    ],
    files: [
        { folder: 2, name: 'todo.md', size: 5, modified: null },
        { folder: 0, name: 'readme.txt', size: 3, modified: 1_700_000_000_000 },
    ],
    left: [{ path: '../evil.txt', reason: 'unsafe-path' }],
    mac: 0,
    depth: 3,
    total: 8,
});

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;
const read = (value: unknown) => readManifest(MANIFEST, 'application/json', bytes(value));
const refused = (change: (plan: Manifest) => unknown) => {
    const plan = good();
    const changed = change(plan) ?? plan;
    return () => read(changed);
};

describe('the plan from the worker', () => {
    it('takes a plan that keeps every rule, working out its depth itself', () => {
        const plan = read({ ...good(), depth: 0 });
        expect(plan.depth).toBe(3);
        expect(plan.files.map((file) => file.name)).toEqual(['todo.md', 'readme.txt']);
    });

    for (const [why, change] of [
        ['a name with a slash', (p: Manifest) => void (p.files[0]!.name = '../x')],
        ['a name with a control', (p: Manifest) => void (p.folders[0]!.name = 'a\u0000b')],
        [
            'a name the path function would not make',
            (p: Manifest) => void (p.files[1]!.name = 'CON'),
        ],
        ['a name of two dots', (p: Manifest) => void (p.folders[0]!.name = '..')],
        ['a name over 255 bytes', (p: Manifest) => void (p.files[1]!.name = 'é'.repeat(128))],
        [
            'two files named alike, case aside',
            (p: Manifest) => void (p.files[1] = { ...p.files[1]!, folder: 2, name: 'TODO.md' }),
        ],
        ['a file named as a folder', (p: Manifest) => void (p.files[1]!.name = 'Docs')],
        ['a folder whose parent comes after it', (p: Manifest) => void (p.folders[0]!.parent = 2)],
        ['a file in a folder that is not there', (p: Manifest) => void (p.files[0]!.folder = 3)],
        ['a file past 256 MiB', (p: Manifest) => void (p.files[0]!.size = 256 * 1024 * 1024 + 1)],
        ['a total that is not the sizes', (p: Manifest) => void (p.total = 7)],
        [
            'a summary path past 200 characters',
            (p: Manifest) => void (p.left[0]!.path = 'x'.repeat(201)),
        ],
        [
            'a reason it does not know',
            (p: Manifest) => void ((p.left[0] as { reason: string }).reason = 'other'),
        ],
        [
            'a tree deeper than 32',
            (p: Manifest) => {
                p.folders = Array.from({ length: 32 }, (_, i) => ({ parent: i, name: `d${i}` }));
                p.files = [{ folder: 32, name: 'f', size: 1, modified: null }];
                p.total = 1;
            },
        ],
        ['nothing at all', (p: Manifest) => ({ ...p, folders: [], files: [], total: 0 })],
    ] as const)
        it(`refuses ${why}`, () => expect(refused(change)).toThrow(ExtractMismatch));

    it('refuses anything but the plan by its name and type, or bytes that are not JSON', () => {
        expect(() => readManifest('0', 'application/json', bytes(good()))).toThrow(ExtractMismatch);
        expect(() => readManifest(MANIFEST, null, bytes(good()))).toThrow(ExtractMismatch);
        expect(() =>
            readManifest(MANIFEST, 'application/json', new Uint8Array([0xff, 0x7b]).buffer),
        ).toThrow(ExtractMismatch);
    });
});

describe('each file the worker hands back', () => {
    it('must be the next one planned, by its place and its exact size, and every one must come', () => {
        const ledger = new ExtractLedger([{ size: 5 }, { size: 3 }]);
        expect(() => ledger.take('1', null, 3)).toThrow(ExtractMismatch);
        const again = new ExtractLedger([{ size: 5 }, { size: 3 }]);
        expect(again.take('0', null, 5)).toEqual({ index: 0, first: true, last: true });
        expect(() => again.take('1', null, 4)).toThrow(ExtractMismatch);
        const short = new ExtractLedger([{ size: 5 }, { size: 3 }]);
        short.take('0', null, 5);
        expect(() => short.complete()).toThrow(ExtractMismatch);
        short.take('1', null, 3);
        expect(() => short.take('2', null, 0)).toThrow(ExtractMismatch);
        short.complete();
    });

    it('takes a file too large to hold only as pieces of exactly its piece size, adding up to it', () => {
        // Held up to 4 bytes; past that, pieces of 3.
        const sizes = { hold: 4, piece: 3 };
        const ledger = new ExtractLedger([{ size: 7 }, { size: 2 }], sizes);
        expect(ledger.take('0', null, 3)).toEqual({ index: 0, first: true, last: false });
        expect(ledger.take('0', null, 3)).toEqual({ index: 0, first: false, last: false });
        // The file isn't done: the next file's name is refused, and so is the file whole.
        expect(() => new ExtractLedger([{ size: 7 }], sizes).take('0', null, 7)).toThrow(
            ExtractMismatch,
        );
        expect(ledger.take('0', null, 1)).toEqual({ index: 0, first: false, last: true });
        expect(ledger.take('1', null, 2)).toEqual({ index: 1, first: true, last: true });
        ledger.complete();
        for (const pieces of [
            // A short piece before the end, a piece past the size, the next file before the end.
            [2],
            [3, 3, 2],
            [3, 3, '1:2'],
        ] as (number | string)[][]) {
            const wrong = new ExtractLedger([{ size: 7 }, { size: 2 }], sizes);
            expect(() => {
                for (const piece of pieces) {
                    const [name, size] =
                        typeof piece === 'string' ? piece.split(':') : ['0', String(piece)];
                    wrong.take(name!, null, Number(size));
                }
            }, String(pieces)).toThrow(ExtractMismatch);
        }
        // Stopped part-way through a streamed file: never complete.
        const partway = new ExtractLedger([{ size: 7 }], sizes);
        partway.take('0', null, 3);
        expect(() => partway.complete()).toThrow(ExtractMismatch);
    });
});

describe('the depth below the destination', () => {
    it('takes 64 levels with the new folder, and refuses one more', () => {
        expect(fitsBelow(31, 32)).toBe(true);
        expect(fitsBelow(32, 32)).toBe(false);
        expect(fitsBelow(0, 32)).toBe(true);
    });
});
