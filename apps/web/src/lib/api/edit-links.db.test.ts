// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { signLinkTicket } from '@hushos/crypto/link-writer';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type * as editLinkRows from '../../../../../packages/db/test/edit-link';
import type { scopedId as scopedIdOf } from '../../../../../packages/db/src/ids';
import { loadEdge, type Edge } from '@/test/auth-edge.server';
import { folders, signedIn } from '@/test/drive-edge.server';

/*
 * Links that let people edit, through the HTTP edge and its schemas: a field a schema doesn't name is
 * dropped without a word, and one it holds to the wrong length refuses everybody's link. What the
 * routes decide is tested in packages/db and packages/drive (edit-links.test.ts).
 */

let edge: Edge;
let rows: typeof editLinkRows;
let scopedId: typeof scopedIdOf;
beforeAll(async () => {
    edge = await loadEdge({ DRIVE_EDIT_LINKS_ENABLED: 'true' });
    rows = await import('../../../../../packages/db/test/edit-link');
    ({ scopedId } = await import('../../../../../packages/db/src/ids'));
});
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const headers = { 'hushos-client': 'web/99.0.0' };
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

async function myFiles() {
    const { userId, workspaceId, cookie } = await signedIn(edge);
    const folder = await folders(workspaceId, userId);
    // After the folders, which are signed in version 1.
    const maker = await rows.signsLinks(userId);
    const seed = b64(randomBytes(16));
    const linkId = scopedId('link', workspaceId, seed)!;
    const token = b64(randomBytes(32));
    const as = { cookie, api: '/api/drive', headers };
    const ok = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) => {
        const said = await edge.call(method, path, body, as);
        expect(said.status, `${method} ${path} ${JSON.stringify(said.body)}`).toBe(200);
        return said.body;
    };
    const visitor = (method: 'GET' | 'POST', path: string, body?: object) =>
        edge.call(method, path, body, {
            api: '/api/drive',
            headers: { ...headers, 'x-link-token': token },
        });
    const keysOf = (generation: number) => rows.hybridKeys(`${linkId}:${generation}`);
    /* What the maker's device sends for a generation of it. */
    const generation = async (number: number) => {
        const of = keysOf(number);
        const at = { workspaceId, nodeId: folder.id, linkId, keyEpoch: folder.keyEpoch };
        return {
            workspaceId,
            keyEpoch: folder.keyEpoch,
            signingPublicKey: b64(of.publicKeys.signingPublicKey),
            mlDsaPublicKey: b64(of.publicKeys.mlDsaPublicKey),
            word: b64(await rows.wordFor({ ...at, generation: number }, maker, of)),
            writerRecord: b64(randomBytes(136)),
            linkEnvelope: b64(randomBytes(72)),
            linkSalt: b64(randomBytes(16)),
            hasPassword: number > 1,
        };
    };
    const made = async () =>
        ok('POST', `/nodes/${folder.id}/edit-links`, {
            ...(await generation(1)),
            linkId,
            linkIdSeed: seed,
            token,
            expiresAt: inDays(30),
            spaceLimit: '200000000',
        });
    /* The page's answer to a question, with the keys of `number`. */
    const visit = async (number: number) => {
        const { status, body } = await visitor('POST', '/edit-links/challenge');
        expect(status).toBe(200);
        expect(body.generation).toBe(number);
        const signature = await signLinkTicket(
            keysOf(number).signer,
            { workspaceId, linkId, generation: number },
            new Uint8Array(Buffer.from(body.challenge, 'base64url')),
        );
        return visitor('POST', '/edit-links/visits', {
            sealed: body.sealed,
            signature: b64(signature),
        });
    };
    return { workspaceId, folder, linkId, token, ok, visitor, generation, made, visit };
}

test('its maker makes one, sees and changes it, and has it only show again', async () => {
    const f = await myFiles();
    expect(await f.ok('GET', '/capabilities')).toMatchObject({ editLinks: true });
    const first = await f.generation(1);
    const { link } = await f.made();
    expect(link).toMatchObject({
        id: f.linkId,
        secretEnvelope: null,
        generation: 1,
        edit: {
            writerRecord: expect.any(String),
            writerRecordKeyVersion: null,
            spaceLimit: '200000000',
        },
    });
    const listed = async () =>
        (await f.ok('GET', `/nodes/${f.folder.id}/links?workspaceId=${f.workspaceId}`)).links;
    expect(await listed()).toEqual([link]);

    const patch = { workspaceId: f.workspaceId, keyEpoch: f.folder.keyEpoch };
    const expiresAt = inDays(60);
    const { link: patched } = await f.ok('PATCH', `/links/${f.linkId}`, {
        ...patch,
        expiresAt,
        spaceLimit: '300000000',
    });
    expect(patched).toMatchObject({ expiresAt, edit: { spaceLimit: '300000000' } });

    const { link: again } = await f.ok('POST', `/edit-links/${f.linkId}/generation`, {
        ...(await f.generation(2)),
        from: 'editor',
        generation: 1,
    });
    expect(again).toMatchObject({ hasPassword: true, expiresAt, generation: 2 });

    // Whoever opens the item reads both generations' keys, and whose word each has.
    const { writers } = await f.ok('POST', '/link-writers', {
        workspaceId: f.workspaceId,
        nodeId: f.folder.id,
        writers: [1, 2].map((generation) => ({ linkId: f.linkId, generation })),
    });
    expect(writers).toMatchObject([
        {
            generation: 1,
            signingPublicKey: first.signingPublicKey,
            mlDsaPublicKey: first.mlDsaPublicKey,
            word: { keyEpoch: f.folder.keyEpoch, signature: expect.any(String) },
        },
        { generation: 2 },
    ]);

    const { link: shown } = await f.ok('POST', `/edit-links/${f.linkId}/view`, {
        workspaceId: f.workspaceId,
        generation: 2,
        keyEpoch: f.folder.keyEpoch,
        secretEnvelope: b64(randomBytes(136)),
    });
    expect(shown).not.toHaveProperty('edit');
    expect(await listed()).toEqual([shown]);
});

test('a page with its address learns that it edits, and gets a ticket for the present keys', async () => {
    const f = await myFiles();
    await f.made();
    const { status, body } = await f.visitor('GET', '/links/open');
    expect(status).toBe(200);
    expect(body.link.edit).toEqual({ generation: 1 });
    // Nothing of whose it is, or how its maker opens it again.
    expect(JSON.stringify(body)).not.toContain('writerRecord');
    const visit = await f.visit(1);
    expect(visit).toMatchObject({
        status: 200,
        body: { ticket: expect.any(String), endsAt: expect.any(String) },
    });
    await f.ok('POST', `/edit-links/${f.linkId}/generation`, {
        ...(await f.generation(2)),
        from: 'editor',
        generation: 1,
    });
    expect((await f.visit(2)).status).toBe(200);
});
