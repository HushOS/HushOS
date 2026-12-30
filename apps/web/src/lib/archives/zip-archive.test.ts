// @vitest-environment node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import table from '../../../../../e2e/fixtures/archives/expected.json';
import extractTable from '../../../../../e2e/fixtures/archives/extract.json';
import { crc32, FIXTURE_DIR, FIXTURES, writeZip } from '../../../../../e2e/fixtures/archives/make';
import { ZipArchive } from './zip-archive';
import { readListing } from './session';
import {
    asksFirst,
    LIST_DEPTH_MAX,
    pathParts,
    ZipError,
    type Folders,
    type Listed,
} from './zip-format';

/*
 * Every fixture of e2e/fixtures/archives against the outcomes in its expected.json, the table
 * the Rust core is held to as well (crates/hushos-core/src/tools/archive.rs): what lists, what each
 * entry is, and what reading it meets, with zip.js doing the inflating as it does in the worker.
 */

type Expected = {
    generated?: boolean;
    listing: string;
    hidden?: number;
    unlock?: { right: boolean; wrong: boolean };
    unlockWith?: { password: string; anywhere: boolean; at: Record<string, boolean> };
    unlockSkips?: string;
    unproven?: { password: string; entry: string };
    damagedTwice?: string;
    entryCount?: number;
    parts?: Record<string, string[]>;
    partsLength?: Record<string, number>;
    count?: number;
    saveNames?: Record<string, string>;
    entries?: {
        path: string;
        directory?: boolean;
        hidden?: boolean;
        lock?: string;
        support?: string;
        link?: boolean;
        nested?: boolean;
        stored?: boolean;
        size?: number;
        asksFirst?: boolean;
        downloadSha256?: string;
        check: string;
        download: string;
        withoutPassword?: string;
        wrongPassword?: string;
    }[];
};

const fixtures = table.fixtures as Record<string, Expected>;
const cache = new Map<string, Uint8Array>();

function bytesOf(name: string) {
    let bytes = cache.get(name);
    if (!bytes) {
        const fixture = FIXTURES.find((item) => item.name === name)!;
        bytes = fixture.large
            ? fixture.build()
            : new Uint8Array(readFileSync(join(FIXTURE_DIR, name)));
        cache.set(name, bytes);
    }
    return bytes;
}

function open(name: string) {
    const bytes = bytesOf(name);
    return ZipArchive.open({
        size: bytes.length,
        read: async (offset, length) => bytes.subarray(offset, offset + length),
    });
}

async function outcome(work: () => Promise<unknown>) {
    try {
        await work();
        return 'ok';
    } catch (error) {
        if (error instanceof ZipError) return error.code;
        throw error;
    }
}

/* Each folder's parent and name (folder 0, the top, has none). */
function folderTable({ parents, names }: Folders) {
    const split = names.split('/');
    expect(split.pop()).toBe('');
    expect(split.length + 1).toBe(parents.length);
    return [...parents].map((parent, k) => ({ parent, name: k === 0 ? '' : split[k - 1]! }));
}

type FolderTable = ReturnType<typeof folderTable>;

/* An entry's folders and name, from the top, as the list shows them. */
function partsOf(table: FolderTable, item: Listed) {
    const parts = [item.name];
    for (let at = item.folder; at !== 0; at = table[at]!.parent) parts.unshift(table[at]!.name);
    return parts;
}

function expectListedWhereItsPathSays(listed: Listed[], table: FolderTable, name: string) {
    const seen = new Set<string>();
    table.forEach((folder, k) => {
        if (k === 0) return;
        expect(folder.parent, `${name}: folder ${k} after its parent`).toBeLessThan(k);
        expect(folder.name === '' || folder.name === '.' || /[\\/]/.test(folder.name)).toBe(false);
        expect(
            seen.has(`${folder.parent}/${folder.name}`),
            `${name}: one ${folder.name} a folder`,
        ).toBe(false);
        seen.add(`${folder.parent}/${folder.name}`);
    });
    for (const item of listed) {
        const parts = pathParts(item.path);
        if (item.hidden && parts[0] === '__MACOSX') {
            expect(item.folder, `${name}: ${item.path} in no folder`).toBe(0);
            continue;
        }
        const want =
            parts.length === 0 || parts.length > LIST_DEPTH_MAX ? [item.path || '_'] : parts;
        expect(partsOf(table, item), `${name}: where ${item.path.slice(0, 40)} is listed`).toEqual(
            want,
        );
    }
}

