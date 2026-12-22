// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * In a family, people on identity version 2 and version 3 sign and seal with keys of their own size
 * (docs/identity-v3-design.md 3), and every length is a form of its own: a route that keeps only the
 * old ones turns an upgraded member away before the domain reads a word of theirs. The lengths are
 * written out here, base64url as they come.
 */
type Route = ApiRoute & { hooks: { body?: unknown } };

const id = '00000000-0000-4000-8000-000000000001';
const text = (length: number) => 'A'.repeat(length);
const position = { rosterVersion: 1, rosterDigest: text(43) };

const [person2, person3] = [4498, 6255];
const [group2, group3] = [4412, 6170];
const [mlDsa2, mlDsa3] = [2603, 3456];
const seals = [6130, 8527, 7887, 6770];
const grants = [6087, 8484, 7844, 6727];

const signed = (person: number, group: number) => ({
    statement: text(400),
    signature: { ed25519: text(86), mlDsa: text(group) },
    signerSignature: text(person),
});
const seal = (length: number) => ({
    seals: [
        {
            groupKeyVersion: 1,
            holderUserId: id,
            holderKeyVersion: 1,
            ...position,
            envelope: text(length),
        },
    ],
});
const grant = (length: number) => ({
    grants: [
        {
            workspaceId: id,
            workspaceKeyVersion: 1,
            granteeUserId: id,
            granteeKeyVersion: 1,
            ...position,
            envelope: text(length),
        },
    ],
});
const roster = (person: number, group: number) => ({
    expectedRevision: 1,
    roster: signed(person, group),
});
const link = (signature: number, mlDsa: number) => ({
    workspaceId: id,
    linkId: id,
    token: text(43),
    keyEpoch: 3,
    linkEnvelope: text(96),
    linkSalt: text(22),
    secretEnvelope: text(139),
    hasPassword: false,
    expiresAt: null,
    record: {
        statement: text(400),
        signature: text(signature),
        granterMlDsaPublicKey: text(mlDsa),
    },
});

const cases: [method: string, path: string, taken: unknown[], refused: unknown[]][] = [
    ['PUT', '/groups/:id/key-seals', seals.map(seal), seals.map((length) => seal(length + 4))],
    [
        'POST',
        '/groups/:id/areas/:workspaceId/grants',
        grants.map(grant),
        grants.map((length) => grant(length + 4)),
    ],
    [
        'POST',
        '/groups/:id/rosters',
        [roster(person2, group2), roster(person3, group2), roster(person3, group3)],
        [roster(person3 + 4, group2), roster(person2, group3 + 4)],
    ],
    [
        'POST',
        '/groups/:id/invitations',
        [person2, person3].map((length) => ({
            email: 'new@hushos.test',
            roles: [],
            id,
            statement: text(400),
            signature: text(length),
        })),
        [
            {
                email: 'new@hushos.test',
                roles: [],
                id,
                statement: text(400),
                signature: text(person3 + 4),
            },
        ],
    ],
    [
        'POST',
        '/drive/nodes/:id/links',
        [link(person2, mlDsa2), link(person3, mlDsa3)],
        [link(person3 + 4, mlDsa3), link(person3, mlDsa3 + 4)],
    ],
];

test('every route a member signs or seals for takes each form, and nothing between them', async () => {
    const routes = (await loadApi()).routes as unknown as Route[];
    for (const [method, path, taken, refused] of cases) {
        const route = routes.find((r) => r.method === method && r.path === `/api${path}`);
        expect(route, `${method} ${path}`).toBeDefined();
        let received: unknown;
        const app = new Elysia().post('/', { body: route!.hooks.body as AnySchema }, ({ body }) => {
            received = body;
            return 'ok';
        });
        const send = (body: unknown) =>
            app.handle(
                new Request('http://localhost/', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                }),
            );
        for (const body of taken) {
            expect((await send(body)).status, path).toBe(200);
            // Whole: a schema that drops a field it doesn't know loses it without a word.
            expect(received).toEqual(body);
        }
        for (const body of refused) expect((await send(body)).status, path).not.toBe(200);
    }
}, 60_000);
