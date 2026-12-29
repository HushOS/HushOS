import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { metadataStatement } from '@hushos/crypto/signatures';
import type { driveRepository } from '@hushos/db';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as editLinkRows from '../../../../../packages/db/test/edit-link';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as signedWrites from '../../../../../packages/db/test/signed';
import type * as writingV2 from '../../../../../packages/db/test/writing';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * A key change by an app that doesn't know every kind of link: through the HTTP edge, the routes'
 * schemas and Postgres. A released app names no kinds. It must be handed view links only, and
 * nothing it sends may end or seal a link of another kind.
 *
 * The requests are the released apps' own, read from the tag v1.15.1 and not from this checkout:
 * a current client may come to say more, and these must go on saying exactly this.
 * - Web: `rotationWork` and `rotateNodes` in apps/web/src/lib/drive/drive-api.ts, and
 *   `runRotation` in packages/drive/src/client.ts.
 * - iPhone: `rotationWork`, `rotateNodes` and the batch in HushOSKit's Vault/Vault+Rotation.swift.
 * - Android: data/drive/DriveApi.kt and data/vault/Rotation.kt.
 * - A link's end date: `updateLink` in the web's client.ts and Android's data/vault/Vault.kt, and
 *   `changeLink` in HushOSKit's Drive/Links.swift.
 * Statements are signed as @hushos/crypto writes them for the apps, not as the server does.
 * A key change of a family's top folder travels in a roster: packages/groups/src/server.test.ts.
 */

type ServedNode = {
    id: string;
    changeSeq: number;
    parentKeyEpoch: number;
    links: { id: string; hasPassword: boolean; secretEnvelope: string | null }[];
    editLinks?: { id: string }[];
};
type Sealed = { id: string; linkEnvelope: string; secretEnvelope: string };
type Records = {
    metadataEnvelope: string;
    metadataSignature: string | null;
    links: Sealed[];
    unsealableLinks: string[];
};
/* The part of a batch's node that says what was sealed again, field for field as each app sends it. */
const RELEASED = {
    web: ({ metadataEnvelope, metadataSignature, links, unsealableLinks }: Records) => ({
        metadataEnvelope,
        metadataSignature,
        metadataRekey: null,
        versions: [],
        shares: [],
        links,
        unsealableLinks,
    }),
    ios: ({ metadataEnvelope, metadataSignature, links, unsealableLinks }: Records) => ({
        metadataEnvelope,
        metadataSignature,
        versions: [],
        shares: [],
        links,
        unsealableLinks,
    }),
    android: ({ metadataEnvelope, metadataSignature, links, unsealableLinks }: Records) => ({
        metadataEnvelope,
        metadataSignature,
        versions: [],
        shares: [],
        links,
        unsealableLinks,
    }),
} as const;
type App = keyof typeof RELEASED;
const APPS = Object.keys(RELEASED) as App[];

let edge: Edge;
let drive: typeof driveRepository;
let helpers: typeof dbHelpers;
let signed: typeof signedWrites;
let rows: typeof editLinkRows;
let writing: typeof writingV2;

