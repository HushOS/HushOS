// @vitest-environment node
import { treaty } from '@elysia/eden';
import { expect, test } from 'vitest';
import type { Api } from '@/lib/api.server';
import { unwrap } from './api-client';
import { OFFLINE_WORDS } from './network';

/*
 * A proxy in front of a server of one's own, or a Wi-Fi network, may answer in its place with a page
 * and a 200. Read as the server's, this account's identity would be missing from it, and a person
 * would be shown a program's error.
 */
const answers = (body: string, type: string, status = 200) =>
    treaty<Api>('http://hushos.test', {
        fetcher: (async () =>
            new Response(body, { status, headers: { 'content-type': type } })) as never,
    }).api.auth.identity;

test('a page in the place of the server’s answer is no answer', async () => {
    const page = answers('<!doctype html><title>Sign in</title>', 'text/html; charset=utf-8');
    const failed = await unwrap(page.get()).catch((error: unknown) => error);
    expect(failed).toMatchObject({ message: OFFLINE_WORDS });
    // As a dropped connection: with a status, it would be taken for the server's refusal.
    expect(failed).not.toHaveProperty('status');
    await expect(
        unwrap(answers('{"identities":[]}', 'application/json').history.get()),
    ).resolves.toEqual({ identities: [] });
});

test('a network that says it wants signing in to (511) is no answer either', async () => {
    const page = answers('<title>Sign in</title>', 'text/html', 511);
    await expect(unwrap(page.get())).rejects.toMatchObject({ unanswered: true });
    // The server's own trouble is an answer.
    const trouble = answers('{"message":"No."}', 'application/json', 503);
    await expect(unwrap(trouble.get())).rejects.not.toHaveProperty('unanswered');
});
