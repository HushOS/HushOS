import { sealVersion } from '@hushos/crypto/drive';
import { historyKeyId } from '@hushos/crypto/history';
import { newId } from '@hushos/crypto/ids';
import { metadataStatement } from '@hushos/crypto/signatures';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as historyDevice from '../../../../../packages/db/test/history-device';
import type * as dbSignatures from '../../../../../packages/db/src/signatures';
import type * as keptDevice from '../../../../../packages/db/test/kept-device';
import type * as driveFixtures from '../../../../../packages/drive/test/fixtures';
import { HUSHOS_VERSION } from '@/lib/platform/version';
import { loadApiModule } from '@/test/api-app';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * A key change that carries a file's past keys (docs/version-history-design.md 4), over the routes and their
 * schemas: only for an app that says it knows them, and with nothing of them lost on the way, in or out.
 */
let edge: Edge;
let helpers: typeof dbHelpers;
let device: typeof historyDevice;
let drives: typeof keptDevice;
let signatures: typeof dbSignatures;
let fixtures: typeof driveFixtures;

beforeAll(async () => {
    vi.stubEnv('DRIVE_PAST_KEYS_ENABLED', 'true');
    edge = await loadEdge();
    // After loadEdge: these open the database it chose.
    helpers = await import('../../../../../packages/db/test/helpers');
    device = await import('../../../../../packages/db/test/history-device');
    drives = await import('../../../../../packages/db/test/kept-device');
    signatures = await import('../../../../../packages/db/src/signatures');
    fixtures = await import('../../../../../packages/drive/test/fixtures');
});
beforeEach(() => edge.resetDatabase());
afterAll(async () => {
    await edge.closeDatabase();
    vi.unstubAllEnvs();
});

