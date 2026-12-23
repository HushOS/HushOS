import { randomBytes } from 'node:crypto';
import { keptRepository } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import { metadataStatement } from '../../db/src/signatures';
import { closeDatabase, createTestFamily, resetDatabase, signerFor } from '../../db/test/helpers';
import { file, folder, keysOf, link, member, root, share, type Account } from '../test/fixtures';
import type { KeptConfirmation } from './api';
import { KEPT_CONFIRMS_PER_MINUTE, KEPT_READS_PER_MINUTE } from './protocol';
import * as server from './server';

/*
 * What is kept after a move or a rename (packages/db/src/kept.ts) is the owner's, or a family
 * manager's, to read and confirm. Nobody who came through a share or a link learns of it, from any
 * reply that carries an item or a feed, nor from a refusal.
 */

vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({
        presignGet: async (key: string) => `https://store.test/${key}`,
    }),
}));

const ADDRESS = '203.0.113.7';
const b64 = (bytes: Buffer) => bytes.toString('base64url');

let owner: Account;
let carol: Account;
let top: Awaited<ReturnType<typeof root>>;
let shared: Awaited<ReturnType<typeof folder>>;
let shareId: string;

beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    carol = await member();
    top = await root(owner);
    shared = await folder(owner, top);
    shareId = await share(owner, shared, carol, 'editor');
});
afterAll(closeDatabase);

const move = (by: Account, id: string, to: { id: string; keyEpoch: number }, more = {}) =>
    server.moveNode(by.userId, owner.workspaceId, id, {
        parentId: to.id,
        parentKeyEpoch: to.keyEpoch,
        keyEnvelope: b64(randomBytes(72)),
        ...more,
    });
function rename(
    by: Account,
    node: { id: string; kind: 'folder' | 'file'; keyEpoch: number },
    changeSeq?: number,
) {
    const metadataEnvelope = randomBytes(296);
    const { sign } = signerFor(by.userId);
    return server.renameNode(by.userId, owner.workspaceId, node.id, {
        metadataVersion: 1,
        keyEpoch: node.keyEpoch,
        changeSeq,
        metadataEnvelope: b64(metadataEnvelope),
        metadataSignature: b64(
            sign(
                metadataStatement({
                    workspaceId: owner.workspaceId,
                    nodeId: node.id,
                    kind: node.kind,
                    metadataVersion: 2,
                    metadataEnvelope,
                }),
            ),
        ),
    });
}

test('no reply to a grantee or a visitor carries anything of what is kept', async () => {
    const inner = await folder(owner, shared);
    const doc = await file(owner, inner);
    const was = {
        key: b64(doc.keyEnvelope!),
        name: b64(doc.metadataEnvelope!),
        innerKey: b64(inner.keyEnvelope!),
    };
    await move(carol, doc.id, shared);
    await move(carol, inner.id, shared);
    const renamed = await rename(carol, doc);
    const token = await link(owner, shared);
    const ws = owner.workspaceId;

    // The owner's device is told, and reads them: the rows the checks below are about exist.
    const own = await server.kept(owner.userId, ws);
    expect(own.items.find((item) => item.node.id === doc.id)).toMatchObject({
        keys: [{ keyEnvelope: was.key, parentId: inner.id, replacedBy: { id: carol.userId } }],
        names: [{ metadataEnvelope: was.name, metadataVersion: 1 }],
    });
    expect((await server.changes(owner.userId, ws, 0)).kept).toBe(true);

    const versions = await server.listVersions(carol.userId, ws, doc.id);
    const replies: Record<string, unknown> = {
        rename: renamed,
        move: await move(carol, doc.id, shared),
        children: await server.listChildren(carol.userId, ws, shared.id),
        'children of a moved folder': await server.listChildren(carol.userId, ws, inner.id),
        'shared with me': await server.listSharedWithMe(carol.userId),
        'the share’s feed': await server.shareChanges(carol.userId, shareId),
        versions,
        download: await server.downloadUrl(carol.userId, ws, versions.versions[0]!.id),
        'a refused move': await move(carol, doc.id, shared, { keyEpoch: 9_999 }).catch(
            (error: server.DriveError) => ({ code: error.code, data: error.data }),
        ),
        trash: await server.trashNode(carol.userId, ws, inner.id),
        'open a link': await server.openLink(token, ADDRESS),
        'a link’s folder': await server.linkChildren(token, ADDRESS, shared.id),
        'a link’s download': await server.linkDownloadUrl(token, ADDRESS, versions.versions[0]!.id),
    };
    for (const [what, reply] of Object.entries(replies)) {
        const said = JSON.stringify(reply);
        for (const envelope of Object.values(was))
            expect(said.includes(envelope), what).toBe(false);
        for (const field of ['kept', 'keys', 'names', 'steps', 'replacedBy'])
            expect(keysOf(reply).has(field), `${field} in ${what}`).toBe(false);
    }
    // Nor do their own routes say more than that there is no such workspace.
    const none = { code: 'not-found', status: 404 };
    await expect(server.kept(carol.userId, ws)).rejects.toMatchObject(none);
    await expect(
        server.confirmKept(carol.userId, ws, [
            { id: doc.id, changeSeq: 1, everyKeptKeyIsThePresentOne: true },
        ]),
    ).rejects.toMatchObject(none);
    expect(await keptRepository.anyKept(ws, owner.userId)).toBe(true);
});

