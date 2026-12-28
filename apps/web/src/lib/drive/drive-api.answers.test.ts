import { DriveApiError, type DriveApi } from '@hushos/drive/api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { driveApi } from '@/lib/drive/drive-api';
import { OFFLINE_WORDS } from '@/lib/platform/network';
import {
    CHUNK,
    fakeFile,
    harness,
    node,
    settle,
} from '../../../../../packages/drive/src/transfers.harness';

/*
 * A proxy, or a Wi-Fi network's sign-in, may answer in the server's place with a page and a 200.
 * What was asked is done only once the server says so. The app's own client, over a stand-in network.
 */
const PAGE = () =>
    new Response('<!doctype html><title>Sign in</title>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
    });
let network: () => Promise<Response>;
beforeEach(() => vi.stubGlobal('fetch', async () => network()));
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const ASKED: [string, () => Promise<unknown>][] = [
    ['a deletion', () => driveApi.purge('w', 'n')],
    ['a batch of deletions', () => driveApi.purgeBatch('w', ['n'])],
    ['a stopped link', () => driveApi.revokeLink('w', 'l')],
    ['a stopped share', () => driveApi.revokeShare('w', 's')],
];
describe.each([
    ['a page', PAGE],
    ['nothing', () => new Response(null)],
    [
        'a page in pieces',
        () =>
            new Response(
                new ReadableStream({
                    start(pieces) {
                        pieces.enqueue(new TextEncoder().encode('<!doctype html>'));
                        pieces.enqueue(new TextEncoder().encode('<title>Sign in</title>'));
                        pieces.close();
                    },
                }),
                {
                    headers: {
                        'content-type': 'text/html; charset=utf-8',
                        'transfer-encoding': 'chunked',
                    },
                },
            ),
    ],
    [
        'the beginning of an answer',
        () =>
            new Response(
                new ReadableStream({
                    start(pieces) {
                        pieces.enqueue(new TextEncoder().encode('{"status":'));
                        pieces.error(new TypeError('terminated'));
                    },
                }),
                { headers: { 'content-type': 'application/json' } },
            ),
    ],
] as const)('%s in the place of the server’s answer', (_kind, answer) => {
    test.each(ASKED)('leaves %s to be asked for again', async (_name, ask) => {
        network = async () => answer();
        const failed = await ask().catch((error: unknown) => error);
        expect(failed).toBeInstanceOf(DriveApiError);
        // Nothing under 500: callers take that for the server's own refusal, and let go of the work.
        expect(failed).toMatchObject({
            message: OFFLINE_WORDS,
            code: 'unavailable',
            status: 502,
            line: { unanswered: true },
        });
    });
});

test('a network that says it wants signing in to (511) is no answer either', async () => {
    network = async () => new Response('<title>Sign in</title>', { status: 511 });
    for (const [, ask] of ASKED)
        expect(await ask().catch((error: unknown) => error)).toMatchObject({
            line: { unanswered: true },
        });
});

/*
 * The upload engine on a Wi-Fi that wants signing in to, its last request sent by the app's client.
 * `reaches` is whether the server saw it.
 */
function uploading(reaches: boolean) {
    const wifi = { signedIn: false, pages: 0 };
    const h = harness({ answers: () => wifi.signedIn });
    const finish = h.api.completeUpload;
    h.api.completeUpload = (async (...args: Parameters<DriveApi['completeUpload']>) => {
        network = async () => {
            if (wifi.signedIn) return Response.json(await finish(...args));
            wifi.pages += 1;
            if (reaches) await finish(...args);
            return PAGE();
        };
        return driveApi.completeUpload(...args);
    }) as DriveApi['completeUpload'];
    return { h, wifi };
}
test.each([
    ['the server never saw', false],
    ['the server had taken', true],
])(
    'an upload’s end %s isn’t done on a page, and is finished once behind it',
    async (_name, reaches) => {
        vi.useFakeTimers();
        const { h, wifi } = uploading(reaches);
        const [id] = h.manager.enqueue([{ file: fakeFile(2 * CHUNK), parent: node('root', null) }]);
        await settle(30 * 60_000);
        expect(wifi.pages).toBeGreaterThan(0);
        expect(['done', 'failed']).not.toContain(h.item(id!).status);
        expect(h.published).toEqual([]);
        expect(h.journal.entries.size).toBe(1);

        wifi.signedIn = true;
        await settle(2 * 60_000);
        expect(h.item(id!).status).toBe('done');
        // Asked again it is the same upload's end, and one file.
        expect(h.server.uploads.size).toBe(1);
        expect(h.published).toEqual(['n']);
        expect(h.journal.entries.size).toBe(0);
    },
);
