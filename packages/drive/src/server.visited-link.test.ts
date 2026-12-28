import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createCryptoSession } from '@hushos/crypto';
import {
    chunkCount,
    chunkPlaintextLength,
    CONTENT_SUITE,
    contentLength,
    encryptChunk,
    generateContentNonce,
    generateKey,
    openNodeKey,
    sealMetadata,
    sealVersion,
    wrapNodeKey,
} from '@hushos/crypto/drive';
import {
    generateLinkSalt,
    generateLinkSecret,
    LINK_KDF_VERSION,
    sealLinkKey,
} from '@hushos/crypto/links';
import { db, driveRepository } from '@hushos/db';
import { driveLinks } from '@hushos/db/schema';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { rowOf } from '../../db/test/kept-device';
import * as signed from '../../db/test/signed';
import { family, type Call, type Family } from '../test/family';
import { epoch, hashToken, member } from '../test/fixtures';
import type { DriveApi, LinkApi, NodeView } from './api';
import { createDriveClient, type DriveNode, type Rpc } from './client';
import { createDownloadManager } from './downloads';
import { createReach } from './reach';
import * as server from './server';

/*
 * What a link's visitor is sent of the linked item, and that every reader opens it: its name, what is
 * in it, its bytes. The rows, keys and bytes are real, the answers are this server's, and the web's
 * own client and worker read them here. The same answers are kept in
 * crates/hushos-core/fixtures/visited-links.json, which the phones' tests give to theirs.
 * UPDATE_VISITED_LINKS=1 writes it again.
 */

const STORE = 'https://store.test/';
vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({ presignGet: async (key: string) => `${STORE}${key}` }),
}));

const FIXTURE = new URL('../../../crates/hushos-core/fixtures/visited-links.json', import.meta.url);
const ORIGIN = 'https://drive.test';
const ADDRESS = '203.0.113.9';
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/* Nothing of where the linked item lies: an id no folder has, and a seal that opens nothing. */
const TOLD_NOTHING = {
    parentId: '00000000-0000-4000-8000-000000000000',
    parentKeyEpoch: 1,
    keyEnvelope: 'A'.repeat(96),
    prevKeyEnvelope: null,
    prevKeyEpoch: null,
    prevParentKeyEpoch: null,
};

/* What the store has, by its key. */
const stored = new Map<string, Uint8Array>();
beforeEach(async () => {
    await resetDatabase();
    stored.clear();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const bytes = stored.get(String(url).slice(STORE.length));
        if (!bytes) return new Response(null, { status: 404 });
        const [, from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range')!)!;
        return new Response(bytes.slice(Number(from), Number(to) + 1), { status: 206 });
    });
});
afterEach(() => void vi.unstubAllGlobals());
afterAll(closeDatabase);

