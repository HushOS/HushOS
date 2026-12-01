import { convertedName, MIME, type ConvertFormat } from './limits';
import { THUMBNAIL } from './protocol';

/*
 * The page's check on what the image worker hands back (docs/file-tools-design.md, "The page
 * trusts no worker"): two results an image, in the images' order, a thumbnail and then the image;
 * the thumbnail a WebP of at most `thumbnailMax` bytes (or none, empty); the image of the asked
 * type under its source's converted name, "(resized)" only when a longest side was asked for. A
 * worker taken over by a hostile file can't name a result after something else, save it as
 * another type, hand back more than one an image, or slip a large file in as a thumbnail. Pure.
 */

export class LedgerBroken extends Error {}

export type Expected =
    | { kind: 'thumbnail'; index: number }
    | { kind: 'image'; index: number; name: string; mime: string; resized: boolean };

export class ConvertLedger {
    private next = 0;

    constructor(
        private readonly names: readonly string[],
        private readonly format: ConvertFormat,
        private readonly resizing: boolean,
        private readonly thumbnailMax: number,
    ) {}

    /* What the next result must be, checked; throws LedgerBroken on anything else. */
    take(name: string, mime: string | null, size: number): Expected {
        const index = Math.floor(this.next / 2);
        if (index >= this.names.length) throw new LedgerBroken('More results than images.');
        const thumbnail = this.next % 2 === 0;
        this.next++;
        if (thumbnail) {
            if (name !== THUMBNAIL || mime !== 'image/webp' || size > this.thumbnailMax)
                throw new LedgerBroken('Not the thumbnail that comes first.');
            return { kind: 'thumbnail', index };
        }
        const source = this.names[index]!;
        const mimeWanted = MIME[this.format];
        if (mime !== mimeWanted) throw new LedgerBroken('Not the type asked for.');
        for (const resized of this.resizing ? [false, true] : [false])
            if (name === convertedName(source, this.format, resized))
                return { kind: 'image', index, name, mime: mimeWanted, resized };
        throw new LedgerBroken('Not the name its image gives it.');
    }

    /* Every image came, both of its results. */
    get complete() {
        return this.next === this.names.length * 2;
    }
}
