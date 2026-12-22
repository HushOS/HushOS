import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { driveRepository } from '@hushos/db';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as signedWrites from '../../../../../packages/db/test/signed';
import type * as signatures from '../../../../../packages/db/src/signatures';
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
 * A key change of a family's top folder travels in a roster: packages/groups/src/server.test.ts.
 */

type ServedNode = {
    id: string;
    changeSeq: number;
    parentKeyEpoch: number;
    links: { id: string; hasPassword: boolean; secretEnvelope: string | null }[];
};
type Sealed = { id: string; linkEnvelope: string; secretEnvelope: string };
type Records = {
    metadataEnvelope: string;
    metadataSignature: string;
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
let metadataStatement: typeof signatures.metadataStatement;

beforeAll(async () => {
    edge = await loadEdge();
    // After loadEdge: these open the database it chose.
    ({ driveRepository: drive } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    signed = await import('../../../../../packages/db/test/signed');
    ({ metadataStatement } = await import('../../../../../packages/db/src/signatures'));
});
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

    async function link(role: 'viewer' | 'editor') {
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
            secretEnvelope: randomBytes(104),
            hasPassword: false,
            expiresAt: null,
        });
        if (created.status !== 'ok') throw new Error(created.status);
        const { id } = created.link;
        // No route makes an edit link yet.
        await edge.db.execute(`update drive_links set role = '${role}' where id = '${id}'`);
        return { id, token };
    }
    const view = await link('viewer');
    const edit = await link('editor');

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
                return body.rotation.targetEpoch;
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
            async send(node: ServedNode, links: string[], unsealableLinks: string[] = []) {
                const metadataEnvelope = randomBytes(296);
                const rotated = RELEASED[app]({
                    metadataEnvelope: b64(metadataEnvelope),
                    metadataSignature: b64(
                        helpers.signerFor(who.userId).sign(
                            metadataStatement({
                                workspaceId,
                                nodeId: node.id,
                                kind: 'folder',
                                metadataVersion: 1,
                                metadataEnvelope,
                            }),
                        ),
                    ),
                    links: links.map((id) => ({
                        id,
                        linkEnvelope: b64(randomBytes(72)),
                        secretEnvelope: b64(randomBytes(104)),
                    })),
                    unsealableLinks,
                });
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
                                keyEnvelope: b64(randomBytes(72)),
                                rotated: linkRoles ? { ...rotated, linkRoles } : rotated,
                            },
                        ],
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
    return { who, workspaceId, folder, view, edit, device, row, visit };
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

describe('an app that says which kinds of link it knows', () => {
    test('it is handed both, and one it seals again opens again after an older app left it behind', async () => {
        const f = await folderWithLinks();
        const older = f.device('ios');
        await older.start();
        const [before] = (await older.work()).nodes;
        await older.send(before!, ids(before!));
        expect(await older.work()).toMatchObject({ done: true });
        expect(await f.visit(f.edit.token)).toEqual([404, 404]);

        const newer = f.device('web', ['viewer', 'editor']);
        const target = await newer.start();
        const [node] = (await newer.work()).nodes;
        expect(ids(node!)).toEqual([f.view.id, f.edit.id].sort());
        await newer.send(node!, ids(node!));
        expect(await f.row(f.edit.id)).toEqual(live(target));
        expect(await f.visit(f.edit.token)).toEqual([200, 200]);
    });

    test('one it knows and can’t seal ends, and so does one it leaves out', async () => {
        for (const unsealable of [true, false]) {
            const f = await folderWithLinks();
            const device = f.device('web', ['viewer', 'editor']);
            await device.start();
            const [node] = (await device.work()).nodes;
            await device.send(node!, [f.view.id], unsealable ? [f.edit.id] : []);
            expect((await f.row(f.edit.id)).revokedAt).not.toBeNull();
        }
    });

    test('a kind this server doesn’t know is no error, and vouches for none it does', async () => {
        const f = await folderWithLinks();
        const device = f.device('web', ['viewer', 'uploader']);
        const target = await device.start();
        const [node] = (await device.work()).nodes;
        expect(ids(node!)).toEqual([f.view.id]);
        await device.send(node!, [f.view.id]);
        expect(await f.row(f.view.id)).toEqual(live(target));
        expect(await f.row(f.edit.id)).toEqual(live(f.folder.keyEpoch));
    });
});