/* The same database behind a server that has past keys off. */
async function switchedOff(
    session: string,
    during: (
        /* A POST with a body, or a GET without. */
        ask: (path: string, body?: object) => Promise<{ status: number; body: any }>,
    ) => Promise<void>,
) {
    vi.stubEnv('DRIVE_PAST_KEYS_ENABLED', '');
    vi.resetModules();
    const { handleApiRequest } = await loadApiModule();
    const { closeDatabase } = await import('../../../../../packages/db/test/helpers');
    try {
        await during(async (path, body) => {
            const answer = await handleApiRequest(
                new Request(`http://localhost:5173/api/drive${path}`, {
                    method: body ? 'POST' : 'GET',
                    headers: {
                        'hushos-client': `web/${HUSHOS_VERSION}`,
                        'content-type': 'application/json',
                        origin: 'http://localhost:5173',
                        cookie: `hushos-session=${session}`,
                    },
                    ...(body ? { body: JSON.stringify(body) } : {}),
                }),
            );
            return { status: answer.status, body: await answer.json() };
        });
    } finally {
        await closeDatabase();
        vi.stubEnv('DRIVE_PAST_KEYS_ENABLED', 'true');
    }
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const raw = (value: string) => Buffer.from(value, 'base64url');

/* A folder whose key change has started, with what `fill` put in it before: nothing is saved there after. */
async function drive<T>(
    fill: (
        own: ReturnType<typeof keptDevice.driveOf>,
        folder: keptDevice.Item,
        userId: string,
        root: keptDevice.Item,
    ) => Promise<T>,
) {
    const { personalWorkspaces } = edge.schema;
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    await edge.db.execute(`delete from account_identities where user_id = '${who.userId}'`);
    await helpers.createTestIdentity(who.userId);
    const { workspaceId } = (await edge.db.select().from(personalWorkspaces)).find(
        (row) => row.userId === who.userId,
    )!;
    const own = drives.driveOf(workspaceId, who.userId);
    const root = await own.root();
    const folder = await own.folder(root);
    const filled = await fill(own, folder, who.userId, root);
    const as = {
        cookie,
        api: '/api/drive',
        headers: { 'hushos-client': `web/${HUSHOS_VERSION}` },
    };
    const call = (method: Parameters<Edge['call']>[0], path: string, body?: object) =>
        edge.call(method, path, body, as);
    const path = `/nodes/${folder.id}/rotation`;
    const started = await call('POST', path, { workspaceId });
    expect(started.status).toBe(200);
    const { targetEpoch: epoch } = started.body.rotation;
    return { who, own, workspaceId, root, folder, call, path, epoch, filled, cookie };
}

test('an app that doesn’t say it knows past keys is told to update, wherever a key change asks', async () => {
    const { call, path, workspaceId, folder } = await drive(async () => {});
    const asked: ['GET' | 'POST', string, object?][] = [
        ['GET', `${path}/work?workspaceId=${workspaceId}`],
        ['POST', `${path}/items`, { workspaceId, items: [folder.id] }],
        [
            'POST',
            `${path}/nodes`,
            {
                workspaceId,
                nodes: [
                    {
                        id: folder.id,
                        changeSeq: 1,
                        parentKeyEpoch: 1,
                        keyEnvelope: b64(new Uint8Array(72)),
                        rotated: null,
                    },
                ],
            },
        ],
    ];
    for (const [method, route, body] of asked) {
        const { status, body: said } = await call(method, route, body);
        expect([status, said]).toMatchObject([
            426,
            { code: 'unsupported', message: 'Update HushOS to finish this.' },
        ]);
    }
    const { status, body } = await call(
        'GET',
        `${path}/work?workspaceId=${workspaceId}&pastKeys=1`,
    );
    expect([status, body.nodes.length]).toEqual([200, 1]);
});

test('somebody who may only read is told of every version while past keys are off, and that it isn’t all with them on', async () => {
    const { who, workspaceId, filled } = await drive(async (its, into, by) => {
        const item = await its.file(into);
        return { item, past: await device.older(its, item, by) };
    });
    const { item, past } = filled;
    const reader = await edge.account();
    const cookie = (await edge.signIn(reader)).session!;
    const node = { id: item.id, keyEpoch: item.epoch };
    await fixtures.share({ ...who, workspaceId }, node, { ...reader, workspaceId }, 'viewer');

    const path = `/nodes/${item.id}/history?workspaceId=${workspaceId}`;
    const as = {
        cookie,
        api: '/api/drive',
        headers: { 'hushos-client': `web/${HUSHOS_VERSION}` },
    };
    const said = ({ status, body }: { status: number; body: any }) => [
        status,
        body.versions.some((version: any) => version.id === past.id),
        body.versions.length,
        body.whole,
        body.versionChanges !== null,
    ];
    const present = [200, false, 1, false, false];
    expect(said(await edge.call('GET', path, undefined, as))).toEqual(present);
    await switchedOff(cookie, async (ask) => {
        expect(said(await ask(path))).toEqual([200, true, 2, true, true]);
    });
});

describe('one that knows them', () => {
    test('gets a file’s past whole, hands it back sealed again, and reads and restores what is under it', async () => {
        const { who, own, workspaceId, root, folder, call, path, epoch, filled, cookie } =
            await drive(async (its, into, by) => {
                const item = await its.file(into);
                return {
                    item,
                    past: await device.older(its, item, by),
                    unnamed: await device.older(its, item, by, { unnamed: true }),
                };
            });
        const { item, past, unnamed } = filled;
        const sign = helpers.signerFor(who.userId).sign;
        const versionSigned = async (nodeId: string, id: string, contentKeyEnvelope: Buffer) => {
            const row = (await device.versionsOf(nodeId)).find((version) => version.id === id)!;
            return sign(
                signatures.versionStatement({
                    workspaceId,
                    nodeId,
                    versionId: id,
                    objectId: row.objectId!,
                    contentSuite: 2,
                    contentKeyEnvelope,
                }),
            );
        };
        /* Both items, the folder first, as the apps walk them. */
        const send = async (node: any, now: typeof folder, parent: typeof folder) => {
            const next = drives.garbage(32);
            const name = b64(await own.named(node.id, next, node.metadataVersion, 'Name'));
            const signature = sign(
                Buffer.from(
                    await metadataStatement(
                        {
                            workspaceId,
                            nodeId: node.id,
                            kind: node.kind,
                            metadataVersion: node.metadataVersion,
                        },
                        raw(name),
                    ),
                ),
            );
            const history = node.history && {
                entries: node.history.entries.map((entry: any) => ({
                    ...entry,
                    keyId: raw(entry.keyId),
                    keyEnvelope: entry.keyEnvelope && raw(entry.keyEnvelope),
                    closed: entry.closed && {
                        ...entry.closed,
                        listed: raw(entry.closed.listed),
                        signature: raw(entry.closed.signature),
                    },
                })),
                open: node.history.open.map((key: any) => ({
                    ...key,
                    keyId: raw(key.keyId),
                    listed: key.listed && raw(key.listed),
                })),
                unnamed: node.history.unnamed,
            };
            const ring =
                node.kind === 'file'
                    ? await device.ringOf(own, now, who.userId, { key: next, epoch }, history)
                    : null;
            const resealed = await own.resealed(now, next);
            const answer = await call('POST', `${path}/nodes?pastKeys=1`, {
                workspaceId,
                nodes: [
                    {
                        id: node.id,
                        changeSeq: node.changeSeq,
                        parentKeyEpoch: parent.epoch,
                        keyEnvelope: b64(await own.wrapped(node.id, next, epoch, parent)),
                        rotated: {
                            metadataEnvelope: name,
                            metadataSignature: b64(signature),
                            versions: await Promise.all(
                                resealed.map(async (version) => ({
                                    id: version.id,
                                    contentKeyEnvelope: b64(version.contentKeyEnvelope),
                                    signature: b64(
                                        await versionSigned(
                                            node.id,
                                            version.id,
                                            version.contentKeyEnvelope,
                                        ),
                                    ),
                                })),
                            ),
                            shares: [],
                            links: [],
                            unsealableLinks: [],
                            ring: ring && {
                                keyId: b64(ring.keyId),
                                entries: ring.entries.map((entry) => ({
                                    keyId: b64(entry.keyId),
                                    keyEnvelope: entry.keyEnvelope && b64(entry.keyEnvelope),
                                })),
                                closes: ring.closes.map((close) => ({
                                    keyId: b64(close.keyId),
                                    signature: b64(close.signature),
                                })),
                                named: ring.named.map(({ versionId, key }) => ({
                                    versionId,
                                    key: key && { id: b64(key.id), epoch: key.epoch },
                                })),
                            },
                        },
                    },
                ],
            });
            expect(answer).toMatchObject({
                status: 200,
                body: { results: [{ id: node.id, status: 'ok' }] },
            });
            return { id: node.id as string, key: next as Uint8Array, epoch };
        };
        const work = () =>
            call('GET', `${path}/work?workspaceId=${workspaceId}&pastKeys=1`).then((r) => r.body);
        const top = (await work()).nodes.find((node: any) => node.id === folder.id);
        const above = await send(top, folder, root);
        const listed = (await work()).nodes.find((node: any) => node.id === item.id);
        expect(listed.history.unnamed).toEqual([unnamed.id]);
        const now = await send(listed, item, above);
        expect((await work()).done).toBe(true);

        for (const each of [past, unnamed]) {
            const read = await device.readsPast(own, now, each);
            expect([b64(read.contentKey), read.listed]).toEqual([b64(each.contentKey), true]);
        }
        const { body } = await call('GET', `/nodes/${item.id}/history?workspaceId=${workspaceId}`);
        expect(body.versions.map((version: any) => version.keyId !== null)).toEqual([
            true,
            true,
            true,
        ]);
        expect(body.pastKeys).toHaveLength(1);
        // Whose list it is and by which of their keys: its signature covers both.
        expect(body.pastKeys[0].signer).toEqual({ id: who.userId, keyVersion: 1 });
        expect(raw(body.pastKeys[0].listed)).toHaveLength(64);

        // Restored: `past`'s bytes, under a new record that the file's own key opens.
        const { id: version, seed: versionIdSeed } = await newId('version', workspaceId);
        const { objectId } = body.versions.find((each: any) => each.id === past.id);
        const contentKeyEnvelope = Buffer.from(
            await sealVersion(
                { contentKey: past.contentKey, plaintextSize: 10, thumbnailBytes: 0 },
                now.key,
                { workspaceId, nodeId: item.id, versionId: version, objectId, suite: 2 },
            ),
        );
        const row = await drives.rowOf(item.id);
        const asked = {
            files: [
                {
                    nodeId: item.id,
                    keyEnvelope: b64(row.keyEnvelope!),
                    fromVersionId: past.id,
                    expectedVersionId: row.currentVersionId,
                    versionId: version,
                    versionIdSeed,
                    contentKeyEnvelope: b64(contentKeyEnvelope),
                    keyId: b64(await historyKeyId(now.key)),
                    versionSignature: b64(
                        sign(
                            signatures.versionStatement({
                                workspaceId,
                                nodeId: item.id,
                                versionId: version,
                                objectId,
                                contentSuite: 2,
                                contentKeyEnvelope,
                            }),
                        ),
                    ),
                },
            ],
        };
        // Not on a server with past keys off: the route isn't there, and nothing is added.
        const restoring = `/workspaces/${workspaceId}/versions/restore`;
        const stored = async () => [
            await device.versionsOf(item.id),
            await edge.db.select().from(edge.schema.workspaceStorage),
        ];
        const before = await stored();
        await switchedOff(cookie, async (ask) => {
            const none = await ask('/no-such-route', asked);
            expect(none.status).toBe(501);
            expect(await ask(restoring, asked)).toEqual(none);
        });
        expect(await stored()).toEqual(before);

        const [file] = asked.files;
        const late = { ...file!, keyEnvelope: b64(drives.garbage(72)) };
        expect(await call('POST', restoring, { files: [late] })).toMatchObject({
            status: 200,
            body: { results: [{ status: 'refused', reason: 'stale', code: 'stale' }] },
        });
        const restored = await call('POST', restoring, asked);
        expect(restored).toMatchObject({
            status: 200,
            body: { results: [{ status: 'restored', node: { currentVersion: { objectId } } }] },
        });
        const [kept] = (await device.versionsOf(item.id)).filter((each) => each.id === version);
        expect(kept!.keyId).not.toBeNull();
    });
});

test('a file’s whole history goes in one request, all of it or nothing, and only under the version that was looked at', async () => {
    const { call, workspaceId, filled, who } = await drive(async (its, into, by) => {
        const item = await its.file(into);
        for (let i = 0; i < 3; i++) await device.older(its, item, by);
        return { item };
    });
    const { item } = filled;
    const versions = async () =>
        (await device.versionsOf(item.id)).filter((version) => version.status === 'ready');
    const current = (await drives.rowOf(item.id)).currentVersionId!;
    const all = (under: string) => `/nodes/${item.id}/history/beneath/${under}`;
    const [earlier] = (await versions()).filter((version) => version.id !== current);
    const { body: shown } = await call(
        'GET',
        `/nodes/${item.id}/history?workspaceId=${workspaceId}`,
    );
    const { versionChanges } = shown;
    const asked = { workspaceId, versionChanges };
    for (const [under, body] of [
        [earlier!.id, asked],
        [current, { workspaceId, versionChanges: versionChanges - 1 }],
    ] as const)
        expect(await call('DELETE', all(under), body)).toMatchObject({
            status: 409,
            body: { code: 'stale', data: { currentVersionId: current } },
        });
    // An app that doesn't say what it looked at deletes nothing.
    for (const none of [{}, { versionChanges: null }, { versionChanges: versionChanges + 0.5 }])
        expect((await call('DELETE', all(current), { workspaceId, ...none })).status).toBe(400);
    expect(await versions()).toHaveLength(4);

    // Somebody it is shared with to edit wrote none of it.
    const editor = await edge.account();
    const cookie = (await edge.signIn(editor)).session!;
    const node = { id: item.id, keyEpoch: item.epoch };
    await fixtures.share({ ...who, workspaceId }, node, { ...editor, workspaceId }, 'editor');
    const theirs = await edge.call('DELETE', all(current), asked, {
        cookie,
        api: '/api/drive',
        headers: { 'hushos-client': `web/${HUSHOS_VERSION}` },
    });
    expect(theirs).toMatchObject({
        status: 403,
        body: {
            code: 'forbidden',
            message: 'Only the owner can delete versions other people saved.',
        },
    });
    expect(await versions()).toHaveLength(4);

    const done = await call('DELETE', all(current), asked);
    expect(done).toMatchObject({ status: 200, body: { discarded: 3 } });
    expect((await versions()).map((version) => version.id)).toEqual([current]);
});

test('a list of a past key comes once to an app that asks for that, and on every page to one that doesn’t', async () => {
    const { call, workspaceId, filled } = await drive(async (its, into, by, above) => {
        const item = await its.file(into);
        // Fifty to a page.
        for (let i = 0; i < 52; i++) await device.older(its, item, by);
        const run = await device.change(its, into);
        await run.send(item, (await run.send(into, above)).now);
        await run.finish();
        return { item };
    });
    const ask = async (more: string) => {
        const path = `/nodes/${filled.item.id}/history?workspaceId=${workspaceId}${more}`;
        const { status, body } = await call('GET', path);
        expect(status).toBe(200);
        return body;
    };
    const lengths = (page: any) =>
        page.pastKeys.map(({ listed }: any) => listed && raw(listed).length);
    const first = await ask('&lists=once');
    expect(lengths(first)).toEqual([52 * 32]);
    const after = `&after=${first.nextCursor}`;
    const [once, whole] = [await ask(`${after}&lists=once`), await ask(after)];
    expect(lengths(whole)).toEqual([52 * 32]);
    expect(once).toEqual({ ...whole, pastKeys: [{ ...whole.pastKeys[0], listed: null }] });
});
