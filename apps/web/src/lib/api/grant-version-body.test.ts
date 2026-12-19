// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * A photo shared or linked without its location and camera details names the cleaned version the
 * grant is for (docs/editing-design.md, "As built: cleaned share copies"), and the server refuses
 * the grant unless that version is the file's current and only readable one. The version rides in
 * the path of a route of its own: a server from before has no such route and answers 404, so an
 * updated phone talking to it grants nothing. A field in the old routes' bodies would have been
 * dropped by that server's schema without an error, and the grant made to whatever was current,
 * a save with the location still in it included.
 */

const UUID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

type Route = ApiRoute & { hooks: { body?: unknown; params?: unknown } };

async function routes() {
    return (await loadApi()).routes as unknown as Route[];
}

/* Sends a request to a stand-in carrying only the route's own params and body schemas. */
function checker(route: Route, path: string) {
    let received: { params: unknown; body: unknown } | undefined;
    const app = new Elysia().post(
        path,
        { params: route.hooks.params as AnySchema, body: route.hooks.body as AnySchema },
        ({ params, body }) => {
            received = { params, body };
            return 'ok';
        },
    );
    return async (url: string, sent: unknown) => {
        received = undefined;
        const reply = await app.handle(
            new Request(`http://localhost${url}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(sent),
            }),
        );
        return { status: reply.status, received };
    };
}

const shareBody = {
    workspaceId: UUID(1),
    granteeUserId: UUID(2),
    role: 'viewer',
    keyEpoch: 3,
    shareEnvelope: 'A'.repeat(1675),
};
const linkBody = {
    workspaceId: UUID(1),
    linkId: UUID(2),
    token: 'A'.repeat(43),
    keyEpoch: 3,
    linkEnvelope: 'A'.repeat(96),
    linkSalt: 'A'.repeat(22),
    secretEnvelope: 'A'.repeat(139),
    hasPassword: false,
    expiresAt: null,
};

for (const [kind, body] of [
    ['shares', shareBody],
    ['links', linkBody],
] as const) {
    test(`a ${kind.slice(0, -1)} for one version has a route of its own, the version in its path`, async () => {
        const all = await routes();
        const path = `/api/drive/nodes/:id/versions/:versionId/${kind}`;
        const route = all.find((r) => r.method === 'POST' && r.path === path);
        expect(route, `POST ${path}`).toBeDefined();
        const send = checker(route!, '/n/:id/v/:versionId');
        const sent = await send(`/n/${UUID(5)}/v/${UUID(4)}`, body);
        expect(sent.status).toBe(200);
        expect(sent.received).toEqual({ params: { id: UUID(5), versionId: UUID(4) }, body });
        expect((await send(`/n/${UUID(5)}/v/not-an-id`, body)).status).not.toBe(200);
        // A family folder's record rides in it as on the plain route: dropped by the schema, every
        // family share of a cleaned photo would be refused.
        const record = {
            statement: 'A'.repeat(400),
            signature: 'A'.repeat(4498),
            granterMlDsaPublicKey: 'A'.repeat(2603),
        };
        const signed = await send(`/n/${UUID(5)}/v/${UUID(4)}`, { ...body, record });
        expect(signed.received).toMatchObject({ body: { record } });
    }, 60_000);
}

/*
 * Replace and delete's purge (the image editor's and a cleaned share's) deletes an earlier version
 * only while the version it saved is current, on a route of its own with that version in its path:
 * a server from before answers 404 and deletes nothing, where it would have dropped a body field
 * it didn't know and deleted under whatever version is current now.
 */
test('a delete held to the current version has a route of its own, that version in its path', async () => {
    const all = await routes();
    const path = '/api/drive/versions/:id/beneath/:currentId';
    const route = all.find((r) => r.method === 'DELETE' && r.path === path);
    expect(route, `DELETE ${path}`).toBeDefined();
    const send = checker(route!, '/v/:id/beneath/:currentId');
    const sent = await send(`/v/${UUID(5)}/beneath/${UUID(4)}`, { workspaceId: UUID(1) });
    expect(sent.status).toBe(200);
    expect(sent.received).toEqual({
        params: { id: UUID(5), currentId: UUID(4) },
        body: { workspaceId: UUID(1) },
    });
    expect(
        (await send(`/v/${UUID(5)}/beneath/not-an-id`, { workspaceId: UUID(1) })).status,
    ).not.toBe(200);
}, 60_000);

/*
 * A cleaned copy that wasn't shared after all is removed only while the version its maker saved is
 * its only one, on a route of its own too: the plain trash and purge of a server from before would
 * take what another member saved over it.
 */
test('a copy that wasn’t shared has a route of its own, the version it must still be in its path', async () => {
    const all = await routes();
    const path = '/api/drive/nodes/:id/while-only/:versionId';
    const route = all.find((r) => r.method === 'DELETE' && r.path === path);
    expect(route, `DELETE ${path}`).toBeDefined();
    const send = checker(route!, '/n/:id/while-only/:versionId');
    const body = { workspaceId: UUID(1), parentId: UUID(2), metadataVersion: 1 };
    const sent = await send(`/n/${UUID(5)}/while-only/${UUID(4)}`, body);
    expect(sent.status).toBe(200);
    expect(sent.received).toEqual({
        params: { id: UUID(5), versionId: UUID(4) },
        body,
    });
    expect((await send(`/n/${UUID(5)}/while-only/not-an-id`, body)).status).not.toBe(200);
    // Without where and as what it was made, one moved or renamed since would go.
    const bare = { workspaceId: UUID(1) };
    expect((await send(`/n/${UUID(5)}/while-only/${UUID(4)}`, bare)).status).not.toBe(200);
}, 60_000);

/*
 * A share and a link name the item's change number as the person saw it, on both of their routes. A
 * schema that drops it makes the server skip the check without a word, so each must carry it through,
 * and still take a body from a phone app that sends none (1.15.0 and before).
 */
test.each([
    ['/api/drive/nodes/:id/shares', shareBody],
    ['/api/drive/nodes/:id/versions/:versionId/shares', shareBody],
    ['/api/drive/nodes/:id/links', linkBody],
    ['/api/drive/nodes/:id/versions/:versionId/links', linkBody],
])(
    '%s takes the item’s change number, and a body without one',
    async (path, body) => {
        const route = (await routes()).find((r) => r.method === 'POST' && r.path === path);
        const send = checker(route!, path.replace('/api/drive', ''));
        const url = path
            .replace('/api/drive', '')
            .replace(':id', UUID(5))
            .replace(':versionId', UUID(4));
        for (const sent of [{ ...body, changeSeq: 12 }, body])
            expect(await send(url, sent)).toEqual({
                status: 200,
                received: { params: expect.anything(), body: sent },
            });
    },
    60_000,
);
