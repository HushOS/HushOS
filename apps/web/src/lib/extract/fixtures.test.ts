// @vitest-environment node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import table from '../../../../../e2e/fixtures/archives/extract.json';
import { FIXTURE_DIR, FIXTURES } from '../../../../../e2e/fixtures/archives/make';
import { checkPassword, codeOf, extractFiles, openForExtraction } from './engine';
import { EXTRACT_LIMITS, planPaths } from './plan';

/*
 * Extracting every fixture of e2e/fixtures/archives as its extract.json says, the table the Rust
 * core is held to as well (crates/hushos-core/src/tools/extract/tests.rs): the folders and files
 * made, each file's bytes by SHA-256, what is left out and why, or the run's refusal, with zip.js
 * inflating as it does in the worker. Then the fixtures made for extraction are checked through an
 * independent reader (Python's zipfile), so one that stopped being malicious fails here.
 */

type Case = {
    outcome: string;
    password?: boolean;
    withoutPassword?: string;
    wrongPassword?: string;
    folders?: string[];
    files?: { path: string; size: number; sha256: string }[];
    left?: [string, string][];
    mac?: number;
    depth?: number;
};

const cases = table.fixtures as unknown as Record<string, Case>;

function bytesOf(name: string) {
    const fixture = FIXTURES.find((item) => item.name === name)!;
    return fixture.large ? fixture.build() : new Uint8Array(readFileSync(join(FIXTURE_DIR, name)));
}

/*
 * What extracting `name` makes, or the code it stops with: the worker's steps, in its order. With
 * `sizes`, files past `hold` stream in pieces, as one past 256 MiB does.
 */
async function extract(
    name: string,
    password: string | null,
    sizes?: { hold: number; piece: number },
) {
    const bytes = bytesOf(name);
    const made: { path: string; size: number; sha256: string }[] = [];
    try {
        const { archive, plan } = await openForExtraction({
            size: bytes.length,
            read: async (offset, length) => bytes.subarray(offset, offset + length),
        });
        await checkPassword(archive, plan, password);
        const paths = planPaths(plan);
        // A streamed file's pieces hashed as they come; each file's record once its last is in.
        let current: { file: number; size: number; hash: ReturnType<typeof createHash> } | null =
            null;
        await extractFiles(
            archive,
            plan,
            password,
            async (file, out) => {
                if (current?.file !== file) current = { file, size: 0, hash: createHash('sha256') };
                current.size += out.length;
                current.hash.update(out);
                // Past what is held whole, every piece is the upload's chunk but the last.
                expect(out.length).toBeLessThanOrEqual(EXTRACT_LIMITS.holdBytes);
                if (current.size < plan.files[file]!.size) {
                    if (!sizes) expect(out.length).toBe(EXTRACT_LIMITS.pieceBytes);
                    return;
                }
                made.push({
                    path: paths.files[file]!,
                    size: current.size,
                    sha256: current.hash.digest('hex'),
                });
                current = null;
            },
            () => {},
            sizes,
        );
        return { outcome: 'ok' as const, plan, paths, made };
    } catch (error) {
        const code = codeOf(error);
        if (code === null) throw error;
        return { outcome: code, made };
    }
}

const byPath = <T extends { path: string }>(items: T[]) =>
    [...items].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

describe('extracting the shared fixtures', () => {
    for (const [name, expected] of Object.entries(cases)) {
        it(`${name}: ${expected.outcome}`, { timeout: 120_000 }, async () => {
            const password = expected.password ? table.password : null;
            if (expected.outcome === 'ok-but-no-room') {
                // Within every cap, past a new account's 2 GiB: the room check alone refuses it
                // (e2e/extract.spec.ts). Its bytes are never a real stream, so nothing inflates them.
                const bytes = bytesOf(name);
                const { plan } = await openForExtraction({
                    size: bytes.length,
                    read: async (offset, length) => bytes.subarray(offset, offset + length),
                });
                expect(plan.total).toBeGreaterThan(2 * 1024 ** 3);
                expect(plan.total).toBeLessThanOrEqual(4 * 1024 ** 3);
                return;
            }
            const result = await extract(name, password);
            expect(result.outcome).toBe(expected.outcome);
            // Streamed in seven-byte pieces, the same files and the same refusal: the committed
            // fixtures only (the large ones declare up to 300 MiB, tens of millions of pieces).
            if (!FIXTURES.find((item) => item.name === name)!.large) {
                const streamed = await extract(name, password, { hold: 0, piece: 7 });
                expect(streamed.outcome).toBe(result.outcome);
                if (result.outcome === 'ok') expect(streamed.made).toEqual(result.made);
            }
            if (result.outcome !== 'ok') return;
            expect(result.paths.folders).toEqual(expected.folders);
            expect(byPath(result.made)).toEqual(byPath(expected.files!));
            expect(result.plan.left.map((item) => [item.path, item.reason])).toEqual(expected.left);
            expect(result.plan.mac).toBe(expected.mac);
            expect(result.plan.depth).toBe(expected.depth);
            // Made in the order of their data in the archive, every planned file once.
            expect(result.made.map((file) => file.path)).toEqual(result.paths.files);
            if (expected.withoutPassword)
                expect((await extract(name, null)).outcome).toBe(expected.withoutPassword);
            if (expected.wrongPassword)
                expect((await extract(name, 'not the password')).outcome).toBe(
                    expected.wrongPassword,
                );
        });
    }
});

