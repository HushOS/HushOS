import { expect, test } from 'vitest';
import { audienceDigest } from './drive';

/*
 * What a phone has to compute exactly as the server does, or every photo it sends is refused: these
 * go into its own tests too. Worked out apart from this code, with `printf ... | shasum -a 256`.
 */
const SAM = 'person:0b6f3a52-6f0f-4c0e-9a54-1f6a1d0c8e11';
const NORA = 'person:f2d1c7a0-3e55-4b8e-8a61-7f0f4f1b2c33';
const LINK = 'link:5a9e2d34-9d1c-4f77-b7c0-2f4e6a8b9c10';
const FAMILY = 'family:c0a8d1e2-7b36-4a95-8f0d-6e5b4c3d2a19';
test.each([
    ['nobody else', [], '2c581c943d2ce993ffbde3c650994ba34466b63937a40b0d8de10995a8042919'],
    ['one person', [SAM], '1387a3e703e7297b447d394532946b161a43280c96be1f36287e4f0bd0c7dc2c'],
    [
        'a family, two people and a link',
        [SAM, FAMILY, NORA, LINK],
        '5117a40abe89b77a4fa31929b8c3044f6ac36d2442d82533a7f9d2232ec2ca8e',
    ],
])('%s', (_who, audience, digest) => {
    expect(audienceDigest(audience).toString('hex')).toBe(digest);
    // In any order, and with somebody named twice, over two folders: the same people.
    expect(audienceDigest([...audience].reverse().concat(audience)).toString('hex')).toBe(digest);
});
