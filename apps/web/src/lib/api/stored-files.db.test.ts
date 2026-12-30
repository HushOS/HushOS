import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as driveFixtures from '../../../../../packages/drive/test/fixtures';
import { loadEdge, type Edge } from '@/test/auth-edge.server';
import { signedIn } from '@/test/drive-edge.server';

/*
 * What every answer says of a stored file in the suites the released apps read (1 to 3), over HTTP and as the very
 * text: those apps can't be changed any more, so nothing may be added, left out or moved. The values that differ
 * between runs are replaced by what they are.
 */
vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        presignGet: async (_key: string, ttl: number) => `https://store.test/get?for=${ttl}`,
    }),
}));

let edge: Edge;
let helpers: typeof dbHelpers;
let fixtures: typeof driveFixtures;
beforeAll(async () => {
    edge = await loadEdge({ DRIVE_ADD_LINKS_ENABLED: 'true' });
    helpers = await import('../../../../../packages/db/test/helpers');
    fixtures = await import('../../../../../packages/drive/test/fixtures');
});
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

/* The answer's text, with ids, times and sealed bytes named by what they are and how long. */
const text = (body: unknown) =>
    JSON.stringify(body, (_, value: unknown) => {
        if (typeof value !== 'string') return value;
        if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(value)) return 'an id';
        if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)) return 'a time';
        if (/^[\w-]{20,}$/.test(value)) return `${Buffer.from(value, 'base64url').length} bytes`;
        return value;
    });

/* A folder with one file of each suite, and its owner signed in. */
async function files() {
    const who = await signedIn(edge);
    const owner = { ...who, email: '' };
    await helpers.holdOwnWorkspace(who);
    const top = await fixtures.root(owner);
    const folder = await fixtures.folder(owner, top);
    const versions: string[] = [];
    for (const suite of [1, 2, 3]) {
        const { currentVersion } = await fixtures.file(owner, folder);
        const { id, objectId } = currentVersion!;
        versions.push(id);
        const plain = suite === 1 ? 'ciphertext_size - 16' : 'null';
        await edge.db.$client.query(
            `update drive_objects set content_suite = $2, plaintext_size = ${plain} where id = $1`,
            [objectId, suite],
        );
        await edge.db.$client.query(
            'update file_versions set content_key_envelope = $2 where id = $1',
            [id, randomBytes(suite === 1 ? 72 : 84)],
        );
    }
    return { who, owner, top, folder, versions, ...asks(who.cookie) };
}
/* Requests by one person, or with a link's token alone, and each answer's text. */
function asks(cookie: string | null, more: Record<string, string> = {}) {
    const ask = async (method: 'GET' | 'POST', path: string, body?: object) => {
        const reply = await edge.call(method, path, body, {
            cookie,
            api: '/api',
            headers: { 'hushos-client': 'web/99.0.0', ...more },
        });
        expect(reply.status, JSON.stringify(reply.body)).toBe(200);
        return text(reply.body);
    };
    return {
        get: (path: string) => ask('GET', path),
        post: (path: string, body: object) => ask('POST', path, body),
    };
}
/* In the order of the suites: a listing has files that were made at once in any. */
const bySuite = (listing: string) => {
    const { children, ...rest } = JSON.parse(listing);
    const suite = (node: { currentVersion: { contentSuite: number } }) =>
        node.currentVersion.contentSuite;
    children.sort((a: never, b: never) => suite(a) - suite(b));
    return JSON.stringify({ ...rest, children });
};

test('to whoever’s they are', async () => {
    const { who, folder, versions, get, post } = await files();
    const { workspaceId } = who;
    const of = `workspaceId=${workspaceId}`;
    expect(bySuite(await get(`/drive/nodes/${folder.id}/children?${of}`))).toMatchInlineSnapshot(
        `"{"folder":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"folder","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":2,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":null,"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},"ancestors":[{"id":"an id","workspaceId":"an id","parentId":null,"kind":"folder","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":1,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":null,"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null}],"nextCursor":null,"children":[{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":3,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"72 bytes","status":"ready","objectStatus":"ready","contentSuite":1,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":"1048560","ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":4,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":2,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":5,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null}]}"`,
    );
    const each = [];
    for (const id of versions) each.push(await get(`/drive/versions/${id}/url?${of}`));
    expect(each.join('\n')).toMatchInlineSnapshot(`
      "{"url":"https://store.test/get?for=3600","urlExpiresAt":"a time","node":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":3,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"72 bytes","status":"ready","objectStatus":"ready","contentSuite":1,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":"1048560","ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},"version":{"id":"an id","objectId":"an id","contentKeyEnvelope":"72 bytes","status":"ready","objectStatus":"ready","contentSuite":1,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":"1048560","ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null}}
      {"url":"https://store.test/get?for=3600","urlExpiresAt":"a time","node":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":4,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":2,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},"version":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":2,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null}}
      {"url":"https://store.test/get?for=3600","urlExpiresAt":"a time","node":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":5,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},"version":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null}}"
    `);
    const many = { workspaceId, versionIds: versions };
    expect(await post('/drive/versions/urls', many)).toMatchInlineSnapshot(
        `"{"urls":[{"versionId":"an id","url":"https://store.test/get?for=3600"},{"versionId":"an id","url":"https://store.test/get?for=3600"},{"versionId":"an id","url":"https://store.test/get?for=3600"}],"urlExpiresAt":"a time"}"`,
    );
    const thumbnails = await get(`/drive/thumbnails?${of}&versions=${versions.join()}`);
    expect(thumbnails).toMatchInlineSnapshot(
        `"{"urls":[{"versionId":"an id","url":"https://store.test/get?for=3600"},{"versionId":"an id","url":"https://store.test/get?for=3600"},{"versionId":"an id","url":"https://store.test/get?for=3600"}],"urlExpiresAt":"a time"}"`,
    );
});