/* zip64-5g.zip's entry of 5 GiB is read whole at night (long-tests.yml), and where CI sees this code changed. */
const long = process.env.LONG_TESTS === '1';
/* The largest entry read whole on every run. */
const WHOLE_MAX = 1024 ** 3;
const FIRST_PART = 64 * 1024 ** 2;

/* The start of an entry of zeros, byte for byte, until whoever takes it stops: damage before that has read less. */
async function expectItsFirstPart(archive: ZipArchive, index: number, label: string) {
    const zeros = Buffer.alloc(1024 ** 2);
    let read = 0;
    let other = 0;
    const download = archive.download(index, (chunk) => {
        for (let at = 0; at < chunk.length; at += zeros.length) {
            const piece = chunk.subarray(at, at + zeros.length);
            if (zeros.compare(piece, 0, piece.length, 0, piece.length) !== 0) other++;
        }
        read += chunk.length;
        if (read >= FIRST_PART) throw new Error('Enough.');
    });
    expect(await outcome(() => download), label).toBe('damaged');
    expect(read, label).toBeGreaterThanOrEqual(FIRST_PART);
    expect(read, label).toBeLessThan(2 * FIRST_PART);
    expect(other, label).toBe(0);
}

describe('every fixture, as expected.json says', () => {
    it('covers every fixture make.ts writes, and nothing else', () => {
        // The fixtures made for extraction alone are extract.json's (lib/extract/fixtures.test.ts).
        const extractOnly = new Set(
            Object.keys(extractTable.fixtures).filter((name) => name.startsWith('extract-')),
        );
        expect(Object.keys(fixtures).sort()).toEqual(
            FIXTURES.map((item) => item.name)
                .filter((name) => !extractOnly.has(name))
                .sort(),
        );
        for (const name of Object.keys(extractTable.fixtures))
            expect(FIXTURES.map((item) => item.name)).toContain(name);
    });

    for (const [name, expected] of Object.entries(fixtures))
        it(
            name,
            async () => {
                const listing = await outcome(() => open(name));
                expect(listing).toBe(expected.listing);
                if (expected.listing !== 'ok') return;
                const archive = await open(name);
                const folders = archive.takeFolders();
                const tree = folderTable(folders);
                // Every entry sits where its path puts it, or flat at the top, through one folder per name.
                expectListedWhereItsPathSays(archive.listed, tree, name);
                if (expected.count !== undefined) {
                    expect(archive.listed).toHaveLength(expected.count);
                    expect(
                        archive.listed.every(
                            (item) => partsOf(tree, item).length === LIST_DEPTH_MAX,
                        ),
                        'none flat',
                    ).toBe(true);
                    expect(
                        readListing(
                            {
                                entries: archive.listed.map(
                                    ({
                                        index,
                                        path,
                                        folder,
                                        name,
                                        directory,
                                        size,
                                        packed,
                                        dos,
                                        mtime,
                                        lock,
                                        support,
                                        link,
                                        nested,
                                        hidden,
                                        stored,
                                        saveName,
                                    }) => ({
                                        index,
                                        path,
                                        folder,
                                        name,
                                        directory,
                                        size,
                                        packed,
                                        dos,
                                        mtime,
                                        lock,
                                        support,
                                        link,
                                        nested,
                                        hidden,
                                        stored,
                                        saveName,
                                    }),
                                ),
                                hidden: archive.hidden,
                                parents: folders.parents,
                                names: folders.names,
                            },
                            bytesOf(name).length,
                        ),
                    ).not.toBeNull();
                    return;
                }
                if (expected.entryCount !== undefined) {
                    expect(archive.listed).toHaveLength(expected.entryCount);
                    return;
                }
                const wanted = expected.entries!;
                expect(archive.entries.map((entry) => entry.path)).toEqual(
                    wanted.map((entry) => entry.path),
                );
                expect(archive.hidden).toBe(expected.hidden);
                for (const [index, want] of wanted.entries()) {
                    const entry = archive.entries[index]!;
                    const listed = archive.listed.find((item) => item.index === index)!;
                    const label = `${name}: ${want.path}`;
                    expect(entry.directory, label).toBe(want.directory ?? false);
                    expect(listed.hidden, label).toBe(want.hidden ?? false);
                    expect(listed.lock, label).toBe(want.lock ?? 'none');
                    expect(listed.support, label).toBe(want.support ?? 'ok');
                    expect(listed.link, label).toBe(want.link ?? false);
                    expect(listed.nested, label).toBe(want.nested ?? false);
                    expect(listed.stored, label).toBe(want.stored ?? false);
                    if (want.size !== undefined) expect(entry.size, label).toBe(want.size);
                    if (want.asksFirst !== undefined)
                        expect(asksFirst(entry), label).toBe(want.asksFirst);
                    const password = entry.lock === 'none' ? null : table.password;
                    expect(await outcome(() => archive.check(index, password)), label).toBe(
                        want.check,
                    );
                    if (!long && entry.size > WHOLE_MAX) {
                        await expectItsFirstPart(archive, index, label);
                        continue;
                    }
                    const hash = createHash('sha256');
                    expect(
                        await outcome(() =>
                            archive.download(
                                index,
                                (chunk) => void hash.update(chunk),
                                undefined,
                                password,
                            ),
                        ),
                        label,
                    ).toBe(want.download);
                    if (want.downloadSha256)
                        expect(hash.digest('hex'), label).toBe(want.downloadSha256);
                    if (want.withoutPassword)
                        expect(await outcome(() => archive.check(index, null)), label).toBe(
                            want.withoutPassword,
                        );
                    if (want.wrongPassword)
                        expect(await outcome(() => archive.check(index, 'not it')), label).toBe(
                            want.wrongPassword,
                        );
                }
                const listedAt = (path: string) =>
                    archive.listed.find((item) => item.path === path)!;
                for (const [path, parts] of Object.entries(expected.parts ?? {}))
                    expect(partsOf(tree, listedAt(path)), path).toEqual(parts);
                for (const [path, length] of Object.entries(expected.partsLength ?? {}))
                    expect(partsOf(tree, listedAt(path)).length, path.slice(0, 20)).toBe(length);
                for (const [path, name] of Object.entries(expected.saveNames ?? {}))
                    expect(archive.listed.find((item) => item.path === path)?.saveName, path).toBe(
                        name,
                    );
                if (expected.unlock) {
                    expect(await (await open(name)).unlock(table.password)).toBe(
                        expected.unlock.right,
                    );
                    expect(await (await open(name)).unlock('not it')).toBe(expected.unlock.wrong);
                }
                if (expected.unproven) {
                    const held = await open(name);
                    const index = held.entries.findIndex(
                        (entry) => entry.path === expected.unproven!.entry,
                    );
                    // Only its check byte passed: held, then let go of by the damage it reads.
                    expect(await held.unlock(expected.unproven.password)).toBe(true);
                    expect(await outcome(() => held.download(index, () => {}))).toBe(
                        'password-unproven',
                    );
                    expect(held.unlocked).toBe(false);
                    expect(await outcome(() => held.download(index, () => {}))).toBe('password');
                }
                if (expected.damagedTwice) {
                    const held = await open(name);
                    const index = held.entries.findIndex(
                        (entry) => entry.path === expected.damagedTwice,
                    );
                    expect(await held.unlock(table.password, index)).toBe(true);
                    expect(await outcome(() => held.download(index, () => {}))).toBe(
                        'password-unproven',
                    );
                    // Typed again, the same password is kept and the damage said, not asked for again.
                    expect(await held.unlock(table.password, index)).toBe(true);
                    const damage = expected.entries!.find(
                        (entry) => entry.path === expected.damagedTwice,
                    )!.download;
                    expect(await outcome(() => held.download(index, () => {}))).toBe(damage);
                    expect(held.unlocked).toBe(true);
                }
                if (expected.unlockSkips) {
                    const bytes = bytesOf(name);
                    let read = 0;
                    const counted = await ZipArchive.open({
                        size: bytes.length,
                        read: async (offset, length) => {
                            read += length;
                            return bytes.slice(offset, offset + length);
                        },
                    });
                    read = 0;
                    expect(await counted.unlock(table.password)).toBe(true);
                    const skipped = counted.entries.find(
                        (entry) => entry.path === expected.unlockSkips,
                    )!;
                    expect(read, 'what the unlock read').toBeLessThan(skipped.packed);
                }
                if (expected.unlockWith) {
                    const { password, anywhere, at } = expected.unlockWith;
                    expect(await (await open(name)).unlock(password), 'aimed at none').toBe(
                        anywhere,
                    );
                    for (const [path, right] of Object.entries(at)) {
                        const index = archive.entries.findIndex((entry) => entry.path === path);
                        expect(await (await open(name)).unlock(password, index), path).toBe(right);
                    }
                }
            },
            // zip64-5g.zip read whole (`long`) inflates and hashes 5 GiB of zeros: about a minute here,
            // over two on a CI runner.
            600_000,
        );
});

