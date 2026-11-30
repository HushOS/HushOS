import { checkName } from '@hushos/crypto/drive';
import { readManifest } from './ledger';
import { MANIFEST } from './protocol';
import { folderNameFor } from './words';
import { describe, expect, it } from 'vitest';
import {
    EXTRACT_LIMITS,
    entryPath,
    numbered,
    planExtraction,
    PlanError,
    planPaths,
    shownPath,
    type PlanEntry,
} from './plan';

/*
 * The path function by table (docs/file-tools-design.md, section 3, "Paths"), and the caps at their
 * boundaries: each row fails if a traversal is resolved instead of refused, a name reaches Drive
 * unsafe, or a cap lets one byte or entry too many through.
 */

const MiB = 1024 * 1024;

describe('entryPath', () => {
    const table: [string, string[] | 'unsafe-path' | 'too-deep'][] = [
        ['../evil.txt', 'unsafe-path'],
        ['../../etc/passwd', 'unsafe-path'],
        // Refused wherever it is, never resolved to "b".
        ['a/../../b', 'unsafe-path'],
        ['a/../b', 'unsafe-path'],
        ['a\\..\\..\\b', 'unsafe-path'],
        ['/abs.txt', 'unsafe-path'],
        ['\\abs.txt', 'unsafe-path'],
        ['C:\\win.txt', 'unsafe-path'],
        ['C:evil.txt', 'unsafe-path'],
        ['c:', 'unsafe-path'],
        ['\\\\server\\share\\x', 'unsafe-path'],
        ['//server/share/x', 'unsafe-path'],
        // A colon later in a name is only a character Drive's names may not carry.
        ['notes/C:x.txt', ['notes', 'C_x.txt']],
        ['./a', ['a']],
        ['a//b', ['a', 'b']],
        ['a\\b\\c.txt', ['a', 'b', 'c.txt']],
        ['a/./b/', ['a', 'b']],
        // Three dots are a name, not a step up: kept as they are.
        ['.../x', ['...', 'x']],
        // Leading dots stay (owner, 2026-11-29); trailing dots and spaces still go.
        ['.gitignore', ['.gitignore']],
        ['.git/config', ['.git', 'config']],
        ['..hidden', ['..hidden']],
        ['.env. ', ['.env']],
        ['.con', ['._con']],
        ['é.txt'.normalize('NFD'), ['é.txt'.normalize('NFC')]],
        ['nul\u0000name.txt', ['nul_name.txt']],
        ['rtl\u202Etxt.exe', ['rtl_txt.exe']],
        ['CON', ['_CON']],
        ['aux.txt', ['_aux.txt']],
        ['Lpt9.log', ['_Lpt9.log']],
        ['console.txt', ['console.txt']],
        [' trailing. ', ['trailing']],
        [`${'x'.repeat(300)}.txt`, [`${'x'.repeat(251)}.txt`]],
        [`${'a/'.repeat(31)}z`, [...Array.from({ length: 31 }, () => 'a'), 'z']],
        [`${'a/'.repeat(32)}z`, 'too-deep'],
        ['', []],
        ['./', []],
    ];
    for (const [path, expected] of table)
        it(`${JSON.stringify(path).slice(0, 60)} → ${Array.isArray(expected) ? expected.join('/').slice(0, 40) : expected}`, () => {
            const result = entryPath(path);
            expect('refused' in result ? result.refused : result.parts).toEqual(expected);
        });

    it('every part it keeps is a name Drive takes (its own checkName), leading dots and all', () => {
        for (const [path] of table) {
            const kept = entryPath(path);
            if (!('refused' in kept))
                for (const part of kept.parts) expect(() => checkName(part)).not.toThrow();
        }
        for (const name of [
            '.gitignore',
            '..hidden',
            '...',
            '.'.repeat(300),
            `.${'x'.repeat(300)}.txt`,
        ]) {
            const kept = entryPath(name);
            if ('refused' in kept) throw new Error(name);
            expect(() => checkName(kept.parts[0]!)).not.toThrow();
            expect(new TextEncoder().encode(kept.parts[0]!).length).toBeLessThanOrEqual(255);
        }
    });

    it('every part it keeps has no slash or control, and is not . or ..', () => {
        for (const [path] of table) {
            const result = entryPath(path);
            if ('refused' in result) continue;
            for (const part of result.parts) {
                expect(Array.from(part).length).toBeGreaterThan(0);
                expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(255);
                expect(
                    Array.from(part).some(
                        (c) => c === '/' || c === '\\' || c.codePointAt(0)! < 0x20,
                    ),
                ).toBe(false);
                expect(['.', '..']).not.toContain(part);
            }
        }
    });
});

