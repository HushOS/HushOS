// @vitest-environment node
import { Elysia, type AnySchema } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * What a route's own schemas let through to its handler. Elysia drops a field a schema doesn't
 * name, and says nothing: a check that rests on that field is then skipped, and no other test
 * notices. A length a schema doesn't know turns the request away before the domain reads it.
 */

const UUID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const id = UUID(1);
const text = (length: number) => 'A'.repeat(length);

/*
 * Sends a body to a stand-in that carries only the route's own params and body schemas, and hands
 * back what its handler would have been given. Every parameter of the path is an id, or `params`.
 */
async function sender(method: string, path: string) {
    const route = ((await loadApi()).routes as unknown as ApiRoute[]).find(
        (r) => r.method === method && r.path === path,
    );
    expect(route, `${method} ${path}`).toBeDefined();
    const schemas = route!.hooks as { params?: AnySchema; body?: AnySchema };
    let received: { params: unknown; body: unknown } | undefined;
    const app = new Elysia().post(
        path,
        { params: schemas.params as AnySchema, body: schemas.body as AnySchema },
        ({ params, body }) => {
            received = { params, body };
            return 'ok';
        },
    );
    return async (body: unknown, params: Record<string, string> = {}) => {
        received = undefined;
        const at = path.replace(/:([A-Za-z]+)/g, (_, name: string) => params[name] ?? id);
        const reply = await app.handle(
            new Request(`http://localhost${at}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            }),
        );
        return { status: reply.status, ...(received as object | undefined) } as {
            status: number;
            params?: unknown;
            body?: unknown;
        };
    };
}

const shareBody = {
    workspaceId: UUID(1),
    granteeUserId: UUID(2),
    role: 'viewer',
    keyEpoch: 3,
    shareEnvelope: text(1675),
};
const linkBody = {
    workspaceId: UUID(1),
    linkId: UUID(2),
    token: text(43),
    keyEpoch: 3,
    linkEnvelope: text(96),
    linkSalt: text(22),
    secretEnvelope: text(139),
    hasPassword: false,
    expiresAt: null,
};

/*
 * A photo shared or linked without its location and camera details names the cleaned version the
 * grant is for (docs/editing-design.md, "As built: cleaned share copies"), and the server refuses
 * the grant unless that version is the file's current and only readable one. The version rides in
 * the path of a route of its own: a server from before has no such route and answers 404, so an
 * updated phone talking to it grants nothing. A field in the old routes' bodies would have been
 * dropped by that server's schema without an error, and the grant made to whatever was current,
 * a save with the location still in it included.
 */
test.each([
    ['share', 'shares', shareBody],
    ['link', 'links', linkBody],
])(
    'a %s for one version has a route of its own, the version in its path',
    async (_, kind, body) => {
        const send = await sender('POST', `/api/drive/nodes/:id/versions/:versionId/${kind}`);
        const params = { id: UUID(5), versionId: UUID(4) };
        expect(await send(body, params)).toEqual({ status: 200, params, body });
        expect((await send(body, { ...params, versionId: 'not-an-id' })).status).not.toBe(200);
        // A family folder's record rides in it as on the plain route: dropped by the schema, every
        // family share of a cleaned photo would be refused.
        const record = {
            statement: text(400),
            signature: text(4498),
            granterMlDsaPublicKey: text(2603),
        };
        expect(await send({ ...body, record }, params)).toMatchObject({ body: { record } });
    },
    // The API app's first import compiles every route: slow on a cold run.
    60_000,
);

/*
 * Replace and delete's purge (the image editor's and a cleaned share's) deletes an earlier version
 * only while the version it saved is current, on a route of its own with that version in its path:
 * a server from before answers 404 and deletes nothing, where it would have dropped a body field
 * it didn't know and deleted under whatever version is current now.
 */
test('a delete held to the current version has a route of its own, that version in its path', async () => {
    const send = await sender('DELETE', '/api/drive/versions/:id/beneath/:currentId');
    const params = { id: UUID(5), currentId: UUID(4) };
    const body = { workspaceId: UUID(1) };
    expect(await send(body, params)).toEqual({ status: 200, params, body });
    expect((await send(body, { ...params, currentId: 'not-an-id' })).status).not.toBe(200);
});

/* On the plain route it is a field: dropped, every delete would go through after someone else's save. */
test('the version delete keeps the version it must still be current, and refuses one that isn’t an id', async () => {
    const send = await sender('DELETE', '/api/drive/versions/:id');
    const body = { workspaceId: UUID(1), whileCurrent: UUID(2) };
    expect(await send(body)).toMatchObject({ status: 200, body });
    expect((await send({ ...body, whileCurrent: 'not-an-id' })).status).not.toBe(200);
    // Without it, as the versions dialog sends it.
    expect((await send({ workspaceId: UUID(1) })).status).toBe(200);
});

/*
 * A cleaned copy that wasn't shared after all is removed only while the version its maker saved is
 * its only one, on a route of its own too: the plain trash and purge of a server from before would
 * take what another member saved over it.
 */
test('a copy that wasn’t shared has a route of its own, the version it must still be in its path', async () => {
    const send = await sender('DELETE', '/api/drive/nodes/:id/while-only/:versionId');
    const params = { id: UUID(5), versionId: UUID(4) };
    const body = { workspaceId: UUID(1), parentId: UUID(2), metadataVersion: 1 };
    expect(await send(body, params)).toEqual({ status: 200, params, body });
    expect((await send(body, { ...params, versionId: 'not-an-id' })).status).not.toBe(200);
    // Without where and as what it was made, one moved or renamed since would go.
    expect((await send({ workspaceId: UUID(1) }, params)).status).not.toBe(200);
});

/*
 * A share and a link name the item's change number as the person saw it, on both of their routes,
 * and a body from a phone app that sends none (1.15.0 and before) is still taken.
 */
test.each([
    ['/api/drive/nodes/:id/shares', shareBody],
    ['/api/drive/nodes/:id/versions/:versionId/shares', shareBody],
    ['/api/drive/nodes/:id/links', linkBody],
    ['/api/drive/nodes/:id/versions/:versionId/links', linkBody],
])('%s takes the item’s change number, and a body without one', async (path, body) => {
    const send = await sender('POST', path);
    for (const sent of [{ ...body, changeSeq: 12 }, body])
        expect(await send(sent)).toMatchObject({ status: 200, body: sent });
    expect((await send(body)).body).toEqual(body);
});

/*
 * A move and a restore to the top folder write an envelope of the item's key, and name the epoch of
 * the key in it: the server refuses one of a key the item no longer has. Dropped, the old key's
 * envelope would be written and the item lost. Phone apps of 1.15.0 and before send none.
 */
const wrap = { parentKeyEpoch: 4, keyEnvelope: text(96) };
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
    async (_, path, body) => {
        const send = await sender('POST', path);
        for (const sent of [body({ keyEpoch: 3 }), body({})]) {
            const { status, body: got } = await send(sent);
            expect({ status, got }).toEqual({ status: 200, got: sent });
        }
    },
);

/* A begin of an upload, with what a test changes of it. */
const begin = (sent: object) => ({
    workspaceId: UUID(5),
    versionId: UUID(6),
    versionIdSeed: text(22),
    objectId: UUID(7),
    objectIdSeed: text(22),
    contentKeyEnvelope: text(112),
    versionSignature: text(86),
    contentNonce: text(22),
    contentSuite: 3,
    chunkCount: 1,
    ciphertextSize: '1048592',
    node: {
        existing: true,
        id: UUID(1),
        keyEpoch: 3,
        expectedVersionId: UUID(2),
        expectedParentId: UUID(3),
        editSessionId: UUID(4),
        amends: UUID(2),
    },
    ...sent,
});

/*
 * An editor's save names its editing session and the session's version it amends
 * (docs/editing-design.md section 6): dropped, every save would quietly become a new version again.
 */
test('the begin route keeps an editing session and its amend, and refuses one that isn’t an id', async () => {
    const send = await sender('POST', '/api/drive/uploads');
    const { node } = begin({});
    expect(await send(begin({}))).toMatchObject({ status: 200, body: { node } });
    expect((await send(begin({ node: { ...node, amends: 'not-an-id' } }))).status).not.toBe(200);
});

/*
 * A move between drives names its source as its listing had it: dropped by the schema, a file
 * renamed or moved since would be deleted from its new place. Released phones send none.
 */
test('the begin route keeps the change a move’s source was listed at, and takes a move without one', async () => {
    const send = await sender('POST', '/api/drive/uploads');
    const source = { workspaceId: UUID(8), nodeId: UUID(1), versionId: UUID(2) };
    const given = async (moveOf: object) =>
        ((await send(begin({ moveOf }))).body as { moveOf?: unknown } | undefined)?.moveOf;
    expect(await given({ ...source, changeSeq: 41 })).toEqual({ ...source, changeSeq: 41 });
    expect(await given({ ...source, changeSeq: 'latest' })).toBeUndefined();
    expect(await given(source)).toEqual(source);
});

/*
 * A save run's clean-up deletes forever only what is still what it made, and says what that is in
 * place of the ids (packages/drive/src/api.ts, purge-batch). A phone may meet a server from before
 * that. Beside the ids, the field would have been dropped there without a word and all of it
 * deleted; instead of them, that server refuses the request and deletes nothing. The same for an
 * item a key change set aside, deleted for not opening only while it is still set aside.
 */
test('a delete forever takes ids, or what was made of each, which is never dropped for plain ids', async () => {
    const purge = await sender('POST', '/api/drive/workspaces/:id/purge-batch');
    const made = [
        {
            id,
            trashedAt: new Date().toISOString(),
            key: 'cd'.repeat(32),
            count: 3,
            digest: 'ab'.repeat(32),
        },
    ];
    expect((await purge({ nodeIds: [id] })).body).toEqual({ nodeIds: [id] });
    expect((await purge({ made })).body).toEqual({ made });
    expect((await purge({ nodeIds: [id], made })).body).toMatchObject({ made });
    for (const wrong of [
        { count: 0 },
        { digest: 'ab' },
        { key: undefined },
        { trashedAt: undefined },
        { trashedAt: 'yesterday' },
    ])
        expect([wrong, (await purge({ made: [{ ...made[0], ...wrong }] })).status]).toEqual([
            wrong,
            422,
        ]);
    const frozen = [{ id, changeSeq: 7 }];
    expect((await purge({ frozen })).body).toEqual({ frozen });
    for (const wrong of [{ id }, { id, changeSeq: 0 }, { changeSeq: 7 }])
        expect([wrong, (await purge({ frozen: [wrong] })).status]).toEqual([wrong, 422]);
    // One at a time: a folder deleted would take what is in it along, though that was refused.
    expect((await purge({ frozen: [...frozen, { id: UUID(2), changeSeq: 7 }] })).status).toBe(422);
    // What every release before took, as restore still does: ids, or nothing happens.
    const restore = await sender('POST', '/api/drive/workspaces/:id/restore-batch');
    expect((await restore({ made })).status).toBe(422);
    expect((await restore({ frozen })).status).toBe(422);
});

/*
 * People on identity version 2 and version 3 sign and seal with keys of their own size, and every
 * length is a form of its own (docs/identity-v3-design.md 3): a route that keeps only the old ones
 * turns an upgraded member away. The lengths are written out here, base64url as they come. A
 * share's envelope has one for each pair of versions, a report's key one for each version its
 * operator may be on.
 */
const shares = [6087, 8484, 7844, 6727];
const reports = [1632, 2272];
const keys = (length: number) => [{ operatorUserId: id, keyEnvelope: text(length) }];
test.each<[string, string, number[], (length: number) => object]>([
    [
        'POST',
        '/api/drive/nodes/:id/shares',
        shares,
        (length) => ({ ...shareBody, shareEnvelope: text(length) }),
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
        (length) => ({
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
                        shares: [
                            { id, shareEnvelope: text(length), prevShareEnvelope: text(length) },
                        ],
                        links: [],
                        unsealableLinks: [],
                    },
                },
            ],
        }),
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
            keys: keys(length),
        }),
    ],
    ['POST', '/api/admin/reports/:id/keys', reports, (length) => ({ keys: keys(length) })],
])('%s %s takes every form, and none a byte off', async (method, path, sizes, of) => {
    const send = await sender(method, path);
    for (const length of sizes)
        expect([length, (await send(of(length))).status]).toEqual([length, 200]);
    for (const length of sizes)
        expect([length, (await send(of(length + 1))).status]).toEqual([length, 422]);
});

const [person2, person3] = [4498, 6255];
const [group2, group3] = [4412, 6170];
const [mlDsa2, mlDsa3] = [2603, 3456];
const position = { rosterVersion: 1, rosterDigest: text(43) };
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
    roster: {
        statement: text(400),
        signature: { ed25519: text(86), mlDsa: text(group) },
        signerSignature: text(person),
    },
});
const invitation = (length: number) => ({
    email: 'new@hushos.test',
    roles: [],
    id,
    statement: text(400),
    signature: text(length),
});
const link = (signature: number, mlDsa: number) => ({
    ...linkBody,
    record: {
        statement: text(400),
        signature: text(signature),
        granterMlDsaPublicKey: text(mlDsa),
    },
});
const seals = [6130, 8527, 7887, 6770];
test.each<[string, string, taken: unknown[], refused: unknown[]]>([
    ['PUT', '/api/groups/:id/key-seals', seals.map(seal), seals.map((length) => seal(length + 4))],
    [
        'POST',
        '/api/groups/:id/areas/:workspaceId/grants',
        shares.map(grant),
        shares.map((length) => grant(length + 4)),
    ],
    [
        'POST',
        '/api/groups/:id/rosters',
        [roster(person2, group2), roster(person3, group2), roster(person3, group3)],
        [roster(person3 + 4, group2), roster(person2, group3 + 4)],
    ],
    [
        'POST',
        '/api/groups/:id/invitations',
        [invitation(person2), invitation(person3)],
        [invitation(person3 + 4)],
    ],
    [
        'POST',
        '/api/drive/nodes/:id/links',
        [link(person2, mlDsa2), link(person3, mlDsa3)],
        [link(person3 + 4, mlDsa3), link(person3, mlDsa3 + 4)],
    ],
])(
    '%s %s takes what a member signs or seals in each form, whole, and nothing between them',
    async (method, path, taken, refused) => {
        const send = await sender(method, path);
        for (const body of taken) {
            const reply = await send(body);
            expect(reply.status).toBe(200);
            expect(reply.body).toEqual(body);
        }
        for (const body of refused) expect((await send(body)).status).not.toBe(200);
    },
);
