// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * A photo shared or linked without its location and camera details names the cleaned version the
 * grant is for (docs/editing-design.md, "As built: cleaned share copies"), and the server refuses
 * the grant once another version is current. Elysia drops a field its schema doesn't name, and a
 * dropped version is not an error anywhere: the grant would go to whatever version is current, a
 * save made with the location still in it included. So each route's own body schema must carry
 * it through to the handler as sent.
 */

const UUID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

async function bodyOf(method: string, path: string) {
    const app = await loadApi();
    const route = (app.routes as unknown as (ApiRoute & { hooks: { body?: unknown } })[]).find(
        (r) => r.method === method && r.path === path,
    );
    let received: unknown;
    const check = new Elysia().post('/', { body: route!.hooks.body as AnySchema }, ({ body }) => {
        received = body;
        return 'ok';
    });
    const send = async (sent: unknown) => {
        received = undefined;
        const reply = await check.handle(
            new Request('http://localhost/', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(sent),
            }),
        );
        return { status: reply.status, received };
    };
    return send;
}

test('a share keeps the version it is for, and refuses one that isn’t an id', async () => {
    const send = await bodyOf('POST', '/api/drive/nodes/:id/shares');
    const body = {
        workspaceId: UUID(1),
        granteeUserId: UUID(2),
        role: 'viewer',
        keyEpoch: 3,
        shareEnvelope: 'A'.repeat(1675),
        expectedVersionId: UUID(4),
    };
    const sent = await send(body);
    expect(sent.status).toBe(200);
    expect(sent.received).toEqual(body);
    expect((await send({ ...body, expectedVersionId: 'not-an-id' })).status).not.toBe(200);
}, 60_000);

test('a link keeps the version it is for, and refuses one that isn’t an id', async () => {
    const send = await bodyOf('POST', '/api/drive/nodes/:id/links');
    const body = {
        workspaceId: UUID(1),
        linkId: UUID(2),
        token: 'A'.repeat(43),
        keyEpoch: 3,
        linkEnvelope: 'A'.repeat(96),
        linkSalt: 'A'.repeat(22),
        secretEnvelope: 'A'.repeat(139),
        hasPassword: false,
        expiresAt: null,
        expectedVersionId: UUID(4),
    };
    const sent = await send(body);
    expect(sent.status).toBe(200);
    expect(sent.received).toEqual(body);
    expect((await send({ ...body, expectedVersionId: 'not-an-id' })).status).not.toBe(200);
}, 60_000);
