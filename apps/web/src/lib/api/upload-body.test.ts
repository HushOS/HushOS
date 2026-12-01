// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * An editor's save names its editing session and the session's version it amends
 * (docs/editing-design.md section 6). Elysia drops a field its schema doesn't name, and a
 * dropped session is not an error anywhere: every save would quietly become a new version again.
 * So the begin route's own body schema must carry both through to the handler as sent.
 */

const UUID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const seed = 'A'.repeat(22);

test('the begin route keeps an editing session and its amend, and refuses one that isn’t an id', async () => {
    const app = await loadApi();
    const route = (app.routes as unknown as (ApiRoute & { hooks: { body?: unknown } })[]).find(
        (r) => r.method === 'POST' && r.path === '/api/drive/uploads',
    );
    let received: unknown;
    const check = new Elysia().post('/', { body: route!.hooks.body as AnySchema }, ({ body }) => {
        received = body;
        return 'ok';
    });
    const node = {
        existing: true,
        id: UUID(1),
        keyEpoch: 3,
        expectedVersionId: UUID(2),
        expectedParentId: UUID(3),
        editSessionId: UUID(4),
        amends: UUID(2),
    };
    const send = (sent: unknown) =>
        check.handle(
            new Request('http://localhost/', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    workspaceId: UUID(5),
                    node: sent,
                    versionId: UUID(6),
                    versionIdSeed: seed,
                    objectId: UUID(7),
                    objectIdSeed: seed,
                    contentKeyEnvelope: 'A'.repeat(112),
                    versionSignature: 'A'.repeat(86),
                    contentNonce: seed,
                    contentSuite: 3,
                    chunkCount: 1,
                    ciphertextSize: '1048592',
                }),
            }),
        );
    const reply = await send(node);
    expect(reply.status).toBe(200);
    expect((received as { node: unknown }).node).toEqual(node);
    expect((await send({ ...node, amends: 'not-an-id' })).status).not.toBe(200);
    // The API app's first import compiles every route: slow on a cold run.
}, 60_000);