/* Folders, files and links with real keys in one workspace, written by somebody who may. */
type Made = { id: string; keyEpoch: number; key: Uint8Array };
function placed(workspaceId: string, userId: string) {
    const envelopes = async (parent: Made | null, name: string, under: Uint8Array) => {
        const id = randomUUID();
        const key = generateKey();
        const keyEpoch = await epoch(workspaceId);
        const parentKeyEpoch = parent?.keyEpoch ?? 1;
        const about = {
            workspaceId,
            nodeId: id,
            parentId: parent?.id ?? workspaceId,
            parentKeyEpoch,
            keyEpoch,
        };
        const metadata = { name, mime: null, size: null, modified: null };
        return {
            made: { id, keyEpoch, key },
            envelopes: {
                keyEpoch,
                parentKeyEpoch,
                keyEnvelope: Buffer.from(await wrapNodeKey(key, under, about)),
                metadataEnvelope: Buffer.from(
                    await sealMetadata(metadata, key, {
                        workspaceId,
                        nodeId: id,
                        metadataVersion: 1,
                    }),
                ),
            },
        };
    };
    return {
        async root(): Promise<Made> {
            const { made, envelopes: sealed } = await envelopes(null, 'My files', generateKey());
            const done = await signed.createRoot({
                workspaceId,
                userId,
                id: made.id,
                envelopes: sealed,
            });
            if (done.status !== 'created') throw new Error(done.status);
            return made;
        },
        async folder(parent: Made, name: string): Promise<Made> {
            const { made, envelopes: sealed } = await envelopes(parent, name, parent.key);
            const done = await signed.createFolders({
                workspaceId,
                userId,
                folders: [{ id: made.id, parentId: parent.id, envelopes: sealed }],
            });
            if (done.status !== 'created') throw new Error(done.status);
            return made;
        },
        async file(parent: Made, name: string, text: string): Promise<Made> {
            const { made, envelopes: sealed } = await envelopes(parent, name, parent.key);
            const bytes = Buffer.from(text);
            const versionId = randomUUID();
            const objectId = randomUUID();
            const contentKey = generateKey();
            const contentNonce = generateContentNonce();
            const length = contentLength(CONTENT_SUITE, bytes.length, 0);
            const first = new Uint8Array(chunkPlaintextLength(length, 0));
            first.set(bytes);
            const object = await encryptChunk(first, contentKey, contentNonce, {
                workspaceId,
                objectId,
                suite: CONTENT_SUITE,
                plaintextSize: bytes.length,
                index: 0,
                chunkCount: chunkCount(length),
                thumbnailBytes: 0,
            });
            const objectKey = `ws/${workspaceId}/${objectId}`;
            const begun = await signed.beginUpload({
                workspaceId,
                userId,
                node: { existing: false, id: made.id, parentId: parent.id, envelopes: sealed },
                version: {
                    id: versionId,
                    contentKeyEnvelope: Buffer.from(
                        await sealVersion(
                            { contentKey, plaintextSize: bytes.length, thumbnailBytes: 0 },
                            made.key,
                            {
                                workspaceId,
                                nodeId: made.id,
                                versionId,
                                objectId,
                                suite: CONTENT_SUITE,
                            },
                        ),
                    ),
                },
                object: {
                    id: objectId,
                    objectKey,
                    contentSuite: CONTENT_SUITE,
                    chunkSize: 8 * 1024 * 1024,
                    chunkCount: 1,
                    contentNonce: Buffer.from(contentNonce),
                    ciphertextSize: BigInt(object.length),
                },
                multipartId: `mp-${objectId}`,
                expiresAt: new Date(Date.now() + 3600_000),
            });
            if (begun.status !== 'ok') throw new Error(begun.status);
            await driveRepository.startCompleting(workspaceId, begun.uploadId);
            const done = await driveRepository.finishCompleting(
                workspaceId,
                begun.uploadId,
                BigInt(object.length),
            );
            if (done.status !== 'published') throw new Error(done.status);
            stored.set(objectKey, object);
            return made;
        },
        /* A link as a maker's device seals it. What a family keeps beside one is not a visitor's to see. */
        async link(to: Made, password: string | null = null) {
            const id = randomUUID();
            const secret = generateLinkSecret();
            const salt = generateLinkSalt();
            const token = randomBytes(32).toString('base64url');
            const at = { workspaceId, nodeId: to.id, keyEpoch: to.keyEpoch, linkId: id };
            await db.insert(driveLinks).values({
                id,
                workspaceId,
                nodeId: to.id,
                granterUserId: userId,
                tokenHash: hashToken(token),
                keyEpoch: to.keyEpoch,
                linkEnvelope: Buffer.from(await sealLinkKey(to.key, secret, password, salt, at)),
                linkSalt: Buffer.from(salt),
                hasPassword: password !== null,
                kdfVersion: LINK_KDF_VERSION,
            });
            return { token, secret: b64(secret), password };
        },
    };
}
type Link = Awaited<ReturnType<ReturnType<typeof placed>['link']>>;

/* A folder with a file and a folder with one more in it, a file by itself, and links to both. */
async function drive(workspaceId: string, userId: string, top?: Made) {
    const at = placed(workspaceId, userId);
    const root = top ?? (await at.root());
    const above = await at.folder(root, 'Private');
    const trip = await at.folder(above, 'Trip');
    await at.file(trip, 'plan.txt', 'Leave at nine.');
    const inner = await at.folder(trip, 'Tickets');
    await at.file(inner, 'train.txt', 'Seat 12.');
    const note = await at.file(above, 'note.txt', 'The key is under the mat.');
    return {
        above,
        trip,
        inner,
        note,
        toFolder: await at.link(trip),
        toFile: await at.link(note),
        locked: await at.link(trip, 'right horse'),
    };
}
const TRIP = [
    { path: 'Trip', text: null },
    { path: 'Trip/Tickets', text: null },
    { path: 'Trip/Tickets/train.txt', text: 'Seat 12.' },
    { path: 'Trip/plan.txt', text: 'Leave at nine.' },
];
const NOTE = [{ path: 'note.txt', text: 'The key is under the mat.' }];

/* A browser nobody signed in to. */
function stranger(): Call {
    const session = createCryptoSession();
    let id = 0;
    return ((operation: string, input: unknown) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0])) as unknown as Call;
}

/*
 * The link page: opens the link, walks what it leads to and downloads every file, as the web does.
 * Answers with what a person would see, and with every answer the server gave.
 */
