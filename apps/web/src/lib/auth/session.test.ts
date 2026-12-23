// @vitest-environment node
import { QueryClient } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { sessionHint } from './session';

/* Whether drawing a public page's header looks up whose session it is. */
const peek = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@hushos/auth/server', () => ({ peekSessionUser: peek, getSessionUser: vi.fn() }));
vi.mock('@hushos/auth/http', () => ({
    hasSessionCookie: () => true,
    readSessionToken: () => 'token',
}));
vi.mock('nitro/context', () => ({ useRequest: () => new Request('https://hushos.example/') }));

test('a link’s page says nothing to the server of who opens it', async () => {
    for (const path of ['/s/token', '/add/token', '/Add/token'])
        expect(await sessionHint(new QueryClient(), path), path).toBe(true);
    expect(peek).not.toHaveBeenCalled();
    // As any other page asks, and hears that the cookie opens nothing any more.
    expect(await sessionHint(new QueryClient(), '/pricing')).toBe(false);
    expect(peek).toHaveBeenCalledTimes(1);
});
