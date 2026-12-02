// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DriveNode } from '@hushos/drive/client';
import { describe, expect, it } from 'vitest';
import { editableImage } from './editable';
import { coordinatesText, mapAddress, readPhotoInfo, type PhotoInfo } from './photo-info';

/*
 * Photo details in Info against info.json, written by hand in make_info.py from the tags it puts into
 * each photo, and held by the core's twin (photo_info.rs) too. What a person would notice: a wrong
 * place or time, a place left unsaid, words that read as something else, or a large photo fetched
 * whole to show a line of text.
 */

const IMAGES = join(__dirname, '../../../../../e2e/fixtures/images');
type Said = Partial<PhotoInfo>;
type Point = { latitudeE6: number; longitudeE6: number };
const table = JSON.parse(readFileSync(join(IMAGES, 'info/info.json'), 'utf8')) as {
    files: { file: string; info: Said }[];
    blocks: { name: string; tiff: string; info: Said }[];
    walks: { name: string; file: string; info: Said }[];
    plans: {
        name: string;
        size: number;
        pieces: [at: number, hex: string][];
        reads: [at: number, length: number][] | null;
        info: Said;
    }[];
    kinds: { name: string; mime: string | null; photo: boolean }[];
    addresses: (Point & { text?: string; map: string | null })[];
};

/* A file in memory, saying what was read of it. */
function reading(bytes: Uint8Array) {
    const reads: [number, number][] = [];
    const reader = {
        size: bytes.length,
        read: async (offset: number, length: number) => {
            reads.push([offset, length]);
            return bytes.slice(offset, offset + length);
        },
    };
    return { reader, reads };
}

/* As the table has it: what the photo doesn't say left out. */
async function said(bytes: Uint8Array) {
    const info = await readPhotoInfo(reading(bytes).reader);
    return Object.fromEntries(
        Object.entries(info).filter(([, value]) => value !== null && value !== false),
    );
}

describe('what Info says of a photo (the core holds the same: photo_info.rs)', () => {
    it.each(table.files)('$file', async ({ file, info }) => {
        expect(await said(new Uint8Array(readFileSync(join(IMAGES, file))))).toEqual(info);
    });

    it.each(table.blocks)('$name', async ({ tiff, info }) => {
        const block = Buffer.from(tiff, 'hex');
        const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
        head.writeUInt16BE(block.length + 8, 4);
        const jpeg = Buffer.concat([head, Buffer.from('Exif\0\0'), block, Buffer.of(0xff, 0xd9)]);
        expect(await said(new Uint8Array(jpeg))).toEqual(info);
    });

    it.each(table.walks)('$name', async ({ file, info }) => {
        expect(await said(new Uint8Array(Buffer.from(file, 'hex')))).toEqual(info);
    });

    it.each(table.plans)('read by range: $name', async ({ size, pieces, reads: plan, info }) => {
        const bytes = new Uint8Array(size);
        for (const [at, hex] of pieces) bytes.set(Buffer.from(hex, 'hex'), at);
        const { reader, reads } = reading(bytes);
        const said = await readPhotoInfo(reader);
        expect(
            Object.fromEntries(
                Object.entries(said).filter(([, value]) => value !== null && value !== false),
            ),
        ).toEqual(info);
        if (plan) expect(reads).toEqual(plan);
        else
            expect(reads.reduce((sum, [, length]) => sum + length, 0)).toBeLessThanOrEqual(
                32 * 1024 * 1024,
            );
    });
});

describe('which files Info offers the section for', () => {
    it.each(table.kinds)('$name, $mime', ({ name, mime, photo }) => {
        const node = {
            kind: 'file',
            name,
            metadata: { mime },
            currentVersion: { objectStatus: 'ready' },
        };
        expect(editableImage(node as unknown as DriveNode)).toBe(photo);
    });
});

describe('the address a map opens at', () => {
    it.each(table.addresses)('$latitudeE6, $longitudeE6', ({ text, map, ...at }) => {
        expect(mapAddress(at)).toBe(map);
        if (text) expect(coordinatesText(at)).toBe(text);
    });

    it.each([Number.NaN, Infinity, 0.5])('none at %s', (latitudeE6) => {
        expect(mapAddress({ latitudeE6, longitudeE6: 0 })).toBeNull();
    });
});
