import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/* The JPEG of a fixture photo that says it was taken at `taken` ("2024:06:14 18:30:00"), by the camera's clock. */
export function photoTaken(file: string, taken: string) {
    const jpeg = readFileSync(fileURLToPath(new URL(`fixtures/photos/${file}`, import.meta.url)));
    // One EXIF segment: TIFF, big-endian; IFD0 with a pointer to the Exif IFD, which has DateTimeOriginal.
    const tiff = Buffer.alloc(64);
    tiff.write('MM\0*', 0, 'latin1');
    tiff.writeUInt32BE(8, 4);
    const entry = (at: number, tag: number, type: number, count: number, value: number) => {
        tiff.writeUInt16BE(1, at);
        tiff.writeUInt16BE(tag, at + 2);
        tiff.writeUInt16BE(type, at + 4);
        tiff.writeUInt32BE(count, at + 6);
        tiff.writeUInt32BE(value, at + 10);
    };
    entry(8, 0x8769, 4, 1, 26);
    entry(26, 0x9003, 2, 20, 44);
    tiff.write(`${taken}\0`, 44, 'latin1');
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const head = Buffer.alloc(4);
    head.writeUInt16BE(0xffe1, 0);
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
}
