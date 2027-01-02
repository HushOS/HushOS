import { expect, test } from 'vitest';
import { partsHashed } from './signed-uploads';

/* A hash read for the wrong part would have an upload begin anew, or sign for bytes that aren't there. */
test('a state’s runs of hashes are read by the part each is of', () => {
    const hash = (fill: number) => Buffer.alloc(32, fill);
    const run = (...fills: number[]) => Buffer.concat(fills.map(hash)).toString('base64url');
    const hashes = partsHashed([
        { from: 1, hashes: run(250, 2) },
        { from: 7, hashes: run(7, 8, 9) },
    ]);
    expect([...hashes]).toEqual(
        [1, 2, 7, 8, 9].map((part) => [part, hash(part === 1 ? 250 : part).toString('base64url')]),
    );
});
