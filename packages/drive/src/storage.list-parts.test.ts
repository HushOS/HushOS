import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createObjectStore } from './storage';

/* The parts of a long upload come in pages. What a store says of where the next begins isn't always of use. */
let next: (marker: number) => string;
let asked: number;
const server = createServer((request, response) => {
    asked++;
    const marker = Number(new URL(request.url!, 'http://s').searchParams.get('part-number-marker'));
    const parts = [1, 2].map((at) => marker + at).filter((part) => part <= 5);
    const page = parts.map(
        (part) =>
            `<Part><PartNumber>${part}</PartNumber><ETag>"e"</ETag><Size>${part}</Size></Part>`,
    );
    const more = marker + 2 < 5 && asked < 20;
    const where = `<IsTruncated>${more}</IsTruncated>${more ? next(marker) : ''}`;
    response.end(`<ListPartsResult>${where}${page.join('')}</ListPartsResult>`);
});
beforeEach(async () => {
    asked = 0;
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});
afterEach(() => new Promise((done) => server.close(done)));

const list = () =>
    createObjectStore({
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        region: 'auto',
        bucket: 'bucket',
        accessKeyId: 'id',
        secretAccessKey: 'secret',
        forcePathStyle: true,
    }).listParts('key', 'id');
const says = (marker: number) => `<NextPartNumberMarker>${marker}</NextPartNumberMarker>`;

test.each([
    ['where the next page begins', (marker: number) => says(marker + 2)],
    ['only that there is more', () => ''],
])('a store that says %s: every part is listed once', async (_what, answer) => {
    next = answer;
    expect((await list())!.map(({ partNumber }) => partNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(asked).toBe(3);
});

test('one that sends us back to where we were is not asked for ever, and its list is no list', async () => {
    next = says;
    await expect(list()).rejects.toThrow('doesn’t go on');
    expect(asked).toBe(1);
});