async function visit({ token, secret, password }: Link, call: Call = stranger()) {
    const answers: Record<string, unknown> = {};
    const kept = async <T>(path: string, answer: Promise<unknown>) =>
        // As it goes over the wire.
        (answers[path] = JSON.parse(JSON.stringify(await answer))) as T;
    const linkApi = {
        open: () => kept('/links/open', server.openLink(token, ADDRESS)),
        children: (_token: string, id: string, after?: string) =>
            kept(`/links/nodes/${id}/children`, server.linkChildren(token, ADDRESS, id, after)),
    } as unknown as LinkApi;
    let linked: string | null = null;
    const api = {
        children: (_ws: string, id: string, after?: string) => linkApi.children(token, id, after),
        downloadUrls: (_ws: string, ids: string[]) => server.linkDownloadUrls(token, ADDRESS, ids),
        // What the phones ask for each file, and nothing here does.
        downloadUrl: (_ws: string, id: string) =>
            kept(`/links/versions/${id}/url`, server.linkDownloadUrl(token, ADDRESS, id)),
    } as unknown as DriveApi;
    const client = createDriveClient(call as unknown as Rpc, api, {
        linkApi,
        viaLink: (workspaceId) => (workspaceId === linked ? token : null),
    });
    const { link, node } = await client.openLink(token, secret, password);
    linked = link.workspaceId;
    const manager = createDownloadManager({
        rpc: call as unknown as Rpc,
        api,
        reach: createReach({ ask: async () => true }),
        openSink: async () => ({
            write: async (chunk) => void got.push(chunk),
            close: async () => {},
            abort: async () => {},
        }),
        listFolder: (id) => client.listFolder(id),
        ensureOpen: async () => {},
    });
    let got: Uint8Array[] = [];
    const seen: { path: string; text: string | null }[] = [];
    async function look(item: DriveNode, path: string) {
        expect(item.openError).toBeNull();
        if (item.kind === 'folder') {
            seen.push({ path, text: null });
            const { folder, children } = await client.listFolder(item.id);
            expect(folder.name).toBe(item.name);
            for (const child of children) await look(child, `${path}/${child.name}`);
            return;
        }
        got = [];
        const id = manager.download([item])!;
        await vi.waitFor(() => {
            const { status, error } = manager.getState().downloads.find((d) => d.id === id)!;
            expect(error).toBeNull();
            expect(status).toBe('done');
        });
        seen.push({ path, text: Buffer.concat(got).toString() });
        const served = await api.downloadUrl(linked!, item.currentVersion!.id);
        expect(served.node.id).toBe(item.id);
    }
    await look(node, node.name);
    seen.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { seen, answers };
}

/* Every row of an answer, in whichever of its places. */
function rowsOf(answers: Record<string, unknown>) {
    return Object.values(answers).flatMap((answer) => {
        const { node, folder, ancestors, children } = answer as {
            node?: NodeView;
            folder?: NodeView;
            ancestors?: NodeView[];
            children?: NodeView[];
        };
        return [node, folder, ...(ancestors ?? []), ...(children ?? [])].filter((row) => !!row);
    });
}

test('opens in the web’s client as before: a folder, a file, one with a password, one in a family', async () => {
    const { userId, workspaceId } = await member();
    const own = await drive(workspaceId, userId);
    const f = await family();
    const shared = await drive(f.ws, f.member.userId, { ...f.top, key: await f.keyOf(f.top.id) });
    const cases = [
        { what: 'a folder', link: own.toFolder, reads: TRIP },
        { what: 'a file', link: own.toFile, reads: NOTE },
        { what: 'a folder with a password', link: own.locked, reads: TRIP },
        { what: 'a folder in a family’s', link: shared.toFolder, reads: TRIP },
        { what: 'a file in a family’s', link: shared.toFile, reads: NOTE },
    ];
    const links = [];
    for (const { what, link, reads } of cases) {
        const { seen, answers } = await visit(link);
        expect(seen, what).toEqual(reads);
        const files = Object.values(answers).flatMap((answer) =>
            'url' in (answer as object) ? [(answer as { url: string }).url] : [],
        );
        links.push({
            what,
            url: `${ORIGIN}/s/${link.token}#${link.secret}`,
            password: link.password,
            answers,
            objects: Object.fromEntries(
                files.map((url) => [url, b64(stored.get(url.slice(STORE.length))!)]),
            ),
            reads,
        });
    }
    if (process.env.UPDATE_VISITED_LINKS)
        writeFileSync(FIXTURE, `${JSON.stringify({ links }, null, 4)}\n`);

    // The phones were tested with answers of this shape, saying as little of the linked item.
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { links: typeof links };
    expect(fixture.links.map(({ what, reads }) => ({ what, reads }))).toEqual(
        cases.map(({ what, reads }) => ({ what, reads })),
    );
    for (const [at, { answers }] of fixture.links.entries()) {
        // What lies side by side is read at once, so in no order.
        const asked = (said: object) =>
            Object.keys(said)
                .map((path) => path.replace(/[0-9a-f-]{36}/, '…'))
                .sort();
        expect(asked(answers)).toEqual(asked(links[at]!.answers));
        const { node } = answers['/links/open'] as { node: NodeView };
        const live = (links[at]!.answers['/links/open'] as { node: NodeView }).node;
        expect(Object.keys(node)).toEqual(Object.keys(live));
        for (const [said, linked] of [
            [answers, node.id],
            [links[at]!.answers, live.id],
        ] as const)
            for (const row of rowsOf(said))
                if (row.id === linked) expect(row).toMatchObject(TOLD_NOTHING);
    }
});

