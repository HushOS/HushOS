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

/* A begin as the route's own body schema lets it through: the reply, and what a handler would get. */
async function beginRoute() {
    const app = await loadApi();
    const route = (app.routes as unknown as (ApiRoute & { hooks: { body?: unknown } })[]).find(
        (r) => r.method === 'POST' && r.path === '/api/drive/uploads',
    );
    let received: unknown;
    const check = new Elysia().post('/', { body: route!.hooks.body as AnySchema }, ({ body }) => {
        received = body;
        return 'ok';
    });
    return async (sent: { node?: unknown; moveOf?: unknown }) => {
        received = undefined;
        const reply = await check.handle(
            new Request('http://localhost/', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    workspaceId: UUID(5),
                    node,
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
                    ...sent,
                }),
            }),
        );
        return { status: reply.status, body: received as Required<typeof sent> | undefined };
    };
}
const node = {
    existing: true,
    id: UUID(1),
    keyEpoch: 3,
    expectedVersionId: UUID(2),
    expectedParentId: UUID(3),
    editSessionId: UUID(4),
    amends: UUID(2),
};

test('the begin route keeps an editing session and its amend, and refuses one that isn’t an id', async () => {
    const send = await beginRoute();
    const reply = await send({ node });
    expect(reply.status).toBe(200);
    expect(reply.body!.node).toEqual(node);
    expect((await send({ node: { ...node, amends: 'not-an-id' } })).status).not.toBe(200);
    // The API app's first import compiles every route: slow on a cold run.
}, 60_000);

/*
 * A move between drives names its source as its listing had it: dropped by the schema, a file
 * renamed or moved since would be deleted from its new place. Released phones send none.
 */
test('the begin route keeps the change a move’s source was listed at, and takes a move without one', async () => {
    const send = await beginRoute();
    const moveOf = { workspaceId: UUID(8), nodeId: UUID(1), versionId: UUID(2) };
    expect((await send({ moveOf: { ...moveOf, changeSeq: 41 } })).body!.moveOf).toEqual({
        ...moveOf,
        changeSeq: 41,
    });
    expect((await send({ moveOf: { ...moveOf, changeSeq: 'latest' } })).status).not.toBe(200);
    expect((await send({ moveOf })).body!.moveOf).toEqual(moveOf);
}, 60_000);

/*
 * Replace and delete the original names the version it saved with each delete of an earlier one
 * (docs/editing-design.md, "As built: image editor"): dropped by the schema, every delete would go
 * through after someone else's save, clearing history under their version.
 */
test('the version delete keeps the version it must still be current, and refuses one that isn’t an id', async () => {
    const app = await loadApi();
    const route = (app.routes as unknown as (ApiRoute & { hooks: { body?: unknown } })[]).find(
        (r) => r.method === 'DELETE' && r.path === '/api/drive/versions/:id',
    );
    let received: unknown;
    const check = new Elysia().post('/', { body: route!.hooks.body as AnySchema }, ({ body }) => {
        received = body;
        return 'ok';
    });
    const send = (sent: unknown) =>
        check.handle(
            new Request('http://localhost/', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(sent),
            }),
        );
    const body = { workspaceId: UUID(1), whileCurrent: UUID(2) };
    expect((await send(body)).status).toBe(200);
    expect(received).toEqual(body);
    expect((await send({ ...body, whileCurrent: 'not-an-id' })).status).not.toBe(200);
    // Without it, as the versions dialog sends it.
    expect((await send({ workspaceId: UUID(1) })).status).toBe(200);
}, 60_000);
