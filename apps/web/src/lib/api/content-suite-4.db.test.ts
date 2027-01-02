import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type * as suite4 from '../../../../../packages/db/test/files-v4';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as driveFixtures from '../../../../../packages/drive/test/fixtures';
import { loadEdge, type Edge } from '@/test/auth-edge.server';
import { signedIn } from '@/test/drive-edge.server';

/*
 * Files whose bytes their writer signed (content suite 4), as every route that says where one is answers: in pieces,
 * with the list of hashes for whoever asks and may read the file at that moment, and for nobody else. Uploads of one
 * aren't taken yet, so each is put in as one will be stored.
 */
vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        presignGet: async (key: string) => `https://store.test/${key}`,
    }),
}));

let edge: Edge;
let helpers: typeof dbHelpers;
let fixtures: typeof driveFixtures;
let files: typeof suite4;
beforeAll(async () => {
    edge = await loadEdge({ DRIVE_ADD_LINKS_ENABLED: 'true', DRIVE_PAST_KEYS_ENABLED: 'true' });
    helpers = await import('../../../../../packages/db/test/helpers');
    fixtures = await import('../../../../../packages/drive/test/fixtures');
    files = await import('../../../../../packages/db/test/files-v4');
});
type Who = Awaited<ReturnType<typeof signedIn>>;
let owner: Who;
let top: { id: string; keyEpoch: number };
let folder: { id: string; keyEpoch: number };
beforeEach(async () => {
    await edge.resetDatabase();
    owner = await signedIn(edge);
    await helpers.holdOwnWorkspace(owner);
    top = await fixtures.root(as(owner));
    folder = await fixtures.folder(as(owner), top);
});
afterAll(() => edge.closeDatabase());

const as = (who: Who) => ({ ...who, email: '' });
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const MB = 1n << 20n;

/* A file in suite 4 with its present version signed; `list`: how long its list is, which nothing here reads. */
async function stored(list?: number) {
    const node = await fixtures.file(as(owner), folder);
    const version = node.currentVersion!;
    const key = randomBytes(32);
    const made = await files.versionV4(
        { id: node.id, key, epoch: node.keyEpoch },
        version.id,
        owner.userId,
    );
    const long = list ? await files.objectV4(made.objectId, undefined, list / 32) : null;
    const { hashes } = long ?? made;
    const pieces = [
        {
            url: `https://store.test/ws/${owner.workspaceId}/${made.objectId}`,
            from: '0',
            bytes: (long?.bytes ?? MB).toString(),
        },
    ];
    return { ...made, key, node, hashes: b64(hashes), pieces };
}
type Stored = Awaited<ReturnType<typeof stored>>;
const ask = (
    cookie: string | null,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: object,
    more: Record<string, string> = {},
) =>
    edge.call(method, path, body, {
        cookie,
        api: '/api',
        headers: { 'hushos-client': 'web/99.0.0', ...more },
    });
type Reader = {
    /* Where one file is, with the list or without. */
    one: (file: Stored, hashes: boolean) => ReturnType<typeof ask>;
    many: (files: Stored[], hashes?: boolean) => ReturnType<typeof ask>;
};
const ids = (some: Stored[]) => some.map(({ versionId }) => versionId);
const inDrive = (who: Who): Reader => {
    const { workspaceId } = owner;
    const of = `workspaceId=${workspaceId}`;
    return {
        one: ({ versionId }, hashes) =>
            ask(
                who.cookie,
                'GET',
                `/drive/versions/${versionId}/url?${of}${hashes ? '&hashes=1' : ''}`,
            ),
        many: (some, hashes) =>
            ask(who.cookie, 'POST', '/drive/versions/urls', {
                workspaceId,
                versionIds: ids(some),
                ...(hashes === undefined ? {} : { hashes }),
            }),
    };
};
const throughLink = (token: string): Reader => {
    const by = { 'x-link-token': token };
    return {
        one: ({ versionId }, hashes) =>
            ask(
                null,
                'GET',
                `/drive/links/versions/${versionId}/url${hashes ? '?hashes=1' : ''}`,
                undefined,
                by,
            ),
        many: (some, hashes) =>
            ask(null, 'POST', '/drive/links/versions/urls', { versionIds: ids(some), hashes }, by),
    };
};
const inReport = (operator: Who, id: string): Reader => {
    const at = `/admin/reports/${id}`;
    return {
        one: ({ versionId }, hashes) =>
            ask(
                operator.cookie,
                'GET',
                `${at}/versions/${versionId}/url${hashes ? '?hashes=1' : ''}`,
            ),
        many: (some, hashes) =>
            ask(operator.cookie, 'POST', `${at}/versions/urls`, { versionIds: ids(some), hashes }),
    };
};

