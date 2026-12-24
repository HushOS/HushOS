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
        });
    });
});

/* The upload engine, its last request sent by the app's client. `reaches` is whether the server saw it. */
function uploading(reaches: boolean) {
    const h = harness();
    const finish = h.api.completeUpload;
    let pages = 1;
    h.api.completeUpload = (async (...args: Parameters<DriveApi['completeUpload']>) => {
        network = async () => {
            if (!pages) return Response.json(await finish(...args));
            pages -= 1;
            if (reaches) await finish(...args);
            return PAGE();
        };
        return driveApi.completeUpload(...args);
    }) as DriveApi['completeUpload'];
    return h;
}
test.each([
    ['the server never saw', false],
    ['the server had taken', true],
])(
    'an upload’s end %s isn’t done on a page, and Retry finishes it once',
    async (_name, reaches) => {
        vi.useFakeTimers();
        const h = uploading(reaches);
        const [id] = h.manager.enqueue([{ file: fakeFile(2 * CHUNK), parent: node('root', null) }]);
        await settle(2_000);
        expect(h.item(id!)).toMatchObject({ status: 'failed', error: OFFLINE_WORDS });
        expect(h.published).toEqual([]);
        expect(h.journal.entries.size).toBe(1);

        await h.manager.retry(id!);
        await settle(2_000);
        expect(h.item(id!).status).toBe('done');
        expect(h.server.completed).toEqual([{ id: 'up-1', parts: [1, 2] }]);
        expect(h.journal.entries.size).toBe(0);
    },
);