describe('reading', () => {
    it('previews a deflated entry byte for byte, and reads a stored one only by its span', async () => {
        const archive = await open('basic.zip');
        const readme = archive.entries.findIndex((entry) => entry.path === 'docs/readme.txt');
        const text = new TextDecoder().decode(await archive.preview(readme, 1024));
        expect(text).toContain('Read me. This entry is deflated.');
        const stored = archive.entries.findIndex((entry) => entry.path === 'docs/stored.txt');
        const { offset, size } = await archive.span(stored);
        const bytes = bytesOf('basic.zip').subarray(offset, offset + size);
        expect(new TextDecoder().decode(bytes)).toContain('This entry is stored.');
        // A preview is held to its limit before anything is inflated.
        expect(await outcome(() => archive.preview(readme, 10))).toBe('too-large');
    });

    it('lists a classic zip of exactly 65,535 entries, as Python’s zipfile writes it', async () => {
        // No ZIP64 records: the end record's counts are 0xffff, a count like any other.
        const dir = mkdtempSync(join(tmpdir(), 'hushos-65535-'));
        try {
            const path = join(dir, 'python.zip');
            const made = spawnSync('python3', [
                '-I',
                '-c',
                'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n    for i in range(65535): z.writestr(str(i), b"")',
                path,
            ]);
            expect(made.status).toBe(0);
            const bytes = new Uint8Array(readFileSync(path));
            const end = bytes.length - 22;
            expect(new DataView(bytes.buffer).getUint16(end + 10, true)).toBe(0xffff);
            const archive = await ZipArchive.open({
                size: bytes.length,
                read: async (offset, length) => bytes.slice(offset, offset + length),
            });
            expect(archive.listed).toHaveLength(65_535);
            expect(archive.listed.at(-1)?.path).toBe('65534');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it('opens what Info-ZIP and libarchive lock under a password past ASCII, by its UTF-8 bytes', async () => {
        const password = 'café 🔑';
        const dir = mkdtempSync(join(tmpdir(), 'hushos-password-'));
        try {
            const note = 'Locked with a password past ASCII.\n';
            writeFileSync(join(dir, 'note.txt'), note);
            // ZipCrypto from Info-ZIP's zip, AES-256 from libarchive's bsdtar.
            const made = [
                ['zipcrypto.zip', 'zip', ['-q', '-P', password, 'zipcrypto.zip', 'note.txt']],
                [
                    'aes.zip',
                    'bsdtar',
                    [
                        '--format',
                        'zip',
                        '--options',
                        'zip:encryption=aes256',
                        '--passphrase',
                        password,
                        '-cf',
                        'aes.zip',
                        'note.txt',
                    ],
                ],
            ] as const;
            for (const [name, tool, args] of made) {
                expect(spawnSync(tool, args, { cwd: dir }).status, tool).toBe(0);
                const bytes = new Uint8Array(readFileSync(join(dir, name)));
                const open = () =>
                    ZipArchive.open({
                        size: bytes.length,
                        read: async (offset, length) => bytes.slice(offset, offset + length),
                    });
                const archive = await open();
                expect(archive.entries[0]!.lock, name).toBe(
                    name === 'aes.zip' ? 'aes' : 'zipcrypto',
                );
                expect(await archive.unlock(password), name).toBe(true);
                expect(new TextDecoder().decode(await archive.preview(0, 1024)), name).toBe(note);
                // Its UTF-16 code units as bytes (what zip.js keyed ZipCrypto with) open nothing.
                const units = String.fromCharCode(...new TextEncoder().encode(password));
                expect(await (await open()).unlock(units), name).toBe(false);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('says a read that failed as unreadable, never as a wrong password or damage', async () => {
        const bytes = bytesOf('two-passwords.zip');
        let failing = false;
        const archive = await ZipArchive.open({
            size: bytes.length,
            read: async (offset, length) => {
                if (failing) throw new Error('Failed to fetch');
                return bytes.slice(offset, offset + length);
            },
        });
        // The connection goes after the list was read: the right password is tried, and the read fails.
        failing = true;
        expect(await outcome(() => archive.unlock(table.password))).toBe('unreadable');
        expect(archive.unlocked).toBe(false);
        expect(await outcome(() => archive.check(0, table.password))).toBe('unreadable');
        // Back again, the same password opens it.
        failing = false;
        expect(await archive.unlock(table.password)).toBe(true);
    });

    it('lets go of a preview left while its local header is fetched, the archive still open', async () => {
        const bytes = bytesOf('basic.zip');
        let hang = false;
        const archive = await ZipArchive.open({
            size: bytes.length,
            read: (offset, length) =>
                hang
                    ? new Promise<Uint8Array>(() => {})
                    : Promise.resolve(bytes.slice(offset, offset + length)),
        });
        const entry = archive.listed.find((item) => !item.directory && item.size > 0)!;
        // The connection stalls on the entry's local header; the viewer leaves the entry.
        hang = true;
        const leaving = new AbortController();
        const previewing = archive.preview(entry.index, 1 << 20, leaving.signal);
        await new Promise((resolve) => setTimeout(resolve, 0));
        leaving.abort();
        await expect(previewing).rejects.toThrow();
        // The archive itself goes on: the next preview reads as before.
        hang = false;
        expect((await archive.preview(entry.index, 1 << 20)).length).toBe(entry.size);
    });

    it('keeps a password only once it opens something, and drops it on close', async () => {
        const archive = await open('aes.zip');
        expect(await outcome(() => archive.preview(0, 1024))).toBe('password');
        expect(await archive.unlock('not it')).toBe(false);
        expect(await outcome(() => archive.preview(0, 1024))).toBe('password');
        expect(await archive.unlock(table.password)).toBe(true);
        expect(new TextDecoder().decode(await archive.preview(0, 1024))).toContain('AE-2');
        archive.close();
        expect(archive.unlocked).toBe(false);
        // Closed, nothing reads any more: not the entry it opened, not one it didn't need.
        expect(await outcome(() => archive.preview(0, 1024))).toBe('damaged');
        expect(await outcome(() => archive.preview(2, 1024))).toBe('damaged');
    });

    /*
     * unproven.zip under the right password, which only its check byte proves: a download stopped
     * part way (as the worker stops one, and as a failing sink ends one) is no damage, and the
     * password stays held for the next, which comes out whole.
     */
    it('lets a stopped download keep a password only its check byte proved', async () => {
        const archive = await open('unproven.zip');
        expect(await archive.unlock(table.password, 0)).toBe(true);
        const stop = new AbortController();
        const stopped = await outcome(() =>
            archive.download(
                0,
                () => {
                    // The worker's send, once the page has stopped it.
                    stop.abort();
                    throw new ZipError('damaged');
                },
                stop.signal,
            ),
        );
        expect(stopped).not.toBe('password-unproven');
        expect(archive.unlocked).toBe(true);
        const failed = await outcome(() =>
            archive.download(0, () => {
                throw new Error('The disk is full.');
            }),
        );
        expect(failed).not.toBe('password-unproven');
        expect(archive.unlocked).toBe(true);
        let size = 0;
        await archive.download(0, (chunk) => {
            size += chunk.length;
        });
        expect(size).toBe(archive.entries[0]!.size);
    });

    it('keeps a re-accepted password as proven as it was', async () => {
        // A small entry that proves the password, and a damaged one past the ratio that can only check it.
        const zeros = new Uint8Array(2 << 20);
        const bytes = writeZip([
            {
                name: 'small.txt',
                data: new TextEncoder().encode('Proves it.'),
                encrypt: { kind: 'zipcrypto' },
            },
            {
                name: 'zeros.bin',
                data: zeros,
                method: 8,
                crc: (crc32(zeros) ^ 0x00a5a5a5) >>> 0,
                encrypt: { kind: 'zipcrypto' },
            },
        ]);
        const archive = await ZipArchive.open({
            size: bytes.length,
            read: async (offset, length) => bytes.slice(offset, offset + length),
        });
        expect(await archive.unlock(table.password, 0)).toBe(true);
        // Accepted again by the entry that can only check it: still proven, so its damage is said.
        expect(await archive.unlock(table.password, 1)).toBe(true);
        expect(await outcome(() => archive.download(1, () => {}))).toBe('crc');
        expect(archive.unlocked).toBe(true);
    });
});
