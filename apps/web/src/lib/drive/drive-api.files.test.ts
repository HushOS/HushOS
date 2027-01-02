import { addressOf } from '@hushos/drive/file-address';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { driveApi, setActiveLink, setActiveReport, setEvidenceUrls } from '@/lib/drive/drive-api';

/*
 * Where a file is, as the server answers it, to one's own device, a link's visitor and an operator: through the app's
 * own client, over a stand-in network that says what was asked.
 */
let answer: object;
let asked: { path: string; body?: unknown }[] = [];
beforeEach(() => {
    asked = [];
    vi.stubGlobal('fetch', async (input: string | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname, search } = new URL(request.url);
        const body = await request.text();
        asked.push({ path: pathname + search, ...(body && { body: JSON.parse(body) as unknown }) });
        return Response.json(answer);
    });
});
afterEach(() => {
    setActiveLink(null);
    setActiveReport(null);
    vi.unstubAllGlobals();
});
const urlExpiresAt = '2099-01-01T00:00:00.000Z';
const pieces = [
    { url: 'https://store/1', from: '0', bytes: '8388624' },
    { url: 'https://store/2', from: '8388624', bytes: '100' },
];
const version = { id: 'v', ciphertextSize: '8388724' };
const mine = () => {};
const visitor = () => setActiveLink({ token: 'token', workspaceId: 'w' });
const operator = () => setActiveReport({ reportId: 'r', workspaceId: 'w' });

describe.each([
    [
        'one’s own',
        mine,
        '/api/drive/versions/v/url?workspaceId=w',
        '/api/drive/versions/urls',
        { workspaceId: 'w' },
    ],
    ['a link’s', visitor, '/api/drive/links/versions/v/url', '/api/drive/links/versions/urls', {}],
    [
        'a report’s',
        operator,
        '/api/admin/reports/r/versions/v/url',
        '/api/admin/reports/r/versions/urls',
        {},
    ],
])('%s file', (_, as, one, many, more) => {
    test('comes as the server has it stored, its list asked for only where it is wanted', async () => {
        as();
        answer = { pieces, hashes: 'list', urlExpiresAt, version };
        expect(await driveApi.downloadUrl('w', 'v', true)).toMatchObject({
            pieces,
            hashes: 'list',
        });
        answer = { url: 'https://store/whole', urlExpiresAt, version };
        expect(await driveApi.downloadUrl('w', 'v')).toMatchObject({ url: 'https://store/whole' });
        answer = {
            urls: [
                { versionId: 'v', pieces, hashesLeftOut: 'ask-alone' },
                { versionId: 'u', url: 'https://store/whole' },
                { versionId: 'later', somewhere: 'else' },
            ],
            urlExpiresAt,
        };
        const { urls } = await driveApi.downloadUrls('w', ['v', 'u', 'later'], true);
        expect(urls.map(({ versionId }) => versionId)).toEqual(['v', 'u']);
        expect(urls[0]).toMatchObject({ pieces, hashesLeftOut: 'ask-alone' });
        await driveApi.downloadUrls('w', ['v']);
        // Without a file that wants its list, the very requests there were before.
        expect(asked).toEqual([
            { path: `${one}${one.includes('?') ? '&' : '?'}hashes=1` },
            { path: one },
            { path: many, body: { ...more, versionIds: ['v', 'u', 'later'], hashes: true } },
            { path: many, body: { ...more, versionIds: ['v'] } },
        ]);
    });
    test('whose address this app doesn’t know says to update', async () => {
        as();
        answer = { somewhere: 'else', urlExpiresAt, version };
        await expect(driveApi.downloadUrl('w', 'v')).rejects.toThrow(
            'Update HushOS to open this file.',
        );
    });
});

test('the copy kept for a report is read as the one object it is, held to the file’s own list', async () => {
    operator();
    setEvidenceUrls({ v: 'https://evidence/v' }, urlExpiresAt);
    answer = { pieces, hashes: 'list', urlExpiresAt: 'then', version };
    const issued = await driveApi.downloadUrl('w', 'v', true);
    expect(issued).toMatchObject({
        pieces: [{ url: 'https://evidence/v', from: '0', bytes: version.ciphertextSize }],
        hashes: 'list',
        urlExpiresAt,
    });
    answer = { url: 'https://store/whole', urlExpiresAt: 'then', version };
    expect(await driveApi.downloadUrl('w', 'v')).toMatchObject({
        url: 'https://evidence/v',
        urlExpiresAt,
    });
});

test('a file that waits is listed whatever its address looks like, one of an unknown form with nothing to read', async () => {
    const waiting = [
        { id: 'one', url: 'https://store/whole' },
        { id: 'cut', pieces },
        { id: 'later', somewhere: 'else' },
    ];
    answer = { links: [], files: waiting, after: null };
    const { files } = await driveApi.waitingFiles();
    expect(files.map(({ id }) => id)).toEqual(['one', 'cut', 'later']);
    expect(files.map((file) => addressOf(file))).toEqual([
        { url: 'https://store/whole' },
        { pieces },
        { pieces: [] },
    ]);
});