test('to somebody they are shared with, and to a link’s visitor', async () => {
    const { who, owner, folder, versions } = await files();
    const of = `workspaceId=${who.workspaceId}`;
    const guest = await signedIn(edge);
    await fixtures.share(owner, folder, { ...guest, email: '' }, 'viewer');
    const shared = asks(guest.cookie);
    expect(await shared.get(`/drive/versions/${versions[2]}/url?${of}`)).toMatchInlineSnapshot(
        `"{"url":"https://store.test/get?for=900","urlExpiresAt":"a time","node":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},"version":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time","createdAt":"a time","signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null}}"`,
    );
    const many = { workspaceId: who.workspaceId, versionIds: versions };
    expect(await shared.post('/drive/versions/urls', many)).toMatchInlineSnapshot(
        `"{"urls":[{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"}],"urlExpiresAt":"a time"}"`,
    );

    const visitor = asks(null, { 'x-link-token': await fixtures.link(owner, folder) });
    expect(
        bySuite(await visitor.get(`/drive/links/nodes/${folder.id}/children`)),
    ).toMatchInlineSnapshot(
        `"{"folder":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"folder","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":null},"ancestors":[],"nextCursor":null,"children":[{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"72 bytes","status":"ready","objectStatus":"ready","contentSuite":1,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":"1048560","ciphertextSize":"1048576","readyAt":"a time"}},{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":2,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time"}},{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time"}}]}"`,
    );
    expect(await visitor.get(`/drive/links/versions/${versions[2]}/url`)).toMatchInlineSnapshot(
        `"{"url":"https://store.test/get?for=900","urlExpiresAt":"a time","node":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time"}},"version":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":"a time"}}"`,
    );
    expect(
        await visitor.post('/drive/links/versions/urls', { versionIds: versions }),
    ).toMatchInlineSnapshot(
        `"{"urls":[{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"}],"urlExpiresAt":"a time"}"`,
    );
    expect(
        await visitor.get(`/drive/links/thumbnails?versions=${versions.join()}`),
    ).toMatchInlineSnapshot(
        `"{"urls":[{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"}],"urlExpiresAt":"a time"}"`,
    );
});

test('to an operator who looks into a report', async () => {
    const { who, folder, versions } = await files();
    const operator = await signedIn(edge);
    await helpers.setTestAdmin(operator.userId);
    const { reportsRepository } = await import('@hushos/db');
    const id = randomUUID();
    const made = await reportsRepository.createReport({
        id,
        workspaceId: who.workspaceId,
        nodeId: folder.id,
        keyEpoch: folder.keyEpoch,
        linkId: null,
        shareId: null,
        category: 'other',
        reason: 'Looks wrong.',
        reporterUserId: null,
        reporterEmail: null,
        reporterAddressHash: randomBytes(32),
        keys: [{ operatorUserId: operator.userId, keyEnvelope: randomBytes(1224) }],
    });
    expect(made.status).toBe('ok');
    const { get, post } = asks(operator.cookie);
    const at = `/admin/reports/${id}`;
    expect(bySuite(await get(`${at}/nodes/${folder.id}/children`))).toMatchInlineSnapshot(
        `"{"folder":{"id":"an id","workspaceId":"an id","parentId":null,"kind":"folder","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":null,"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},"ancestors":[],"nextCursor":null,"children":[{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"72 bytes","status":"ready","objectStatus":"ready","contentSuite":1,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":"1048560","ciphertextSize":"1048576","readyAt":null,"signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":2,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":null,"signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":null,"signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null}]}"`,
    );
    expect(await get(`${at}/versions/${versions[2]}/url`)).toMatchInlineSnapshot(
        `"{"url":"https://store.test/get?for=900","urlExpiresAt":"a time","node":{"id":"an id","workspaceId":"an id","parentId":"an id","kind":"file","keyEpoch":1,"parentKeyEpoch":1,"keyEnvelope":"72 bytes","prevKeyEnvelope":null,"prevKeyEpoch":null,"prevParentKeyEpoch":null,"metadataVersion":1,"metadataEnvelope":"100 bytes","trashedAt":null,"changeSeq":null,"createdAt":"a time","updatedAt":"a time","envelopeSuite":1,"currentVersion":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":null,"signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null},"metadataSigner":{"id":"an id"},"metadataSignature":"64 bytes","metadataRekey":null,"metadataOriginDropped":null},"version":{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","status":"ready","objectStatus":"ready","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","plaintextSize":null,"ciphertextSize":"1048576","readyAt":null,"signer":{"id":"an id"},"signature":"64 bytes","rekey":null,"originDropped":null}}"`,
    );
    expect(await post(`${at}/versions/urls`, { versionIds: versions })).toMatchInlineSnapshot(
        `"{"urls":[{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"}],"urlExpiresAt":"a time"}"`,
    );
    expect(await get(`${at}/thumbnails?versions=${versions.join()}`)).toMatchInlineSnapshot(
        `"{"urls":[{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"},{"versionId":"an id","url":"https://store.test/get?for=900"}],"urlExpiresAt":"a time"}"`,
    );
});