async function load(env?: Record<string, string>) {
    edge = await loadEdge(env);
    // After loadEdge: these open the database it chose.
    ({ driveRepository: drive } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    signed = await import('../../../../../packages/db/test/signed');
    rows = await import('../../../../../packages/db/test/edit-link');
    writing = await import('../../../../../packages/db/test/writing');
}
beforeAll(() => load({ DRIVE_EDIT_LINKS_ENABLED: 'true' }));
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

const b64 = (bytes: Buffer) => bytes.toString('base64url');

/* Someone signed in, with one folder that has a view link and an edit link on it. */
async function folderWithLinks() {
    const { driveLinks, personalWorkspaces } = edge.schema;
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    // A signing key this test holds, in place of the random bytes the account registered with.
    await edge.db.execute(`delete from account_identities where user_id = '${who.userId}'`);
    await helpers.createTestIdentity(who.userId);
    const { workspaceId } = (await edge.db.select().from(personalWorkspaces)).find(
        (row) => row.userId === who.userId,
    )!;
    const epochs = (await drive.allocateKeyEpochs(workspaceId, 2))!;
    const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
        keyEpoch,
        parentKeyEpoch,
        keyEnvelope: randomBytes(72),
        metadataEnvelope: randomBytes(296),
    });
    const root = await signed.createRoot({
        workspaceId,
        userId: who.userId,
        id: randomUUID(),
        envelopes: envelopes(epochs.from, 1),
    });
    if (root.status !== 'created') throw new Error(root.status);
    const made = await signed.createFolders({
        workspaceId,
        userId: who.userId,
        folders: [
            {
                id: randomUUID(),
                parentId: root.root.id,
                envelopes: envelopes(epochs.from + 1, epochs.from),
            },
        ],
    });
    if (made.status !== 'created') throw new Error(made.status);
    const folder = made.nodes[0]!;

    async function link(role: 'viewer' | 'editor', secretBytes: 104 | 136) {
        const token = b64(randomBytes(32));
        const created = await drive.createLink({
            id: randomUUID(),
            workspaceId,
            nodeId: folder.id,
            granterUserId: who.userId,
            tokenHash: createHash('sha256').update(token).digest(),
            keyEpoch: folder.keyEpoch,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(secretBytes),
            hasPassword: false,
            expiresAt: null,
        });
        if (created.status !== 'ok') throw new Error(created.status);
        const { id } = created.link;
        if (role === 'editor') await rows.letEdit(id);
        return { id, token };
    }
    // The view link is from before the password key was kept: a shorter seal, made longer again.
    const view = await link('viewer', 104);
    const edit = await link('editor', 136);

    /* Their word for the edit link's keys, as only version 3 keys give one, for the folder's key `epoch`. */
    let maker: Awaited<ReturnType<typeof rows.signsLinks>> | null = null;
    const word = async (linkId: string, epoch: number) =>
        rows.wordFor(
            { workspaceId, nodeId: folder.id, linkId, generation: 1, keyEpoch: epoch },
            (maker ??= await rows.signsLinks(who.userId)),
            rows.hybridKeys(linkId),
        );
    let target = 0;

    const path = `/nodes/${folder.id}/rotation`;
    /* One app's requests over this folder. `linkRoles`: what it says it knows, for a newer one. */
    function device(app: App, linkRoles?: string[]) {
        const as = {
            cookie,
            api: '/api/drive',
            headers: { 'hushos-client': `${app}/1.15.1` },
        };
        return {
            async start(): Promise<number> {
                const { status, body } = await edge.call('POST', path, { workspaceId }, as);
                expect(status).toBe(200);
                target = body.rotation.targetEpoch;
                return target;
            },
            async work(): Promise<{ nodes: ServedNode[]; done: boolean }> {
                const named = linkRoles ? `&linkRoles=${linkRoles.join(',')}` : '';
                const { status, body } = await edge.call(
                    'GET',
                    `${path}/work?workspaceId=${workspaceId}${named}`,
                    undefined,
                    as,
                );
                expect(status).toBe(200);
                return body;
            },
            /* A link's end date or password changed: each names the epoch the link was served under. */
            change(link: { id: string; keyEpoch: number }, change: object) {
                return edge.call(
                    'PATCH',
                    `/links/${link.id}`,
                    { workspaceId, keyEpoch: link.keyEpoch, ...change },
                    as,
                );
            },
            async send(
                node: ServedNode,
                links: string[],
                unsealableLinks: string[] = [],
                editLinks: string[] = [],
                worded = true,
            ) {
                const named = {
                    linkRoles,
                    editLinks: await Promise.all(
                        editLinks.map(async (id) => ({
                            id,
                            generation: 1,
                            linkEnvelope: b64(randomBytes(72)),
                            ...(worded ? { word: b64(await word(id, target)) } : {}),
                        })),
                    ),
                };
                const keyEnvelope = randomBytes(72);
                const metadataEnvelope = randomBytes(296);
                // In version 2 from version 3 keys, which whoever gives their word for a link's is on.
                const batch =
                    maker &&
                    (await signed.signedBatch({
                        workspaceId,
                        rootId: folder.id,
                        targetEpoch: target,
                        userId: who.userId,
                        nodes: [
                            {
                                id: node.id,
                                changeSeq: node.changeSeq,
                                parentKeyEpoch: node.parentKeyEpoch,
                                keyEnvelope,
                                rotated: {
                                    metadataEnvelope,
                                    versions: [],
                                    shares: [],
                                    links: [],
                                    unsealableLinks: [],
                                },
                            },
                        ],
                    }));
                const metadataRekey = batch?.nodes[0]!.rotated!.metadataRekey;
                const rotated = RELEASED[app]({
                    metadataEnvelope: b64(metadataEnvelope),
                    metadataSignature: batch
                        ? null
                        : b64(
                              helpers.signerFor(who.userId).sign(
                                  Buffer.from(
                                      await metadataStatement(
                                          {
                                              workspaceId,
                                              nodeId: node.id,
                                              kind: 'folder',
                                              metadataVersion: 1,
                                          },
                                          metadataEnvelope,
                                      ),
                                  ),
                              ),
                          ),
                    links: links.map((id) => ({
                        id,
                        linkEnvelope: b64(randomBytes(72)),
                        secretEnvelope: b64(randomBytes(136)),
                    })),
                    unsealableLinks,
                });
                const rekey = metadataRekey
                    ? {
                          originKeyEnvelope: b64(metadataRekey.originKeyEnvelope),
                          signature: b64(metadataRekey.signature),
                      }
                    : null;
                const { status, body } = await edge.call(
                    'POST',
                    `${path}/nodes`,
                    {
                        workspaceId,
                        nodes: [
                            {
                                id: node.id,
                                changeSeq: node.changeSeq,
                                parentKeyEpoch: node.parentKeyEpoch,
                                keyEnvelope: b64(keyEnvelope),
                                rotated: linkRoles
                                    ? { ...rotated, ...named, metadataRekey: rekey }
                                    : rotated,
                            },
                        ],
                        ...(batch?.halves
                            ? { halves: writing.onWire(writing.sentOf(batch.halves)) }
                            : {}),
                    },
                    as,
                );
                expect({ status, body }).toEqual({
                    status: 200,
                    body: { results: [{ id: node.id, status: 'ok' }] },
                });
            },
        };
    }
    const owner = { cookie, api: '/api/drive', headers: { 'hushos-client': 'web/1.15.1' } };
    /* The links the owner is listed on the folder, with the epoch each is served under. */
    const listed = async (): Promise<{ id: string; keyEpoch: number }[]> =>
        (
            await edge.call(
                'GET',
                `/nodes/${folder.id}/links?workspaceId=${workspaceId}`,
                undefined,
                owner,
            )
        ).body.links;
    /* How many links "Who can open" counts on the folder. */
    const opening = async () => {
        const { status, body } = await edge.call(
            'GET',
            `/workspaces/${workspaceId}/grants`,
            undefined,
            owner,
        );
        expect(status).toBe(200);
        return (body.links as { nodeId: string }[]).filter((one) => one.nodeId === folder.id)
            .length;
    };
    const row = async (id: string) => {
        const { keyEpoch, revokedAt } = (await edge.db.select().from(driveLinks)).find(
            (link) => link.id === id,
        )!;
        return { keyEpoch, revokedAt };
    };
    /* What a visitor's browser is answered: the item's page, and one of what is inside it. */
    const visit = async (token: string) => {
        const as = {
            api: '/api/drive/links',
            headers: { 'hushos-client': 'web/1.15.1', 'x-link-token': token },
        };
        return [
            (await edge.call('GET', '/open', undefined, as)).status,
            (await edge.call('GET', `/nodes/${folder.id}/children`, undefined, as)).status,
        ];
    };
    return { folder, view, edit, device, row, visit, listed, opening };
}