test('a grantee can’t find the owner’s change number out by naming it', async () => {
    const doc = await folder(owner, shared);
    const tries = [doc.changeSeq!, doc.changeSeq! + 1].map((changeSeq) =>
        move(carol, doc.id, shared, { changeSeq }).catch((error: server.DriveError) => error.code),
    );
    expect(await Promise.all(tries)).toEqual(['invalid', 'invalid']);
    for (const changeSeq of [doc.changeSeq!, doc.changeSeq! + 1])
        await expect(rename(carol, doc, changeSeq)).rejects.toMatchObject({ code: 'invalid' });
    const done = await move(owner, doc.id, top, { changeSeq: doc.changeSeq! });
    expect(done.node.parentId).toBe(top.id);
});

test('a grantee past the limit is told who can clear it, and the owner isn’t held to it', async () => {
    const doc = await folder(owner, shared);
    await move(carol, doc.id, shared, { keyEpoch: doc.keyEpoch });
    await db.$client.query(
        `insert into drive_kept_keys
         select node_id, -n, workspace_id, key_envelope, key_epoch, parent_id, parent_key_epoch,
                replaced_by, by_other, repaired
         from drive_kept_keys, generate_series(1, 99) n`,
    );
    const refused = {
        code: 'owner-first',
        status: 409,
        message: expect.stringContaining(
            'owner or a family manager needs to open the latest HushOS',
        ),
    };
    await expect(move(carol, doc.id, shared)).rejects.toMatchObject(refused);
    await expect(rename(carol, { ...doc, kind: 'folder' })).rejects.toMatchObject(refused);
    await move(owner, doc.id, shared);
});

test('one account reads only so many pages a minute', async () => {
    for (let sent = 0; sent < KEPT_READS_PER_MINUTE; sent++)
        await server.kept(owner.userId, owner.workspaceId);
    await expect(server.kept(owner.userId, owner.workspaceId)).rejects.toMatchObject({
        status: 429,
    });
});

test('one account confirms only so many times a minute', async () => {
    const doc = await folder(owner, shared);
    const confirm = () =>
        server.confirmKept(owner.userId, owner.workspaceId, [
            { id: doc.id, changeSeq: doc.changeSeq!, everyKeptKeyIsThePresentOne: true },
        ]);
    for (let sent = 0; sent < KEPT_CONFIRMS_PER_MINUTE; sent++)
        expect((await confirm()).results[0]!.status).toBe('confirmed');
    await expect(confirm()).rejects.toMatchObject({ status: 429 });
});