test('while it waits to be taken in, in a key change, and in what is kept of it', async () => {
    const { who, folder, get, post } = await files();
    const { workspaceId, userId } = who;
    const links = await import('../../../../../packages/db/src/add-links');
    const sent = await import('../../../../../packages/db/src/sent-files');
    const made = helpers.addLinkInput({ workspaceId, nodeId: folder.id, makerUserId: userId });
    expect((await links.createAddLink(made)).status).toBe('ok');
    const input = helpers.sentFileInput(made);
    await sent.beginSentFile(input);
    const started = await sent.startReceiving(input.visit, input.id, input.object.id, input.box);
    if (started.status !== 'ok') throw new Error(started.status);
    await sent.finishReceiving(started.row, input.object.ciphertextSize);
    expect(await get('/drive/add-links/waiting')).toMatchInlineSnapshot(
        `"{"links":[{"id":"an id","workspaceId":"an id","nodeId":"an id","generation":1,"record":"200 bytes","ended":false,"path":["an id","an id"],"trashed":[]}],"files":[{"id":"an id","linkId":"an id","objectId":"an id","keyEnvelope":"1704 bytes","body":"296 bytes","contentSuite":3,"chunkSize":8388608,"chunkCount":1,"contentNonce":"16 bytes","ciphertextSize":"1048576","receivedAt":"a time","url":"https://store.test/get?for=3600","urlExpiresAt":"a time"}],"after":null}"`,
    );

    const { nodes } = (
        await edge.db.$client.query(
            `select json_agg(id) as nodes from drive_nodes where parent_id = $1`,
            [folder.id],
        )
    ).rows[0] as { nodes: string[] };
    const look = JSON.parse(
        await post(`/drive/workspaces/${workspaceId}/kept/look`, { items: nodes }),
    );
    const versionsOf = (items: { versions: { contentSuite: number }[] }[]) =>
        JSON.stringify(
            items.flatMap((item) => item.versions).sort((a, b) => a.contentSuite - b.contentSuite),
        );
    expect(versionsOf(look.items)).toMatchInlineSnapshot(
        `"[{"id":"an id","objectId":"an id","contentSuite":1,"contentKeyEnvelope":"72 bytes","origin":null},{"id":"an id","objectId":"an id","contentSuite":2,"contentKeyEnvelope":"84 bytes","origin":null},{"id":"an id","objectId":"an id","contentSuite":3,"contentKeyEnvelope":"84 bytes","origin":null}]"`,
    );
    await post(`/drive/nodes/${folder.id}/rotation`, { workspaceId });
    const work = JSON.parse(
        await get(`/drive/nodes/${folder.id}/rotation/work?workspaceId=${workspaceId}`),
    );
    expect(versionsOf(work.nodes)).toMatchInlineSnapshot(
        `"[{"id":"an id","objectId":"an id","contentKeyEnvelope":"72 bytes","contentSuite":1,"plaintextSize":"1048560","signer":{"id":"an id"},"signature":"64 bytes","rekey":null},{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","contentSuite":2,"plaintextSize":null,"signer":{"id":"an id"},"signature":"64 bytes","rekey":null},{"id":"an id","objectId":"an id","contentKeyEnvelope":"84 bytes","contentSuite":3,"plaintextSize":null,"signer":{"id":"an id"},"signature":"64 bytes","rekey":null}]"`,
    );
});
