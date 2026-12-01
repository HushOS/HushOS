// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import table from '../../../../../e2e/fixtures/archives/tar/tar.json';
import {
    streamedTarFile,
    TAR_DIR,
    TAR_FIXTURES,
    writeTarFixture,
} from '../../../../../e2e/fixtures/archives/make-tar';
import { codeOf, extractFiles, openForExtraction } from './engine';
import { EXTRACT_LIMITS, planPaths } from './plan';

/*
 * Extracting every tar fixture as tar.json says (docs/file-tools-design.md, feature (g)), the
 * table the Rust core is held to as well: the folders and files made, each file's bytes by
 * SHA-256, what is left out and why (links, hard links, devices, FIFOs, paths outside the folder),
 * or the run's refusal (a sparse or multi-volume entry, nothing to make, a damaged archive). Then
 * a 300 MiB entry, plain and gzipped, streams in pieces the size of an upload chunk, never whole.
 */

type Case = {
    extract: {
        outcome: string;
        folders?: string[];
        files?: { path: string; size: number; sha256: string }[];
        left?: { path: string; reason: string }[];
        mac?: number;
        depth?: number;
    };
};
const cases = table.fixtures as unknown as Record<string, Case>;

const large = mkdtempSync(join(tmpdir(), 'hushos-tar-extract-'));
afterAll(() => rmSync(large, { recursive: true, force: true }));

function bytesOf(name: string) {
    const fixture = TAR_FIXTURES.find((item) => item.name === name)!;
    return new Uint8Array(
        readFileSync(fixture.large ? writeTarFixture(name, large) : join(TAR_DIR, name)),
    );
}

/* What extracting `name` makes, or the code it stops with; with `sizes`, files past `hold` stream. */
async function extract(name: string, sizes?: { hold: number; piece: number }) {
    const bytes = bytesOf(name);
    const made: { path: string; size: number; sha256: string }[] = [];
    const pieces: number[] = [];
    try {
        const { archive, plan } = await openForExtraction(
            {
                size: bytes.length,
                read: async (offset, length) => bytes.subarray(offset, offset + length),
            },
            'tar',
        );
        const paths = planPaths(plan);
        let current: { file: number; size: number; hash: ReturnType<typeof createHash> } | null =
            null;
        await extractFiles(
            archive,
            plan,
            null,
            async (file, out) => {
                pieces.push(out.length);
                if (current?.file !== file) current = { file, size: 0, hash: createHash('sha256') };
                current.size += out.length;
                current.hash.update(out);
                if (current.size < plan.files[file]!.size) return;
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
        return { outcome: 'ok' as const, plan, paths, made, pieces };
    } catch (error) {
        const code = codeOf(error);
        if (code === null) throw error;
        return { outcome: code, made, pieces };
    }
}

const byPath = <T extends { path: string }>(items: T[]) =>
    [...items].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

describe('extracting the tar fixtures', () => {
    for (const [name, { extract: expected }] of Object.entries(cases))
        it(`${name}: ${expected.outcome}`, async () => {
            const result = await extract(name);
            expect(result.outcome).toBe(expected.outcome);
            // Streamed in seven-byte pieces: the same files.
            const streamed = await extract(name, { hold: 0, piece: 7 });
            expect(streamed.outcome).toBe(result.outcome);
            if (result.outcome !== 'ok') {
                // Refused before anything was handed on.
                expect(result.made).toEqual([]);
                return;
            }
            expect(streamed.made).toEqual(result.made);
            expect(result.paths.folders).toEqual(expected.folders);
            expect(byPath(result.made)).toEqual(byPath(expected.files!));
            expect(result.plan.left.map(({ path, reason }) => ({ path, reason }))).toEqual(
                expected.left,
            );
            expect(result.plan.mac).toBe(expected.mac);
            expect(result.plan.depth).toBe(expected.depth);
            expect(result.made.map((file) => file.path)).toEqual(result.paths.files);
        });
});

describe('a file too large to hold', () => {
    for (const name of ['stream.tar', 'stream.tar.gz'])
        it(
            `${name}: streams in pieces of an upload chunk, byte for byte`,
            { timeout: 300_000 },
            async () => {
                const result = await extract(name);
                expect(result.outcome).toBe('ok');
                const want = streamedTarFile();
                expect(result.made.find((file) => file.path === want.path)).toEqual(want);
                // Past what is held whole, so in pieces of exactly 8 MiB but the last, never the file.
                expect(want.size).toBeGreaterThan(EXTRACT_LIMITS.holdBytes);
                expect(Math.max(...result.pieces)).toBe(EXTRACT_LIMITS.pieceBytes);
            },
        );
});
