// @vitest-environment node
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { OFFLINE_WORDS } from '@/lib/platform/network';
import { authApi } from './auth-api';

/*
 * A page in the server's place answers with a 200. After the last step of a sign-in, a new password or a
 * deletion, the server may have done it all the same, and only the auth client says so ("We couldn't tell
 * whether you were signed in"): the reply reaches it as it came. Fails if it is made a failure on the way,
 * which reads as "nothing happened, try again". What nobody reads that closely is no answer at all.
 */
const page = () =>
    new Response('<!doctype html><title>Sign in to Wi-Fi</title>', {
        headers: { 'content-type': 'text/html' },
    });
beforeEach(() => {
    vi.stubGlobal('window', { location: { origin: 'http://hushos.test' } });
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => page()),
    );
});
afterEach(() => vi.unstubAllGlobals());

test('a page after a last step reaches the auth client, which can’t tell', async () => {
    for (const call of [
        () => authApi.loginFinish({} as never),
        () => authApi.loginTwoStep({} as never),
        () => authApi.recoverFinish({} as never),
        () => authApi.securityFinish({} as never),
        () => authApi.deleteFinish({} as never),
        () => authApi.approvalStatus('id', 'token'),
        () => authApi.twoStepConfirmTotp('id', '123456'),
    ])
        expect(await call()).toContain('Sign in to Wi-Fi');
});

test('a page in the place of this account’s keys, or of a change to them, is no answer', async () => {
    for (const call of [
        () => authApi.identity(),
        () => authApi.identityHistory(),
        () => authApi.saveSettings({} as never),
    ])
        await expect(call()).rejects.toThrow(OFFLINE_WORDS);
});