const live = (keyEpoch: number) => ({ keyEpoch, revokedAt: null });
const ids = (node: ServedNode) => node.links.map((link) => link.id).sort();

describe.each(APPS)('the released %s app changes a folder’s keys', (app) => {
    test('it is handed the view link alone, and the edit link is still there after, opening for nobody', async () => {
        const f = await folderWithLinks();
        const device = f.device(app);
        const target = await device.start();
        const { nodes } = await device.work();
        expect(nodes.map((node) => [node.id, ids(node)])).toEqual([[f.folder.id, [f.view.id]]]);
        // It seals what it was handed again, and has nothing to say of the other.
        await device.send(nodes[0]!, ids(nodes[0]!));
        expect(await f.row(f.view.id)).toEqual(live(target));
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
        expect(await f.visit(f.view.token)).toEqual([200, 200]);
        expect(await f.visit(f.edit.token)).toEqual([404, 404]);
        // Nobody can open it, so it isn't counted among who can; its owner still has it listed.
        expect(await f.opening()).toBe(1);
        expect((await f.listed()).map((link) => link.id).sort()).toEqual(
            [f.view.id, f.edit.id].sort(),
        );
        // The link it wasn't told of doesn't keep the change from finishing.
        expect(await device.work()).toMatchObject({ nodes: [], done: true });
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
    });

    test('from work an older server handed it, it reports both links as ones it can’t seal: only the view link ends', async () => {
        const f = await folderWithLinks();
        const device = f.device(app);
        await device.start();
        const { nodes } = await device.work();
        await device.send(nodes[0]!, [], [f.view.id, f.edit.id]);
        expect((await f.row(f.view.id)).revokedAt).not.toBeNull();
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
    });

    test('a view link it leaves out ends, and an edit link it seals again anyway is not taken', async () => {
        const f = await folderWithLinks();
        const device = f.device(app);
        await device.start();
        const { nodes } = await device.work();
        await device.send(nodes[0]!, [f.edit.id]);
        expect((await f.row(f.view.id)).revokedAt).not.toBeNull();
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
        expect(await f.visit(f.edit.token)).toEqual([404, 404]);
    });
});