describe('numbered', () => {
    it('numbers before the extension, as next-name does', () => {
        expect(numbered('a.txt', 2)).toBe('a (2).txt');
        expect(numbered('README', 3)).toBe('README (3)');
        expect(numbered('.x', 2)).toBe('.x (2)');
    });

    it('cuts the base between whole characters so the name stays within 255 bytes', () => {
        const long = `${'é'.repeat(125)}.txt`; // 254 bytes
        const out = numbered(long, 12);
        expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(255);
        expect(out.endsWith(' (12).txt')).toBe(true);
        expect(out.startsWith('é')).toBe(true);
    });
});

let next = 0;
const file = (path: string, extra: Partial<PlanEntry> = {}): PlanEntry => ({
    index: next++,
    path,
    directory: path.endsWith('/'),
    link: false,
    special: false,
    hidden: false,
    size: 10,
    packed: 10,
    offset: next * 100,
    support: 'ok',
    lock: 'none',
    dos: 0,
    mtime: null,
    ...extra,
});
const refusal = (entries: PlanEntry[]) => {
    try {
        planExtraction(entries);
        return 'planned';
    } catch (error) {
        if (error instanceof PlanError) return error.code;
        throw error;
    }
};

describe('the caps, before anything is made', () => {
    it('takes 10,000 entries and refuses 10,001', () => {
        const many = (count: number) => Array.from({ length: count }, (_, i) => file(`f${i}`));
        expect(refusal(many(EXTRACT_LIMITS.entries))).toBe('planned');
        expect(refusal(many(EXTRACT_LIMITS.entries + 1))).toBe('too-many-entries');
    });

    it('takes one entry past what is held whole (it streams), up to the 4 GiB total', () => {
        const sized = (size: number) => [file('a', { size, packed: size })];
        expect(refusal(sized(256 * MiB + 1))).toBe('planned');
        expect(refusal(sized(4 * 1024 * MiB))).toBe('planned');
        expect(refusal(sized(4 * 1024 * MiB + 1))).toBe('too-large');
    });

    it('takes 4 GiB in all and refuses a byte more', () => {
        const sixteen = (last: number) =>
            Array.from({ length: 16 }, (_, i) =>
                file(`f${i}`, { size: i === 15 ? last : 256 * MiB, packed: 256 * MiB }),
            );
        expect(refusal(sixteen(256 * MiB))).toBe('planned');
        expect(refusal([...sixteen(256 * MiB), file('one-more', { size: 1, packed: 1 })])).toBe(
            'too-large',
        );
    });

    it('refuses a declared ratio past 200:1 once an entry declares over 1 MiB, and only then', () => {
        expect(refusal([file('a', { size: 200 * 10_000, packed: 10_000 })])).toBe('planned');
        expect(refusal([file('a', { size: 200 * 10_000 + 1, packed: 10_000 })])).toBe('ratio');
        // A MiB of zeros in a few bytes is no bomb.
        expect(refusal([file('a', { size: MiB, packed: 10 })])).toBe('planned');
    });

    it('weighs a link or a refused path as nothing: its size is never extracted', () => {
        expect(refusal([file('ok'), file('../x', { size: 10 * 1024 * MiB })])).toBe('planned');
        expect(refusal([file('ok'), file('l', { link: true, size: 10 * 1024 * MiB })])).toBe(
            'planned',
        );
    });

    it('refuses a kept file it cannot decode, but not a link that could not be', () => {
        expect(refusal([file('a', { support: 'method' })])).toBe('method');
        expect(refusal([file('a', { support: 'encryption' })])).toBe('encryption');
        expect(refusal([file('ok'), file('l', { link: true, support: 'method' })])).toBe('planned');
    });

    it('refuses an archive that leaves nothing to make', () => {
        expect(refusal([file('../a'), file('l', { link: true })])).toBe('empty');
        expect(refusal([file('only/')])).toBe('planned');
    });

    it('counts folders made, and refuses past 10,000', () => {
        const deep = (count: number) =>
            Array.from({ length: count }, (_, i) => file(`${i}/${'d/'.repeat(9)}f`));
        // Ten folders an entry.
        expect(refusal(deep(1_000))).toBe('planned');
        expect(refusal([...deep(1_000), file('one/more')])).toBe('too-many-folders');
    });
});

