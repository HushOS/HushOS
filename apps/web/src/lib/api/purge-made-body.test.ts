// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * A save run's clean-up deletes forever only what is still what it made, and says what that is in
 * place of the ids (packages/drive/src/api.ts, purge-batch). A phone may meet a server from before
 * that. Beside the ids, the field would have been dropped there without a word and all of it
 * deleted; instead of them, that server refuses the request and deletes nothing. The same for an
 * item a key change set aside, deleted for not opening only while it is still set aside.
 */

const OTHER = '019a5c3e-0000-7000-8000-000000000002';
const ID = '00000000-0000-4000-8000-000000000001';
const made = [
    {
        id: ID,
        trashedAt: new Date().toISOString(),
        key: 'cd'.repeat(32),
        count: 3,
        digest: 'ab'.repeat(32),
    },
];

type Route = ApiRoute & { hooks: { body?: unknown } };

/* A stand-in carrying only the route's own body schema, and what it let through. */
async function bodyOf(path: string) {
    const routes = (await loadApi()).routes as unknown as Route[];
    const route = routes.find((r) => r.method === 'POST' && r.path === path);
    const app = new Elysia().post(
        '/',
        { body: route!.hooks.body as AnySchema },
        ({ body }) => body,
    );
    return async (sent: unknown) => {
        const reply = await app.handle(
            new Request('http://localhost/', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(sent),
            }),
        );
        return reply.ok ? await reply.json() : reply.status;
    };
}

test('a delete forever takes ids, or what was made of each, which is never dropped for plain ids', async () => {
    const send = await bodyOf('/api/drive/workspaces/:id/purge-batch');
    expect(await send({ nodeIds: [ID] })).toEqual({ nodeIds: [ID] });
    expect(await send({ made })).toEqual({ made });
    expect(await send({ nodeIds: [ID], made })).toMatchObject({ made });
    for (const wrong of [
        { ...made[0], count: 0 },
        { ...made[0], digest: 'ab' },
        { ...made[0], key: undefined },
        { ...made[0], trashedAt: undefined },
        { ...made[0], trashedAt: 'yesterday' },
    ])
        expect(await send({ made: [wrong] })).toBe(422);
    const frozen = [{ id: ID, changeSeq: 7 }];
    expect(await send({ frozen })).toEqual({ frozen });
    for (const wrong of [{ id: ID }, { id: ID, changeSeq: 0 }, { changeSeq: 7 }])
        expect(await send({ frozen: [wrong] })).toBe(422);
    // One at a time: a folder deleted would take what is in it along, though that was refused.
    expect(await send({ frozen: [...frozen, { id: OTHER, changeSeq: 7 }] })).toBe(422);
    // What every release before took, as restore still does: ids, or nothing happens.
    const before = await bodyOf('/api/drive/workspaces/:id/restore-batch');
    expect(await before({ made })).toBe(422);
    expect(await before({ frozen })).toBe(422);
}, 60_000);