test.each(APPS)(
    'the released %s app gives a link that was left behind an end date, but no new password',
    async (app) => {
        const f = await folderWithLinks();
        expect(await f.opening()).toBe(2);
        const device = f.device(app);
        await device.start();
        const { nodes } = await device.work();
        await device.send(nodes[0]!, ids(nodes[0]!));
        const left = (await f.listed()).find((link) => link.id === f.edit.id)!;
        // To the second, as the iPhone writes one.
        const expiresAt = `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 19)}Z`;
        expect(await device.change(left, { expiresAt })).toMatchObject({
            status: 200,
            body: { link: { id: f.edit.id, keyEpoch: f.folder.keyEpoch } },
        });
        const now = (await edge.db.select().from(edge.schema.driveLinks)).find(
            (link) => link.id === f.edit.id,
        )!;
        expect(now.expiresAt).toEqual(new Date(expiresAt));
        const seal = {
            linkEnvelope: b64(randomBytes(72)),
            linkSalt: b64(randomBytes(16)),
            hasPassword: true,
            secretEnvelope: b64(randomBytes(136)),
        };
        // Nor before it was left behind: it goes with keys this app doesn't make.
        expect((await device.change(left, { seal })).status).toBe(426);
        const after = (await edge.db.select().from(edge.schema.driveLinks)).find(
            (link) => link.id === f.edit.id,
        );
        expect(after).toEqual(now);
    },
);

