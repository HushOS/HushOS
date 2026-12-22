import { afterAll, expect, test, vi } from 'vitest';
import { CryptoError } from '@hushos/crypto';
import type * as Crypto from '@hushos/crypto';
import { createBrowserCryptoTransport } from './crypto-transport';

/*
 * The worker's errors reach the page as words alone, so what the page goes by has to be carried
 * beside them: that a family's member list was refused as the server served it, which withdraws the
 * family from this device, and not any other failure of the same check, which must not.
 */
const { handle } = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock('@hushos/crypto', async (actual) => ({
    ...(await actual<typeof Crypto>()),
    createCryptoSession: () => ({ handle, reset: () => {} }),
}));
afterAll(() => vi.unstubAllGlobals());

test('a member list refused as served says so on the page, and nothing else that fails does', async () => {
    const page = { onmessage: null as ((event: MessageEvent) => void) | null };
    const inside = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage: (data: unknown) => page.onmessage?.({ data } as MessageEvent),
    };
    vi.stubGlobal('self', inside);
    await import('./worker');
    const worker = Object.assign(page, {
        postMessage: (data: unknown) => inside.onmessage!({ data } as MessageEvent),
        terminate: () => {},
    });
    const transport = createBrowserCryptoTransport(() => worker as unknown as Worker);
    const failing = (error: Error) => {
        handle.mockRejectedValueOnce(error);
        return transport
            .request('groupAccept' as never, {} as never)
            .catch((failed: unknown) => failed);
    };
    const refused = Object.assign(new CryptoError('Not signed.'), { refusedChain: true });
    expect(await failing(refused)).toMatchObject({ message: 'Not signed.', refusedChain: true });
    for (const error of [new CryptoError('Open your identity first.'), new RangeError('memory')])
        expect(await failing(error)).not.toHaveProperty('refusedChain');
});
