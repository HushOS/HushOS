import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { locationWork } from './location';

/*
 * "Leave out location" before a file is sent: with it on, nothing that has a location, or may have one
 * nobody read, may go as it is. On photos of the table the location reader is held to.
 */

const FIXTURES = join(__dirname, '../../../../../../e2e/fixtures/images');
const bytes = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
const work = (name: string, type: string, from: string, size?: number) => {
    const content = bytes(from);
    return locationWork({ name, type, size: size ?? content.length }, async () => content);
};

test('a photo with a place is written again without it, one with none stays as it is', async () => {
    expect(await work('a.jpg', 'image/jpeg', 'gps.jpg')).toBe('clean');
    expect(await work('a.webp', 'image/webp', 'edit/location/xmp-gps.webp')).toBe('clean');
    expect(await work('a.jpg', 'image/jpeg', 'edit/location/xmp-plain.jpg')).toBe('as-it-is');
    // Named and typed by nothing but its ending, as Windows does with an iPhone's photos.
    expect(await work('IMG_1.JPE', '', 'gps.jpg')).toBe('clean');
});

test('a place this device can’t take out waits for the person', async () => {
    const xmp = 'edit/location/xmp-gps.jpg';
    expect(await work('a.gif', 'image/gif', xmp)).toBe('ask');
    expect(await work('photo', 'image/avif', xmp)).toBe('ask');
});

test('what can’t be read for one is never taken to have none, nor read whole', async () => {
    const read = vi.fn(async () => new Uint8Array());
    for (const [name, type, size] of [
        ['a.mp4', 'video/mp4', 10],
        ['a.mov', '', 10],
        // A film under a photo's name: a photo's places aren't where a film has its own.
        ['a.jpg', 'video/mp4', 10],
        ['a.dng', '', 10],
        ['a.tif', 'image/tiff', 10],
        ['a.jpg', 'image/jpeg', 65 * 1024 * 1024],
    ] as const)
        expect(await locationWork({ name, type, size }, read), name).toBe('ask');
    expect(read).not.toHaveBeenCalled();
});

test('a file that is no photo goes as it is', async () => {
    const read = vi.fn(async () => bytes('gps.jpg'));
    for (const [name, type] of [
        ['a.pdf', 'application/pdf'],
        ['notes', ''],
        ['a.ts', 'video/mp2t'],
    ] as const)
        expect(await locationWork({ name, type, size: 10 }, read), name).toBe('as-it-is');
    expect(read).not.toHaveBeenCalled();
});