const BOTH = ['viewer', 'editor'];
describe('an app that says which kinds of link it knows', () => {
    test('it is handed its own edit link apart, and one it seals again opens again after an older app left it behind', async () => {
        const f = await folderWithLinks();
        const older = f.device('ios');
        await older.start();
        const [before] = (await older.work()).nodes;
        expect(before).not.toHaveProperty('editLinks');
        await older.send(before!, ids(before!));
        expect(await older.work()).toMatchObject({ done: true });
        expect(await f.visit(f.edit.token)).toEqual([404, 404]);

        const newer = f.device('web', BOTH);
        const target = await newer.start();
        const [node] = (await newer.work()).nodes;
        expect(ids(node!)).toEqual([f.view.id]);
        // What opens it is in its maker's record alone: nothing sealed under the item's key is served.
        const keys = rows.hybridKeys(f.edit.id).publicKeys;
        expect(node!.editLinks).toEqual([
            {
                id: f.edit.id,
                kdfVersion: 2,
                generation: 1,
                writerRecord: expect.any(String),
                writerRecordKeyVersion: null,
                signingPublicKey: b64(keys.signingPublicKey),
                mlDsaPublicKey: b64(keys.mlDsaPublicKey),
                record: null,
            },
        ]);
        await newer.send(node!, ids(node!), [], [f.edit.id]);
        expect(await f.row(f.edit.id)).toEqual(live(target));
        expect(await f.visit(f.edit.token)).toEqual([200, 200]);
    });

    test('an edit link it leaves out waits under the old key, and doesn’t keep the change open', async () => {
        const f = await folderWithLinks();
        const device = f.device('web', BOTH);
        await device.start();
        const [node] = (await device.work()).nodes;
        await device.send(node!, [f.view.id]);
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
        expect(await f.visit(f.edit.token)).toEqual([404, 404]);
        expect(await device.work()).toMatchObject({ nodes: [], done: true });
        // Sent without its maker's word for the new key, nobody could tell whose keys write there.
        await device.start();
        const [next] = (await device.work()).nodes;
        await device.send(next!, [f.view.id], [], [f.edit.id], false);
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
        expect(await device.work()).toMatchObject({ nodes: [], done: true });
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
        // The view link ends when left out, as ever.
        await device.start();
        const [again] = (await device.work()).nodes;
        await device.send(again!, []);
        expect((await f.row(f.view.id)).revokedAt).not.toBeNull();
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
    });

    test('its own edit link ends when it says it can’t seal it', async () => {
        const f = await folderWithLinks();
        const device = f.device('web', BOTH);
        await device.start();
        const [node] = (await device.work()).nodes;
        await device.send(node!, [f.view.id], [f.edit.id]);
        expect((await f.row(f.edit.id)).revokedAt).not.toBeNull();
    });

    test('neither kind is taken for the other', async () => {
        const f = await folderWithLinks();
        const device = f.device('web', BOTH);
        await device.start();
        const [node] = (await device.work()).nodes;
        // The edit link with a secret under the folder's key, and the view link without one.
        await device.send(node!, [f.edit.id], [], [f.view.id]);
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
        expect((await f.row(f.view.id)).revokedAt).not.toBeNull();
    });

    test('a kind this server doesn’t know is no error, and vouches for none it does', async () => {
        const f = await folderWithLinks();
        const device = f.device('web', ['viewer', 'uploader']);
        const target = await device.start();
        const [node] = (await device.work()).nodes;
        expect(ids(node!)).toEqual([f.view.id]);
        await device.send(node!, [f.view.id], [f.edit.id], [f.edit.id]);
        expect(await f.row(f.view.id)).toEqual(live(target));
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
    });
});

/* DRIVE_EDIT_LINKS_ENABLED unset, as an instance has it. Last: it loads the server again. */
describe('a server that doesn’t offer links that edit', () => {
    beforeAll(async () => {
        await edge.closeDatabase();
        vi.resetModules();
        await load({ DRIVE_EDIT_LINKS_ENABLED: '' });
    });

    test('an app that names them is handed none, and neither seals nor ends one', async () => {
        const f = await folderWithLinks();
        const device = f.device('web', BOTH);
        await device.start();
        for (const say of ['seals', 'can’t seal'] as const) {
            await device.start();
            const [node] = (await device.work()).nodes;
            expect(ids(node!)).toEqual([f.view.id]);
            expect(node).not.toHaveProperty('editLinks');
            await device.send(
                node!,
                [f.view.id],
                say === 'seals' ? [] : [f.edit.id],
                say === 'seals' ? [f.edit.id] : [],
            );
            expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
            expect(await device.work()).toMatchObject({ done: true });
        }
    });
});
