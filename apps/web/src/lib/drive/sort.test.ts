import { describe, expect, test } from 'vitest';
import type { DriveNode } from '@hushos/drive/client';
import { sortNodesBy } from './drive';

/* A node with only what ordering reads: kind, name, modified time and size. */
function node(
    name: string,
    kind: 'file' | 'folder',
    modified: string,
    size: number | null,
): DriveNode {
    return {
        id: name,
        kind,
        name,
        updatedAt: modified,
        metadata: { name, mime: null, size, modified },
        content: size === null ? null : { plaintextSize: size, thumbnailBytes: 0 },
        currentVersion: null,
        openError: null,
    } as unknown as DriveNode;
}

const nodes = [
    node('b.txt', 'file', '2026-09-20T10:00:00Z', 300),
    node('Zeta', 'folder', '2026-09-01T10:00:00Z', null),
    node('a10.txt', 'file', '2026-09-22T10:00:00Z', 10),
    node('a2.txt', 'file', '2026-09-21T10:00:00Z', 10),
    node('Alpha', 'folder', '2026-09-23T10:00:00Z', null),
];
const names = (list: DriveNode[]) => list.map((n) => n.name);

describe('sortNodesBy', () => {
    test('by name: folders first, then natural order, so a2 comes before a10', () => {
        expect(names(sortNodesBy(nodes, { key: 'name', ascending: true }))).toEqual([
            'Alpha',
            'Zeta',
            'a2.txt',
            'a10.txt',
            'b.txt',
        ]);
    });

    test('newest first keeps folders on top and orders each group by time', () => {
        expect(names(sortNodesBy(nodes, { key: 'modified', ascending: false }))).toEqual([
            'Alpha',
            'Zeta',
            'a10.txt',
            'a2.txt',
            'b.txt',
        ]);
    });

    test('by time, a file saved since its details were sealed goes by the save', () => {
        const saved = {
            ...node('old.txt', 'file', '2025-01-01T10:00:00Z', 10),
            updatedAt: '2026-12-23T10:00:00Z',
            content: { plaintextSize: 11, thumbnailBytes: 0 },
        } as DriveNode;
        const sorted = sortNodesBy([...nodes, saved], { key: 'modified', ascending: false });
        expect(names(sorted)[2]).toBe('old.txt');
    });

    test('by size, equal sizes fall back to the name', () => {
        expect(names(sortNodesBy(nodes, { key: 'size', ascending: true }))).toEqual([
            'Alpha',
            'Zeta',
            'a2.txt',
            'a10.txt',
            'b.txt',
        ]);
        expect(names(sortNodesBy(nodes, { key: 'size', ascending: false })).slice(2)).toEqual([
            'b.txt',
            'a10.txt',
            'a2.txt',
        ]);
    });
});

describe('sortNodesBy kind', () => {
    // Shuffled on purpose: one file of most kinds, three images, two of no known type, and a
    // folder whose name ends like an archive.
    const mixed = [
        node('clip.mov', 'file', '2026-09-20T10:00:00Z', 1),
        node('payload.bin', 'file', '2026-09-20T10:00:00Z', 1),
        node('b.png', 'file', '2026-09-20T10:00:00Z', 1),
        node('Zeta', 'folder', '2026-09-20T10:00:00Z', null),
        node('budget.xlsx', 'file', '2026-09-20T10:00:00Z', 1),
        node('a10.PNG', 'file', '2026-09-20T10:00:00Z', 1),
        node('Report.pdf', 'file', '2026-09-20T10:00:00Z', 1),
        node('README', 'file', '2026-09-20T10:00:00Z', 1),
        node('main.rs', 'file', '2026-09-20T10:00:00Z', 1),
        node('Shots.zip', 'folder', '2026-09-20T10:00:00Z', null),
        node('a2.jpg', 'file', '2026-09-20T10:00:00Z', 1),
        node('song.mp3', 'file', '2026-09-20T10:00:00Z', 1),
        node('notes.md', 'file', '2026-09-20T10:00:00Z', 1),
        node('deck.key', 'file', '2026-09-20T10:00:00Z', 1),
        node('backup.tar.gz', 'file', '2026-09-20T10:00:00Z', 1),
    ];

    test('folders first by name, then files grouped by kind A to Z, names in natural order within a kind, unknown types last', () => {
        expect(names(sortNodesBy(mixed, { key: 'kind', ascending: true }))).toEqual([
            'Shots.zip',
            'Zeta',
            'backup.tar.gz', // Archive
            'song.mp3', // Audio
            'main.rs', // Code
            'notes.md', // Document
            'a2.jpg', // Image
            'a10.PNG',
            'b.png',
            'Report.pdf', // PDF
            'deck.key', // Presentation
            'budget.xlsx', // Spreadsheet
            'clip.mov', // Video
            'payload.bin', // Other
            'README',
        ]);
    });

    test('descending reverses the kinds but keeps folders first and names A to Z within each kind', () => {
        expect(names(sortNodesBy(mixed, { key: 'kind', ascending: false }))).toEqual([
            'Shots.zip',
            'Zeta',
            'payload.bin', // Other
            'README',
            'clip.mov', // Video
            'budget.xlsx',
            'deck.key',
            'Report.pdf',
            'a2.jpg', // Image
            'a10.PNG',
            'b.png',
            'notes.md',
            'main.rs',
            'song.mp3',
            'backup.tar.gz', // Archive
        ]);
    });
});
