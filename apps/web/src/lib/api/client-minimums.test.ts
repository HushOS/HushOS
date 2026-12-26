// @vitest-environment node
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * A server that asks for 2.0.0: what an older app is still served of the account's routes. The whole
 * route table is held to the two lists below, so a new route has to be put on one of them.
 */

let routes: ApiRoute[] = [];
let handle: (request: Request) => Promise<Response>;

beforeAll(async () => {
    vi.stubEnv('DRIVE_CLIENT_MINIMUMS', 'web/2.0.0,ios/2.0.0,android/2.0.0');
    const apiApp = await loadApi();
    routes = apiApp.routes as unknown as ApiRoute[];
    handle = (request) => apiApp.handle(request);
});

/*
 * They hand out or take keys: this account's, or a contact's. The settings are among them: they hold the
 * contacts' keys as each device last saw them, moved on by the devices that are up to date.
 * Or they say whether a sign-in would work, which one of these would refuse.
 */
const ASKS = new Set([
    'POST /auth/setup',
    'POST /auth/register/email',
    'POST /auth/register/code',
    'POST /auth/register/verify',
    'POST /auth/register/start',
    'POST /auth/register/finish',
    'POST /auth/login/start',
    'POST /auth/login/finish',
    'POST /auth/login/two-step',
    'POST /auth/two-step/check',
    'POST /auth/recover/email',
    'POST /auth/recover/start',
    'POST /auth/recover/finish',
    'POST /auth/security/start',
    'POST /auth/security/finish',
    'GET /auth/identity',
    'POST /auth/identity/upgrade',
    'POST /auth/identity/upgrade/v3',
    'POST /auth/identity/succession',
    'POST /auth/identity/succession/consent',
    'GET /auth/identity/history',
    'GET /auth/contacts/:userId/succession',
    'POST /auth/contacts/lookup',
    'GET /auth/settings',
]);

/*
 * Served to an app of any age: nobody may be signed out by being too old, and somebody whose only signed-in
 * device is an old phone still signs it out, removes a lost one, approves a sign-in elsewhere, or deletes
 * the account.
 *
 * Saving the settings is here though reading them asks: every app reads them right before it saves, so an old
 * one gets no further than that, and only a save whose read was still answered lands. It goes over the very
 * version it read, or not at all. The recovery key is the account's own key under the recovery phrase, which is
 * the same whichever keys the identity has. No other one answers with a key somebody is known by.
 */
const SERVES = new Set([
    'GET /auth/setup',
    'GET /auth/register',
    'GET /auth/recover',
    'POST /auth/delete/start',
    'POST /auth/delete/finish',
    'GET /auth/two-step',
    'POST /auth/two-step/reauth',
    'POST /auth/two-step/challenge',
    'POST /auth/two-step/totp',
    'POST /auth/two-step/totp/:id/confirm',
    'POST /auth/two-step/keys/options',
    'POST /auth/two-step/keys',
    'PUT /auth/two-step/default',
    'PUT /auth/two-step/methods/:id',
    'DELETE /auth/two-step/methods/:id',
    'POST /auth/two-step/backup-codes',
    'POST /auth/two-step/device',
    'POST /auth/two-step/device/:id/confirm',
    'POST /auth/approvals',
    'GET /auth/approvals',
    'GET /auth/approvals/:id',
    'POST /auth/approvals/:id/reveal',
    'POST /auth/approvals/:id/open',
    'POST /auth/approvals/:id/approve',
    'POST /auth/approvals/:id/deny',
    'GET /auth/security-events',
    'GET /auth/storage',
    'GET /auth/recovery-key',
    'POST /auth/recovery-key',
    'POST /auth/recovery-key/confirm',
    'PUT /auth/settings-key',
    'PUT /auth/settings',
    'GET /auth/session',
    'POST /auth/session/forget',
    'GET /auth/devices',
    'POST /auth/devices',
    'POST /auth/devices/reauth',
    'DELETE /auth/devices/others',
    'PUT /auth/devices/:id',
    'DELETE /auth/devices/:id',
    'POST /auth/profile',
    'POST /auth/logout',
]);

const path = (route: ApiRoute) => route.path.replace(/^\/api/, '');
const key = (route: ApiRoute) => `${route.method} ${path(route)}`;
const account = () =>
    routes.filter((route) => route.method !== 'OPTIONS' && path(route).startsWith('/auth/'));
const asks = (route: ApiRoute) =>
    ((route.hooks?.['~deriveEntries'] ?? []) as Array<{ name?: string }>).some(
        (entry) => entry.name === 'servedClient',
    );

const contacts = (client?: string) =>
    handle(
        new Request(
            'http://localhost/api/auth/contacts/00000000-0000-4000-8000-000000000000/succession?from=1',
            { headers: client ? { 'HushOS-Client': client } : {} },
        ),
    );

describe('an app below the server’s minimum', () => {
    test('is refused by every account route that hands out or takes keys, and by no other', () => {
        const there = account().map(key).sort();
        expect([...ASKS, ...SERVES].sort()).toEqual(there);
        expect(account().filter(asks).map(key).sort()).toEqual([...ASKS].sort());
    });

    test('is told to update, in the words a phone shows as they come', async () => {
        for (const [client, words] of [
            ['ios/1.16.0', 'Update HushOS to keep using it.'],
            [
                'android/1.16.0',
                'Update HushOS to keep using it. On Android 10, use HushOS in your browser instead.',
            ],
            ['web/1.16.0', 'Reload the page to update HushOS.'],
            // From before apps named themselves.
            [undefined, 'Update HushOS to keep using it.'],
        ] as const) {
            const response = await contacts(client);
            expect(response.status, client).toBe(426);
            expect(await response.json()).toEqual({ message: words, code: 'unsupported' });
        }
    });

    test('is only the one below it', async () => {
        // Past the version, the session is looked for, which this test has no database for.
        for (const client of ['ios/2.0.0', 'android/2.1.0', 'web/2.0.0'])
            expect((await contacts(client)).status, client).not.toBe(426);
    });

    /* A server nobody configured: a request that names no client is served, as before the setting. */
    test('is nobody where the server names no minimum', async () => {
        const { requireCurrentClient } = await import('./shared.server');
        const unnamed = new Request('http://localhost/api/auth/contacts/lookup');
        expect(() => requireCurrentClient(unnamed, new Map())).not.toThrow();
        expect(() => requireCurrentClient(unnamed, new Map([['ios', '2.0.0']]))).toThrow(
            'Update HushOS to keep using it.',
        );
    });
});
