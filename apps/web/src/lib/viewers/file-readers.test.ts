import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

/*
 * A file whose list of hashes is lost is read whole to make one: for a person who opens or saves it, never for what the
 * app fetches by itself, a row's picture or a page's. So each place that reads files says which it is, here as there.
 */
const SRC = join(import.meta.dirname, '../..');
const sources = (folder: string) =>
    readdirSync(folder, { recursive: true, encoding: 'utf8' })
        .filter((path) => /\.tsx?$/.test(path) && !/\.(?:test|harness)\.tsx?$/.test(path))
        .map((path) => [path, readFileSync(join(folder, path), 'utf8')] as const);

test('what the app fetches by itself never asks for a whole file', () => {
    const readers = { asked: [] as string[], unasked: [] as string[] };
    for (const [path, source] of sources(SRC))
        for (const [, call] of source.matchAll(/[^n] (?:downloads\.)?openReader(\([^;]*?\));/g)) {
            const asked = /asked: true|\((?:\w+|file\.node), \w+, true\)/.test(call!);
            readers[asked ? 'asked' : 'unasked'].push(path);
        }
    expect([...new Set(readers.asked)].sort()).toEqual([
        'components/drive/viewers/image-editor.tsx',
        'components/drive/viewers/preview.tsx',
        'components/drive/viewers/text-editor.tsx',
        'lib/admin/evidence-packet.ts',
        'lib/admin/reports.ts',
        'lib/archives/open.ts',
        'lib/drive/save-copy.ts',
        'lib/tools/sources.ts',
    ]);
    expect(readers.unasked.sort()).toEqual([
        'components/drive/photo-details.tsx',
        'lib/viewers/sharp-image.ts',
    ]);
});

test('how a file is stored is judged where it is opened, never by a page that compares suites', () => {
    const judges = [SRC, join(SRC, '../../../packages/drive/src')].map((folder) =>
        sources(folder)
            .filter(([, source]) => /contentSuite\)?\s*(?:[<>]=?|[!=]==?)/i.test(source))
            .map(([path]) => path)
            .sort(),
    );
    // In Drive the server, and the two engines that send files and read them.
    expect(judges).toEqual([
        [],
        [
            'addresses.ts',
            'downloads.ts',
            'finish-uploads.ts',
            'jobs.ts',
            'sent-files.ts',
            'server.ts',
            'transfers.ts',
        ],
    ]);
});
