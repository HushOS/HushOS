import { describe, expect, it } from 'vitest';
import table from '../../../../../e2e/fixtures/archives/compress.json';
import {
    compressPlan,
    CompressRefused,
    compressZipName,
    crc32,
    dosTime,
    storedByName,
    zipNameValid,
    type CompressItem,
} from './format';

/*
 * Compress's plan against compress.json, the table the Rust core is held to as well
 * (crates/hushos-core/src/tools/compress/tests.rs): the paths, the method by name, the MS-DOS and
 * Unix times, the zip's length at its most, or the refusal. Written by compress.py, whose own
 * writer and Python's zipfile check the stored zip (engine.test.ts holds the bytes).
 */

type PlanCase = {
    name: string;
    items: CompressItem[];
    outcome: string;
    entries?: {
        path: string;
        folder: boolean;
        size: number;
        stored: boolean;
        dos: number;
        mtime: number | null;
    }[];
    files?: number;
    folders?: number;
    total?: number;
    most?: number;
};

const codeOf = (work: () => unknown) => {
    try {
        work();
        return 'ok';
    } catch (error) {
        if (error instanceof CompressRefused) return error.code;
        throw error;
    }
};

describe('the shared plans', () => {
    for (const plan of table.plans as PlanCase[])
        it(plan.name, () => {
            if (plan.outcome !== 'ok') {
                expect(codeOf(() => compressPlan(plan.items))).toBe(plan.outcome);
                return;
            }
            const made = compressPlan(plan.items);
            expect(
                made.entries.map(({ path, folder, size, stored, dos, mtime }) => ({
                    path,
                    folder,
                    size,
                    stored,
                    dos,
                    mtime,
                })),
            ).toEqual(plan.entries);
            expect(made.files).toBe(plan.files);
            expect(made.folders).toBe(plan.folders);
            expect(made.total).toBe(plan.total);
            expect(made.most).toBe(plan.most);
        });
});

it('names a zip as the table does', () => {
    for (const each of table.names) expect(compressZipName(each.items, each.folder)).toBe(each.zip);
});

it('stores what is compressed already, by name, and deflates the rest', () => {
    for (const [name, stored] of Object.entries(table.stores))
        expect(storedByName(name), name).toBe(stored);
});

describe('the caps at their boundaries', () => {
    const files = (count: number) =>
        Array.from({ length: count }, (_, i) => ({
            parent: null,
            name: `${i}.txt`,
            folder: false,
            size: 0,
            modifiedMillis: null,
            offsetSeconds: 0,
        }));
    const folders = (count: number) => files(count).map((item) => ({ ...item, folder: true }));
    it('10,000 files, not one more', () => {
        expect(codeOf(() => compressPlan(files(10_000)))).toBe('ok');
        expect(codeOf(() => compressPlan(files(10_001)))).toBe('too-many-files');
    });
    it('10,000 folders, not one more', () => {
        expect(codeOf(() => compressPlan(folders(10_000)))).toBe('ok');
        expect(codeOf(() => compressPlan(folders(10_001)))).toBe('too-many-folders');
    });
});

it('writes MS-DOS times at their edges as the core does', () => {
    expect(dosTime(null, 0)).toBe(((1 << 5) | 1) * 0x10000);
    const last = ((127 << 9) | (12 << 5) | 31) * 0x10000 + ((23 << 11) | (59 << 5) | 29);
    expect(dosTime(4_354_819_199_000, 0)).toBe(last);
    expect(dosTime(4_354_819_200_000, 0)).toBe(last);
    expect(dosTime(315_536_400_000, -3600)).toBe(((1 << 5) | 1) * 0x10000);
    expect(dosTime(951_782_400_000, 0)).toBe((((2000 - 1980) << 9) | (2 << 5) | 29) * 0x10000);
});

it('computes CRC-32 as zlib does, across pieces', () => {
    const bytes = new TextEncoder().encode('The quick brown fox jumps over the lazy dog');
    expect(crc32(0, bytes)).toBe(0x414fa339);
    expect(crc32(crc32(0, bytes.subarray(0, 13)), bytes.subarray(13))).toBe(0x414fa339);
    expect(crc32(0, new Uint8Array(0))).toBe(0);
});

it('refuses a central directory past what the readers take while planning', () => {
    // Twenty folders of 200-character names, then files deep inside: about 4 KB a directory entry.
    const chain: CompressItem[] = Array.from({ length: 20 }, (_, depth) => ({
        parent: depth === 0 ? null : depth - 1,
        name: `${String(depth).padStart(2, '0')}${'d'.repeat(198)}`,
        folder: true,
        size: 0,
        modifiedMillis: null,
        offsetSeconds: 0,
    }));
    const deep = (count: number) => [
        ...chain,
        ...Array.from({ length: count }, (_, i) => ({
            parent: 19,
            name: `${String(i).padStart(5, '0')}.txt`,
            folder: false,
            size: 0,
            modifiedMillis: null,
            offsetSeconds: 0,
        })),
    ];
    expect(codeOf(() => compressPlan(deep(4_000)))).toBe('ok');
    expect(codeOf(() => compressPlan(deep(4_200)))).toBe('directory-too-large');
});

it('holds an edited name to Drive’s rules', () => {
    expect(zipNameValid('Trip.zip')).toBe(true);
    expect(zipNameValid('é'.repeat(255))).toBe(true);
    expect(zipNameValid('é'.repeat(256))).toBe(false);
    for (const bad of ['', '.', '..', 'a/b.zip', 'a\u0007.zip', 'a\u0085.zip'])
        expect(zipNameValid(bad), JSON.stringify(bad)).toBe(false);
});