describe('in a family’s folder', () => {
    /* A folder of a family the owner organizes and Carol is in, with its top folder. */
    async function familyFolder() {
        const { areaIds } = await createTestFamily({
            organizerId: owner.userId,
            members: [{ userId: carol.userId }],
        });
        const area = areaIds[0]!;
        await db.$client.query(
            `insert into workspace_keys
                 (workspace_id, user_id, key_version, wrapping_salt, wrapping_nonce, encrypted_key)
             select $1, user_id, key_version, wrapping_salt, wrapping_nonce, encrypted_key
             from workspace_keys`,
            [area],
        );
        const held = { ...owner, workspaceId: area };
        return { area, held, familyTop: await root(held) };
    }

    test('a member who doesn’t manage the family is told nothing, and refused both routes', async () => {
        const { area, held, familyTop } = await familyFolder();
        const doc = await folder(held, familyTop);
        await server.moveNode(carol.userId, area, doc.id, {
            parentId: familyTop.id,
            parentKeyEpoch: familyTop.keyEpoch,
            keyEnvelope: b64(randomBytes(72)),
            keyEpoch: doc.keyEpoch,
        });
        expect((await server.changes(owner.userId, area, 0)).kept).toBe(true);
        expect((await server.changes(carol.userId, area, 0)).kept).toBe(false);
        const refused = { code: 'forbidden', status: 403 };
        await expect(server.kept(carol.userId, area)).rejects.toMatchObject(refused);
        await expect(
            server.confirmKept(carol.userId, area, [
                { id: doc.id, changeSeq: 99, everyKeptKeyIsThePresentOne: true },
            ]),
        ).rejects.toMatchObject(refused);
        const [item] = (await server.kept(owner.userId, area)).items;
        const checked = { id: doc.id, changeSeq: item!.node.changeSeq! };
        // What the server can't see for itself, the device has to say.
        await expect(
            server.confirmKept(owner.userId, area, [checked as KeptConfirmation]),
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(
            await server.confirmKept(owner.userId, area, [
                { ...checked, everyKeptKeyIsThePresentOne: true },
            ]),
        ).toEqual({ results: [{ id: doc.id, status: 'confirmed' }] });
        expect((await server.changes(owner.userId, area, 0)).kept).toBe(false);

        // Nor may she set anything aside in a key change: each item she names is answered for itself.
        await server.startRotation(owner.userId, area, doc.id);
        const listed = await server.listChildren(owner.userId, area, familyTop.id);
        const changeSeq = listed.children.find((node) => node.id === doc.id)!.changeSeq!;
        expect(
            await server.freezeNodes(carol.userId, area, doc.id, [
                { id: doc.id, changeSeq },
                { id: familyTop.id, changeSeq: 1 },
            ]),
        ).toEqual({
            results: [
                { id: doc.id, status: 'forbidden' },
                { id: familyTop.id, status: 'forbidden' },
            ],
        });
    });

    /*
     * A key change gave the item a new key, and an app that saw it before wraps the one from then: what the item is
     * opened with has to stay as it is, or it never opens again. An app that names no key number at all could be doing
     * the same unseen, and is told to update.
     */
    test.each(['move', 'restore'] as const)(
        'a %s that wraps an old key, or doesn’t say which, leaves the item’s own in place',
        async (write) => {
            const { area, held, familyTop } = await familyFolder();
            const outer = await folder(held, familyTop);
            const doc = await folder(held, outer);
            if (write === 'restore')
                for (const { id } of [doc, outer]) await server.trashNode(owner.userId, area, id);
            const now = doc.keyEpoch + 1;
            await db.$client.query('update drive_nodes set key_epoch = $1 where id = $2', [
                now,
                doc.id,
            ]);
            const row = async () =>
                (await db.$client.query('select * from drive_nodes where id = $1', [doc.id])).rows;
            const before = await row();
            const send = (keyEpoch?: number) => {
                const wrapped = {
                    parentKeyEpoch: familyTop.keyEpoch,
                    keyEnvelope: b64(randomBytes(72)),
                    keyEpoch,
                };
                return write === 'move'
                    ? server.moveNode(owner.userId, area, doc.id, {
                          ...wrapped,
                          parentId: familyTop.id,
                      })
                    : server.restoreNode(owner.userId, area, doc.id, wrapped);
            };
            await expect(send(doc.keyEpoch)).rejects.toMatchObject({ code: 'stale', status: 409 });
            await expect(send()).rejects.toMatchObject({ code: 'unsupported', status: 426 });
            expect(await row()).toEqual(before);
            expect((await send(now)).node).toMatchObject({ parentId: familyTop.id, keyEpoch: now });
        },
    );
});