/* Everybody who may read a file, and what ends it for them. */
const READERS: Record<string, () => Promise<{ reader: Reader; ends: (file: Stored) => unknown }>> =
    {
        'whose it is': async () => ({
            reader: inDrive(owner),
            ends: async ({ node }) => {
                const { driveRepository } = await import('@hushos/db');
                const at = { workspaceId: owner.workspaceId, nodeId: node.id };
                await driveRepository.trashNode(at);
                await driveRepository.purgeNode(at);
            },
        }),
        'somebody it is shared with': async () => {
            const guest = await signedIn(edge);
            const share = await fixtures.share(as(owner), folder, as(guest), 'viewer');
            const body = { workspaceId: owner.workspaceId };
            return {
                reader: inDrive(guest),
                ends: () => ask(owner.cookie, 'DELETE', `/drive/shares/${share}`, body),
            };
        },
        'a link’s visitor': async () => {
            const reader = throughLink(await fixtures.link(as(owner), folder));
            return {
                reader,
                ends: () => edge.db.$client.query('update drive_links set revoked_at = now()'),
            };
        },
        'an operator with a report of it': async () => {
            const operator = await signedIn(edge);
            await helpers.setTestAdmin(operator.userId);
            const { reportsRepository } = await import('@hushos/db');
            const id = randomUUID();
            await reportsRepository.createReport({
                id,
                workspaceId: owner.workspaceId,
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
            const dismissed = { status: 'dismissed', hold: false } as const;
            return {
                reader: inReport(operator, id),
                ends: () => reportsRepository.resolveReport(id, operator.userId, dismissed),
            };
        },
    };

test.each(Object.entries(READERS))(
    'where a file is, and its list, is told to %s, to nobody else, and no longer once that has ended',
    async (_, reading) => {
        const file = await stored();
        const { reader, ends } = await reading();
        const { pieces, hashes } = file;
        const plain = (await reader.one(file, false)).body;
        expect(plain.pieces).toEqual(pieces);
        expect(plain).not.toHaveProperty('hashes');
        expect((await reader.one(file, true)).body).toMatchObject({ pieces, hashes });
        const { versionId } = file;
        const batch = { urls: [{ versionId, pieces, hashes }], urlExpiresAt: expect.any(String) };
        expect((await reader.many([file], true)).body).toEqual(batch);

        const refused = async (by: Reader) => {
            for (const { body } of [await by.one(file, true), await by.many([file], true)]) {
                expect(JSON.stringify(body)).not.toContain(hashes);
                expect(JSON.stringify(body)).not.toContain('store.test');
            }
        };
        const stranger = await signedIn(edge);
        await refused(inDrive(stranger));
        await refused(throughLink(randomBytes(32).toString('base64url')));
        await ends(file);
        await refused(reader);
    },
);

test('its views say the root, to everybody who is given one', async () => {
    const file = await stored();
    const root = b64(file.root);
    const token = await fixtures.link(as(owner), folder);
    const { workspaceId } = owner;
    const of = `workspaceId=${workspaceId}`;
    const said = async (reply: Promise<{ status: number; body: any }>) => {
        const { status, body } = await reply;
        expect(status, JSON.stringify(body)).toBe(200);
        return body;
    };
    const listing = await said(
        ask(owner.cookie, 'GET', `/drive/nodes/${folder.id}/children?${of}`),
    );
    expect(listing.children[0].currentVersion).toMatchObject({
        contentSuite: 4,
        contentRoot: root,
    });
    const history = await said(
        ask(owner.cookie, 'GET', `/drive/nodes/${file.node.id}/versions?${of}`),
    );
    expect(JSON.stringify(history)).toContain(root);
    const visited = await said(
        ask(null, 'GET', `/drive/links/nodes/${folder.id}/children`, undefined, {
            'x-link-token': token,
        }),
    );
    expect(visited.children[0].currentVersion).toMatchObject({
        contentSuite: 4,
        contentRoot: root,
    });
    const look = await said(
        ask(owner.cookie, 'POST', `/drive/workspaces/${workspaceId}/kept/look`, {
            items: [file.node.id],
        }),
    );
    expect(look.items[0].versions).toMatchObject([{ contentSuite: 4, contentRoot: root }]);
    await said(ask(owner.cookie, 'POST', `/drive/nodes/${folder.id}/rotation`, { workspaceId }));
    const work = await said(
        ask(owner.cookie, 'GET', `/drive/nodes/${folder.id}/rotation/work?${of}&pastKeys=1`),
    );
    const mine = work.nodes.find(({ id }: { id: string }) => id === file.node.id);
    expect(mine.versions).toMatchObject([{ contentSuite: 4, contentRoot: root }]);
});

const MiB = 1 << 20;
test('a list too long to come with others is had by asking for its file alone', async () => {
    const [long, short] = [await stored(4 * MiB + 32), await stored(MiB)];
    const reader = inDrive(owner);
    const { urls } = (await reader.many([long, short], true)).body;
    const at = (file: Stored) =>
        urls.find(({ versionId }: { versionId: string }) => versionId === file.versionId);
    expect(at(short).hashes).toBe(short.hashes);
    const { versionId, pieces, hashes } = long;
    expect(at(long)).toEqual({ versionId, pieces, hashesLeftOut: 'ask-alone' });
    expect((await reader.one(long, true)).body.hashes).toBe(hashes);
    expect((await reader.many([long], true)).body.urls[0].hashes).toBe(hashes);
});

test('a list that isn’t the signed one any more is none: the reader makes it itself', async () => {
    const [file, other] = [await stored(), await stored()];
    await edge.db.$client.query('update drive_object_hashes set hashes = $2 where object_id = $1', [
        file.objectId,
        randomBytes(32),
    ]);
    const reader = inDrive(owner);
    const { pieces } = file;
    expect((await reader.one(file, true)).body).toMatchObject({ pieces, hashesLeftOut: 'none' });
    const { urls } = (await reader.many([file, other], true)).body;
    expect(urls).toContainEqual({ versionId: file.versionId, pieces, hashesLeftOut: 'none' });
    expect(urls).toContainEqual(expect.objectContaining({ hashes: other.hashes }));
});

/* Files sent through a link into the folder that have arrived, in suite 4, each with a list this long. */
async function waiting(lists: number[]) {
    const links = await import('../../../../../packages/db/src/add-links');
    const sent = await import('../../../../../packages/db/src/sent-files');
    const { workspaceId, userId } = owner;
    const made = helpers.addLinkInput({ workspaceId, nodeId: folder.id, makerUserId: userId });
    expect((await links.createAddLink(made)).status).toBe('ok');
    const inputs = lists.map(() => helpers.sentFileInput(made));
    for (const input of inputs) {
        expect(await sent.beginSentFile(input)).toEqual({ status: 'ok' });
        const started = await sent.startReceiving(
            input.visit,
            input.id,
            input.object.id,
            input.box,
        );
        if (started.status !== 'ok') throw new Error(started.status);
        await sent.finishReceiving(started.row, MB);
    }
    const all = [];
    // Only once all have arrived: files with lists this long would take up everybody's space.
    for (const [at, { id, object }] of inputs.entries()) {
        const { root, hashes } = await files.objectV4(object.id, undefined, lists[at]! / 32);
        all.push({ id, linkId: made.id, objectId: object.id, root, hashes });
    }
    return all;
}

test('of the files that wait to be taken in each comes on some page with its list, however long', async () => {
    const all = await waiting([5 * MiB, 3 * MiB, 32, 3 * MiB]);
    const found: { id: string; hashes?: string }[] = [];
    let pages = 0;
    for (let after: string | null = ''; after !== null; pages++) {
        expect(pages).toBeLessThan(6);
        const from = after && `&after=${encodeURIComponent(after)}`;
        const { body } = await ask(owner.cookie, 'GET', `/drive/add-links/waiting?hashes=1${from}`);
        found.push(...body.files);
        after = body.after;
    }
    expect(pages).toBeGreaterThan(1);
    expect(found).toHaveLength(all.length);
    expect(new Map(found.map(({ id, hashes }) => [id, hashes]))).toEqual(
        new Map(all.map(({ id, hashes }) => [id, b64(hashes)])),
    );
});