/* The fixture as Python's zipfile reads it: each entry's name and Unix file type. */
function pythonList(name: string) {
    const script = [
        'import json, sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as z:',
        '    print(json.dumps([[i.filename, (i.external_attr >> 16) & 0o170000, i.file_size] for i in z.infolist()]))',
    ].join('\n');
    const run = spawnSync('python3', ['-I', '-c', script, join(FIXTURE_DIR, name)], {
        encoding: 'utf8',
    });
    if (run.status !== 0) throw new Error(run.stderr);
    return JSON.parse(run.stdout) as [string, number, number][];
}

describe('the extraction fixtures are what they claim, read by Python', () => {
    it('extract-paths.zip lists every traversal, root, drive and UNC path as written', () => {
        const names = pythonList('extract-paths.zip').map(([name]) => name);
        for (const path of [
            '../evil.txt',
            'ok/../../escape.txt',
            '..\\win-escape.txt',
            '/etc/passwd',
            'C:\\Windows\\win.ini',
            'd:relative.txt',
            '\\\\server\\share\\unc.txt',
            '//server/share/unc2.txt',
            'bidi\u202Egnp.exe',
            'é-nfd.txt'.normalize('NFD'),
            'é-nfd.txt'.normalize('NFC'),
        ])
            expect(names).toContain(path);
        expect(names.filter((name) => name.split('/').length === 33)).toHaveLength(1);
    });

    it('extract-links.zip holds a link, a link to a folder, and four special files by their Unix types', () => {
        const types = new Map(pythonList('extract-links.zip').map(([name, type]) => [name, type]));
        expect(types.get('link')).toBe(0o120000);
        expect(types.get('dirlink/')).toBe(0o120000);
        expect(types.get('fifo')).toBe(0o010000);
        expect(types.get('chardev')).toBe(0o020000);
        expect(types.get('blockdev')).toBe(0o060000);
        expect(types.get('socket')).toBe(0o140000);
        expect(types.get('setuid')).toBe(0o100000);
    });

    it('extract-tree.zip names folders and files that differ only in case, and a file and folder alike', () => {
        const names = pythonList('extract-tree.zip').map(([name]) => name);
        expect(names).toEqual(
            expect.arrayContaining([
                'Photos/',
                'photos/sunset.txt',
                'Readme.txt',
                'README.TXT',
                'notes',
                'notes/today.txt',
            ]),
        );
    });

    it('extract-late-crc.zip declares a CRC its bytes do not have, after a good file', () => {
        const script = [
            'import sys, zipfile, zlib',
            'with zipfile.ZipFile(sys.argv[1]) as z:',
            '    for i in z.infolist():',
            '        if i.is_dir(): continue',
            '        with z.open(i) as f: f._expected_crc = None; data = f.read()',
            '        print(i.filename, zlib.crc32(data) == i.CRC)',
        ].join('\n');
        const run = spawnSync(
            'python3',
            ['-I', '-c', script, join(FIXTURE_DIR, 'extract-late-crc.zip')],
            { encoding: 'utf8' },
        );
        expect(run.stdout.trim().split('\n')).toEqual(['first.txt True', 'later/bad.txt False']);
    });

    it('extract-folders.zip makes more than 10,000 folders from fewer than 10,000 entries', () => {
        const names = pythonList('extract-folders.zip').map(([name]) => name);
        expect(names.length).toBeLessThanOrEqual(10_000);
        const folders = new Set<string>();
        for (const name of names) {
            const parts = name.split('/').slice(0, -1);
            for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join('/'));
        }
        expect(folders.size).toBeGreaterThan(10_000);
    });

    it('every committed extraction fixture carries the canary', () => {
        for (const name of [
            'extract-tree.zip',
            'extract-paths.zip',
            'extract-links.zip',
            'extract-late-crc.zip',
            'extract-folders.zip',
        ]) {
            const script = [
                'import sys, zipfile',
                'with zipfile.ZipFile(sys.argv[1]) as z:',
                '    found = False',
                '    for i in z.infolist():',
                '        if i.is_dir() or (i.external_attr >> 16) & 0o170000 not in (0, 0o100000): continue',
                '        with z.open(i) as f: f._expected_crc = None; found = found or sys.argv[2].encode() in f.read()',
                '    print(found)',
            ].join('\n');
            const run = spawnSync(
                'python3',
                ['-I', '-c', script, join(FIXTURE_DIR, name), 'HUSHOS-CANARY-ZIP-5b1e9c'],
                { encoding: 'utf8' },
            );
            expect(run.stdout.trim(), name).toBe('True');
        }
    });
});
