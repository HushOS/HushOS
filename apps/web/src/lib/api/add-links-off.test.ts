// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, expect, test, vi } from 'vitest';
import { loadApiModule } from '@/test/api-app';

/*
 * Links that let people add files are not offered yet. A server that sets nothing must answer their
 * routes as it answers any route it doesn't have, whoever asks and whatever they send.
 */

let handle: (request: Request) => Promise<Response>;
let paths: string[];
beforeAll(async () => {
    vi.stubEnv('DRIVE_ADD_LINKS_ENABLED', '');
    const { apiApp, handleApiRequest } = await loadApiModule();
    // From the edge on, where bodies are capped and some wait for a session.
    handle = handleApiRequest;
    paths = (apiApp.routes as unknown as { path: string }[]).map(({ path }) => path);
});

test('nothing sets them on by default, and they answer as routes that are not there', async () => {
    expect(paths).toContain('/api/drive/links/open');
    expect(paths.filter((path) => path.includes('add-links'))).toEqual([]);

    const headers = {
        'hushos-client': 'web/99.0.0',
        'content-type': 'application/json',
        origin: 'http://localhost:5173',
        'x-link-token': randomBytes(32).toString('base64url'),
    };
    const ask = async (method: string, path: string, body?: object) => {
        const response = await handle(
            new Request(`http://localhost:5173/api/drive${path}`, {
                method,
                headers,
                ...(body ? { body: JSON.stringify(body) } : {}),
            }),
        );
        return { status: response.status, body: await response.json() };
    };
    const id = randomUUID();
    const none = await ask('GET', '/no-such-route');
    expect(none.status).toBe(501);
    for (const [method, path, body] of [
        ['GET', '/add-links/open'],
        ['POST', '/add-links/visits', { pass: randomBytes(32).toString('base64url') }],
        ['POST', '/add-links/visits', { pass: 'not a pass' }],
        ['POST', '/add-links/files', {}],
        ['POST', `/add-links/files/${id}/parts`, {}],
        ['POST', `/add-links/files/${id}/complete`, {}],
        ['DELETE', `/add-links/files/${id}`, {}],
        ['POST', '/add-links/reports', {}],
        ['POST', `/add-links/${id}/undo`, { workspaceId: id }],
        ['GET', '/add-links/waiting'],
        ['GET', '/add-links/waiting/counts'],
        ['GET', '/add-links/mine'],
        ['GET', `/workspaces/${id}/add-links`],
        ['POST', `/add-links/${id}/keep`, { workspaceId: id }],
        ['POST', `/add-links/${id}/lost`, { workspaceId: id }],
        ['POST', '/add-links/waiting/close', { workspaceId: id }],
        ['POST', '/add-links/waiting/take-in', {}],
        ['DELETE', `/add-links/${id}/waiting/${id}`, { workspaceId: id }],
        ['POST', `/nodes/${id}/add-links`, {}],
        ['GET', `/nodes/${id}/add-links?workspaceId=${id}`],
        ['PATCH', `/add-links/${id}`, { workspaceId: id }],
        ['DELETE', `/add-links/${id}`, { workspaceId: id }],
    ] as [string, string, object?][])
        expect(await ask(method, path, body), `${method} ${path}`).toEqual(none);
});
