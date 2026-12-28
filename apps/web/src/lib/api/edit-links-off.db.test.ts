// @vitest-environment node
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';
import { folders, ownFamily, signedIn } from '@/test/drive-edge.server';

/*
 * Links that let people edit are not offered yet. A server that sets nothing answers their routes as any
 * route it doesn't have, and everything that says something of a link says what it said before there were
 * any: this test is written so that it passes on the server as it was then, too.
 */

let edge: Edge;
beforeAll(async () => {
    edge = await loadEdge({ DRIVE_EDIT_LINKS_ENABLED: '' });
});
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

const b64 = (bytes: Buffer) => bytes.toString('base64url');
const headers = { 'hushos-client': 'web/99.0.0' };

test('nothing sets them on by default, and their routes answer as routes that are not there', async () => {
    const { apiApp } = await import('@/lib/api.server');
    const paths = (apiApp.routes as unknown as { path: string }[]).map(({ path }) => path);
    expect(paths).toContain('/api/drive/links/open');
    expect(paths.filter((path) => /edit-links|link-writers/.test(path))).toEqual([]);

    const { cookie, workspaceId } = await signedIn(edge);
    const id = randomUUID();
    const ask = async (method: 'GET' | 'POST', path: string, body?: object) => {
        const { status, body: said } = await edge.call(method, path, body, {
            cookie,
            api: '/api/drive',
            headers: { ...headers, 'x-link-token': b64(randomBytes(32)) },
        });
        return { status, said };
    };
    const none = await ask('GET', '/no-such-route');
    expect(none.status).toBe(501);
    for (const [method, path, body] of [
        ['POST', '/edit-links/challenge'],
        ['POST', '/edit-links/visits', { sealed: 'x', signature: 'x' }],
        ['POST', `/nodes/${id}/edit-links`, { workspaceId }],
        ['POST', `/edit-links/${id}/generation`, { workspaceId }],
        ['POST', `/edit-links/${id}/view`, { workspaceId }],
        ['POST', `/edit-links/${id}/keep`, { workspaceId }],
        ['POST', `/edit-links/${id}/seal`, { workspaceId }],
        ['POST', '/link-writers', { workspaceId, nodeId: id, writers: [] }],
    ] as ['GET' | 'POST', string, object?][])
        expect(await ask(method, path, body), `${method} ${path}`).toEqual(none);
});

/* A link with no end date, as its owner's apps are served it. */
const LINK = {
    id: 'string',
    keyEpoch: 'number',
    secretEnvelope: 'string',
    hasPassword: 'boolean',
    kdfVersion: 'number',
    expiresAt: 'null',
    useCount: 'number',
    lastUsedAt: 'null',
    createdAt: 'string',
    noteEnvelope: 'null',
    sharedById: 'string',
    recordDigest: 'null',
    record: 'null',
};
/* The names of what an answer says, and of what type each is. */
const shape = (said: object) =>
    Object.fromEntries(
        Object.entries(said).map(([name, value]) => [name, value === null ? 'null' : typeof value]),
    );

test('what is said of a link is what was said of one before them', async () => {
    const who = await signedIn(edge);
    const { workspaceId, cookie } = who;
    const folder = await folders(workspaceId, who.userId);
    const { driveRepository: drive } = await import('@hushos/db');
    const token = b64(randomBytes(32));
    const made = await drive.createLink({
        id: randomUUID(),
        workspaceId,
        nodeId: folder.id,
        granterUserId: who.userId,
        tokenHash: createHash('sha256').update(token).digest(),
        keyEpoch: folder.keyEpoch,
        linkEnvelope: randomBytes(72),
        linkSalt: randomBytes(16),
        secretEnvelope: randomBytes(136),
        hasPassword: false,
        expiresAt: null,
    });
    if (made.status !== 'ok') throw new Error(made.status);
    const as = { cookie, api: '/api/drive', headers };
    const get = async (path: string, api = '/api/drive') => {
        const { status, body } = await edge.call('GET', path, undefined, { ...as, api });
        expect(status, path).toBe(200);
        return body;
    };

    expect(await get('/capabilities')).not.toHaveProperty('editLinks');
    const { links } = await get(`/nodes/${folder.id}/links?workspaceId=${workspaceId}`);
    expect(links).toHaveLength(1);
    expect(shape(links[0])).toEqual(LINK);
    // An app that says something of its space is heard as one that says nothing.
    const changed = await edge.call(
        'PATCH',
        `/links/${made.link.id}`,
        { workspaceId, keyEpoch: folder.keyEpoch, expiresAt: null, spaceLimit: '200000000' },
        as,
    );
    expect(changed.status).toBe(200);
    expect(shape(changed.body.link)).toEqual(LINK);
    const opened = await edge.call('GET', '/links/open', undefined, {
        ...as,
        headers: { ...headers, 'x-link-token': token },
    });
    expect(shape(opened.body.link)).toEqual({
        id: 'string',
        workspaceId: 'string',
        keyEpoch: 'number',
        hasPassword: 'boolean',
        kdfVersion: 'number',
        linkSalt: 'string',
        linkEnvelope: 'string',
        expiresAt: 'null',
    });
    const { links: counted } = await get(`/workspaces/${workspaceId}/grants`);
    expect(shape(counted[0])).toEqual({ nodeId: 'string', expiresAt: 'null' });

    const { driveLinks } = edge.schema;
    const family = await ownFamily(edge, who.userId);
    const inside = await folders(family.workspaceId, who.userId);
    await edge.db.insert(driveLinks).values({
        workspaceId: family.workspaceId,
        nodeId: inside.id,
        granterUserId: who.userId,
        sharedBy: who.userId,
        tokenHash: randomBytes(32),
        keyEpoch: inside.keyEpoch,
        linkEnvelope: randomBytes(72),
        linkSalt: randomBytes(16),
        secretEnvelope: randomBytes(136),
        record: randomBytes(200),
        recordSignature: randomBytes(3373),
        recordMlDsaKey: randomBytes(1952),
    });
    const { links: familys } = await get(`/groups/${family.groupId}/shares`, '/api');
    expect(shape(familys[0])).toEqual({
        id: 'string',
        workspaceId: 'string',
        nodeId: 'string',
        createdAt: 'string',
        expiresAt: 'null',
        hasPassword: 'boolean',
        sharedBy: 'object',
        recordDigest: 'string',
        record: 'object',
    });
});