describe('names in a folder', () => {
    it('gives a folder the name a file wants, and the file the next number, whichever comes first', () => {
        for (const entries of [
            [file('same'), file('same/inner.txt')],
            [file('same/inner.txt'), file('same')],
        ]) {
            const paths = planPaths(planExtraction(entries));
            expect(paths.folders).toEqual(['same']);
            expect(paths.files.slice().sort()).toEqual(['same (2)', 'same/inner.txt']);
        }
    });

    it('makes NFC and NFD spellings two files, never one over the other', () => {
        const paths = planPaths(
            planExtraction([file('é.txt'.normalize('NFD')), file('é.txt'.normalize('NFC'))]),
        );
        expect(paths.files.slice().sort()).toEqual(['é (2).txt', 'é.txt']);
    });

    it('takes folders named alike as one, in the first spelling, and files named alike as two', () => {
        const paths = planPaths(
            planExtraction([file('Docs/a.txt'), file('docs/b.txt'), file('A.TXT'), file('a.txt')]),
        );
        expect(paths.folders).toEqual(['Docs']);
        expect(paths.files.slice().sort()).toEqual([
            'A.TXT',
            'Docs/a.txt',
            'Docs/b.txt',
            'a (2).txt',
        ]);
    });

    it('numbers 10,000 files of one name up to 10,000, past a number an earlier file took as its own', () => {
        const entries = [file('a (3).txt'), ...Array.from({ length: 9_999 }, () => file('a.txt'))];
        const names = planExtraction(entries).files.map((f) => f.name);
        expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(10_000);
        expect(names).toContain('a (3).txt');
        expect(names.filter((name) => name === 'a (3).txt')).toHaveLength(1);
        expect(names).toContain('a (2).txt');
        expect(names).toContain('a (4).txt');
        // One plain, 9,998 numbered from 2 to 10,000 with 3 skipped.
        expect(names).toContain('a (10000).txt');
        expect(names).not.toContain('a (10001).txt');
    });

    it('numbers past a name an earlier file took by numbering', () => {
        const paths = planPaths(planExtraction([file('a.txt'), file('a.txt'), file('a (2).txt')]));
        expect(paths.files.slice().sort()).toEqual(['a (2) (2).txt', 'a (2).txt', 'a.txt']);
    });

    it('lists files in the order of their data, names given in the directory’s order', () => {
        const plan = planExtraction([
            file('x.txt', { offset: 500 }),
            file('x.txt', { offset: 100 }),
        ]);
        expect(plan.files.map((f) => f.name)).toEqual(['x (2).txt', 'x.txt']);
    });
});

describe('names of dots', () => {
    it('numbers a dotfile after its leading dots, never between them, and the page takes the plan', () => {
        const entries = [
            '..hidden',
            '..hidden',
            '...',
            '...',
            '.gitignore',
            '.gitignore',
            '.env.local',
            '.env.local',
        ].map((name) => file(name));
        const plan = planExtraction(entries);
        expect(
            plan.files
                .map((f) => f.name)
                .slice()
                .sort(),
        ).toEqual(
            [
                '..hidden',
                '..hidden (2)',
                '...',
                '...(2)',
                '.env (2).local',
                '.env.local',
                '.gitignore',
                '.gitignore (2)',
            ].sort(),
        );
        // Every name is one the path function makes, so the page's own check of the plan takes it.
        for (const { name } of plan.files) expect(entryPath(name)).toEqual({ parts: [name] });
        const manifest = new TextEncoder().encode(
            JSON.stringify({
                ...plan,
                files: plan.files.map(({ folder, name, size, modified }) => ({
                    folder,
                    name,
                    size,
                    modified,
                })),
            }),
        ).buffer;
        expect(() => readManifest(MANIFEST, 'application/json', manifest)).not.toThrow();
    });

    it('names the new folder after an archive of dots with a name a folder can have', () => {
        expect(folderNameFor('Photos.zip')).toBe('Photos');
        expect(folderNameFor('..zip')).toBe('..zip');
        expect(folderNameFor('...zip')).toBe('...zip');
        expect(folderNameFor('....zip')).toBe('...');
        expect(folderNameFor('.zip')).toBe('.zip');
    });
});

describe('the summary', () => {
    it('names what it left out by a path the person can read', () => {
        const plan = planExtraction([
            file('ok'),
            file('evil\u202Etxt.exe', { link: true }),
            file('dev', { special: true }),
            file('../up'),
        ]);
        expect(plan.left).toEqual([
            { path: 'evil_txt.exe', reason: 'link' },
            { path: 'dev', reason: 'special' },
            { path: '../up', reason: 'unsafe-path' },
        ]);
        expect(shownPath('x'.repeat(300))).toHaveLength(200);
    });

    it('leaves Mac resource files out quietly, counting files only', () => {
        const plan = planExtraction([
            file('a'),
            file('__MACOSX/', { hidden: true }),
            file('__MACOSX/._a', { hidden: true }),
        ]);
        expect(plan.mac).toBe(1);
        expect(plan.left).toEqual([]);
        expect(plan.folders).toEqual([]);
    });
});
