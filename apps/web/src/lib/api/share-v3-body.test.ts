// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * A share's envelope has one length for each pair of identity versions, and a report's key one for
 * each version its operator may be on (docs/identity-v3-design.md 3). A route that lacks one turns
 * the request away as malformed before the domain reads it. The lengths are written out here,
 * base64url as they come.
 */
type Route = ApiRoute & { hooks: { body?: unknown } };

const id = '00000000-0000-4000-8000-000000000001';
const text = (length: number) => 'A'.repeat(length);
const shares = [6087, 8484, 7844, 6727];
const reports = [1632, 2272];

const rotated = (shareEnvelope: string, prevShareEnvelope: string) => ({
    workspaceId: id,
    nodes: [
        {
            id,
            changeSeq: 1,
            parentKeyEpoch: 1,
            keyEnvelope: text(96),
            rotated: {
                metadataEnvelope: text(400),
                metadataSignature: text(86),
                versions: [],
                shares: [{ id, shareEnvelope, prevShareEnvelope }],
                links: [],
                unsealableLinks: [],
            },
        },
    ],
});
const bodies: [string, string, number[], (length: number) => object][] = [
    [
        'POST',
        '/api/drive/nodes/:id/shares',
        shares,
        (length) => ({
            workspaceId: id,
            granteeUserId: id,
            role: 'viewer',
            keyEpoch: 1,
            shareEnvelope: text(length),
        }),
    ],
    [
        'PUT',
        '/api/drive/shares/:id/envelope',
        shares,
        (length) => ({ workspaceId: id, keyEpoch: 1, shareEnvelope: text(length) }),
    ],
    [
        'POST',
        '/api/drive/nodes/:id/rotation/nodes',
        shares,
        (length) => rotated(text(length), text(length)),
    ],
    [
        'POST',
        '/api/drive/reports',
        reports,
        (length) => ({
            id,
            workspaceId: id,
            nodeId: id,
            keyEpoch: 1,
            category: 'other',
            reason: 'Looks wrong.',
            via: { share: true },
            reporterEmail: null,
            keys: [{ operatorUserId: id, keyEnvelope: text(length) }],
        }),
    ],
    [
        'POST',
        '/api/admin/reports/:id/keys',
        reports,
        (length) => ({ keys: [{ operatorUserId: id, keyEnvelope: text(length) }] }),
    ],
];

test.each(bodies)(
    '%s %s takes every form, and none a byte off',
    async (method, path, sizes, of) => {
        const app = await loadApi();
        const route = (app.routes as unknown as Route[]).find(
            (r) => r.method === method && r.path === path,
        );
        const check = new Elysia().post('/', { body: route!.hooks.body as AnySchema }, () => 'ok');
        const send = async (length: number) =>
            (
                await check.handle(
                    new Request('http://localhost/', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(of(length)),
                    }),
                )
            ).status;
        for (const length of sizes) expect([length, await send(length)]).toEqual([length, 200]);
        for (const length of sizes) expect([length, await send(length + 1)]).toEqual([length, 422]);
    },
);
