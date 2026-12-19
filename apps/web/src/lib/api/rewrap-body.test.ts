// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * A move and a restore to the top folder write an envelope of the item's key, and name the epoch
 * of the key in it: the server refuses one of a key the item no longer has. Elysia drops a field
 * its schema doesn't name, and the check is skipped without it, so a dropped epoch is silent: the
 * old key's envelope would be written and the item lost. The routes' own body schemas must carry it
 * through, and still take a body from a phone app that sends none (1.15.0 and before).
 */

const UUID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const wrap = { parentKeyEpoch: 4, keyEnvelope: 'A'.repeat(96) };

async function through(path: string, sent: unknown) {
    const app = await loadApi();
    const route = (app.routes as unknown as (ApiRoute & { hooks: { body?: unknown } })[]).find(
        (r) => r.method === 'POST' && r.path === path,
    );
    let received: unknown;
    const check = new Elysia().post('/', { body: route!.hooks.body as AnySchema }, ({ body }) => {
        received = body;
        return 'ok';
    });
    const reply = await check.handle(
        new Request('http://localhost/', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(sent),
        }),
    );
    return { status: reply.status, received };
}

test.each([
    [
        'a move',
        '/api/drive/nodes/:id/parent',
        (epoch: object) => ({ workspaceId: UUID(1), parentId: UUID(2), ...wrap, ...epoch }),
    ],
    [
        'a restore to the top folder',
        '/api/drive/nodes/:id/restore',
        (epoch: object) => ({ workspaceId: UUID(1), toRoot: { ...wrap, ...epoch } }),
    ],
])(
    '%s reaches its handler with the epoch of the key it wraps, and without one from an older app',
    async (_what, path, body) => {
        for (const sent of [body({ keyEpoch: 3 }), body({})])
            expect(await through(path, sent)).toEqual({ status: 200, received: sent });
    },
    60_000,
);