test('opens for somebody of the family whose browser has its member list and not yet the folder', async () => {
    const f: Family = await family();
    const { toFolder } = await drive(f.ws, f.member.userId, {
        ...f.top,
        key: await f.keyOf(f.top.id),
    });
    const { seen } = await visit(toFolder, await f.device({ opens: false }));
    expect(seen).toEqual(TRIP);
});

describe('of the linked item', () => {
    const inTheirOwn = async () => {
        const { userId, workspaceId } = await member();
        return drive(workspaceId, userId);
    };
    const inAFamilys = async () => {
        const f = await family();
        return drive(f.ws, f.member.userId, { ...f.top, key: await f.keyOf(f.top.id) });
    };
    test.each([
        // Somebody's own drive has one epoch until its first key change; a family's counts from the start.
        ['their own drive', inTheirOwn, 1],
        ['a family’s folder', inAFamilys, 2],
    ])(
        'no answer says where it lies in %s, nor how its key was sealed there, now or before',
        async (_where, made, atLeast) => {
            const { above, trip, inner, note, toFolder, toFile, locked } = await made();
            // As they are while a key change is under way.
            for (const { id } of [trip, note, inner])
                await db.$client.query(
                    `update drive_nodes set prev_key_envelope = $1, prev_key_epoch = 1, prev_parent_key_epoch = 1
                 where id = $2`,
                    [randomBytes(72), id],
                );
            const secrets = new Set<string>([above.id]);
            for (const { id } of [trip, note]) {
                const row = await rowOf(id);
                expect(row.parentKeyEpoch).toBeGreaterThanOrEqual(atLeast);
                secrets.add(b64(row.keyEnvelope!));
                secrets.add(b64(row.prevKeyEnvelope!));
            }
            for (const [link, linked] of [
                [toFolder, trip],
                [toFile, note],
                [locked, trip],
            ] as const) {
                const { answers } = await visit(link);
                const rows = rowsOf(answers);
                const told = rows.filter((row) => row.id === linked.id);
                // Opened, and then listed as the folder, as one above it, or with its address.
                expect(told.length).toBeGreaterThan(1);
                for (const row of told) expect(row).toMatchObject(TOLD_NOTHING);
                const sent = JSON.stringify(answers);
                for (const secret of secrets) expect(sent).not.toContain(secret);
            }
        },
    );

    test('what lies in it is told whole, since a visitor opens it by its folder', async () => {
        const { userId, workspaceId } = await member();
        const { trip, inner, toFolder } = await drive(workspaceId, userId);
        await db.$client.query(
            `update drive_nodes set prev_key_envelope = $1, prev_key_epoch = 1, prev_parent_key_epoch = 1
             where id = $2`,
            [randomBytes(72), inner.id],
        );
        const row = await rowOf(inner.id);
        const { answers } = await visit(toFolder);
        const told = rowsOf(answers).filter((each) => each.id === inner.id);
        // As a child, and as the folder listed.
        expect(told).toHaveLength(2);
        for (const each of told) {
            expect(each).toMatchObject({
                parentId: trip.id,
                parentKeyEpoch: trip.keyEpoch,
                keyEnvelope: b64(row.keyEnvelope!),
                prevKeyEnvelope: b64(row.prevKeyEnvelope!),
                prevKeyEpoch: 1,
                prevParentKeyEpoch: 1,
            });
            // It opens with the linked folder's key, which the link gave.
            await expect(
                openNodeKey(Buffer.from(each.keyEnvelope, 'base64url'), trip.key, {
                    workspaceId,
                    nodeId: inner.id,
                    parentId: trip.id,
                    parentKeyEpoch: each.parentKeyEpoch,
                    keyEpoch: each.keyEpoch,
                }),
            ).resolves.toEqual(inner.key);
        }
    });
});
