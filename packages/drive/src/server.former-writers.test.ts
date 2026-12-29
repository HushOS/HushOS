import { randomBytes, randomUUID } from 'node:crypto';
import { generateKey } from '@hushos/crypto/drive';
import { SIZES } from '@hushos/crypto/sizes';
import { driveRepository, rotationsRepository } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import {
    accountIdentities,
    driveHistoryKeys,
    driveKeptKeys,
    driveKeptNames,
} from '../../db/src/schema';
import { deletesAccount } from '../../db/test/accounts';
import {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    holdOwnWorkspace,
    insertLegacyShare,
    replacedVersion2,
    resetDatabase,
    signerFor,
    unchecked,
} from '../../db/test/helpers';
import { versionsOf } from '../../db/test/history-device';
import { driveOf, rowOf, type Item } from '../../db/test/kept-device';
import * as signed from '../../db/test/signed';
import { file, member, root, type Account } from '../test/fixtures';
import { FORMER_WRITERS_PER_MINUTE, MAX_WRITER_RECORDS, WRITERS_PER_MINUTE } from './protocol';
import * as server from './server';

/*
 * The keys of who wrote something, or of those alone who deleted their account, as a client asks for them: by the
 * records, in a drive it can read, so many at a time. Whom a record names and who may ask about it is packages/db's (former-writers.test.ts).
 */

let maya: Account;
let ben: Account;
let ws: string;
let top: Awaited<ReturnType<typeof root>>;
let written: { nodeIds: string[]; versionIds: string[] };

beforeEach(async () => {
    await resetDatabase();
    [maya, ben] = [await member(), await member()];
    const { areaIds } = await createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: ben.userId }],
    });
    ws = areaIds[0]!;
    for (const { userId } of [maya, ben]) await holdOwnWorkspace({ userId, workspaceId: ws });
    top = await root({ ...maya, workspaceId: ws });
    const doc = await file({ ...ben, workspaceId: ws }, top);
    written = { nodeIds: [doc.id], versionIds: [doc.currentVersionId!] };
});
afterAll(closeDatabase);

test('the keys and links of a writer are handed over alike while they are there and once they are gone, and by the older route only then', async () => {
    await replacedVersion2(ben.userId);
    const keys = (await db.select().from(accountIdentities)).find(
        ({ userId }) => userId === ben.userId,
    );
    const b64 = (bytes: Buffer | null) => bytes!.toString('base64url');
    const his = {
        people: [
            {
                id: ben.userId,
                keyVersion: 2,
                identityVersion: 2,
                encryptionPublicKey: b64(keys!.encryptionPublicKey),
                signingPublicKey: b64(keys!.signingPublicKey),
                mlDsaPublicKey: b64(keys!.mlDsaPublicKey),
                kemPublicKey: b64(keys!.kemPublicKey),
                keysSignature: b64(keys!.keysSignature),
                links: [
                    expect.objectContaining({
                        oldKeyVersion: 1,
                        newKeyVersion: 2,
                        newSigningPublicKey: b64(keys!.signingPublicKey),
                    }),
                ],
            },
        ],
    };
    const ask = async () => [
        await server.recordWriters(maya.userId, ws, written),
        await server.formerWriters(maya.userId, ws, written),
    ];
    expect(await ask()).toEqual([his, { people: [] }]);
    expect(await deletesAccount(ben.userId)).toBe(true);
    expect(await ask()).toEqual([his, his]);
});

test.each([
    ['writers', server.recordWriters, WRITERS_PER_MINUTE, server.formerWriters],
    ['former writers', server.formerWriters, FORMER_WRITERS_PER_MINUTE, server.recordWriters],
] as const)(
    'asked for %s, who can read nothing in the drive is refused; so are none, too many at once and too many a minute',
    async (_, route, perMinute, other) => {
        const stranger = await createTestAccount();
        await expect(route(stranger.userId, ws, written)).rejects.toMatchObject({ status: 404 });
        const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
        const half = MAX_WRITER_RECORDS / 2;
        const ask = (nodeIds: string[], versionIds: string[]) =>
            route(maya.userId, ws, { nodeIds, versionIds });
        for (const [nodes, versions] of [
            [0, 0],
            [half, half + 1],
        ] as const)
            await expect(ask(ids(nodes), ids(versions))).rejects.toMatchObject({
                code: 'invalid',
                status: 400,
            });
        for (let sent = 0; sent < perMinute; sent += 1) await ask(ids(half), ids(half));
        await expect(ask(ids(1), [])).rejects.toMatchObject({ status: 429 });
        // Each counts its own.
        expect((await other(maya.userId, ws, written)).people).toBeDefined();
    },
    60_000,
);

/*
 * Records that stand beside a file's own: each of these people signed one of them, and is gone. The keys of whoever is
 * named in what the routes answer somebody with are theirs to ask for, and nobody else's.
 */
describe('somebody whom only a record beside a file’s own names', () => {
    const records = [
        // The name a member's batch replaced, the same as it is kept for a manager, and one a rename did.
        'name before',
        'replaced',
        'kept name',
        // The list of a key no device had, and the one another took the place of where none had it before.
        'list',
        'list before',
        // The list of a key everybody has, and the one before it; one signed twice in this change; and those of a file
        // the change hasn't come to, with nothing replaced.
        'list of a key that opens',
        'list before of a key that opens',
        'list before of a key that ended since',
        'list before of a file not reached',
        'list of a file not reached',
    ] as const;
    type Part = (typeof records)[number];
    let gone: Record<Part, string>;
    let editor: Account;
    let doc: Item;
    let other: Item;
    let run: { workspaceId: string; rootId: string; targetEpoch: number };

    const listBy = (userId: string) => ({
        listed: randomBytes(32),
        signerId: userId,
        signerKeyVersion: 1,
        signature: unchecked(signerFor(userId).sign(randomBytes(8))),
    });
    const listBefore = (part: Part) => {
        const { listed, signerId, signerKeyVersion, signature } = listBy(gone[part]);
        return {
            prevListed: listed,
            prevSignerId: signerId,
            prevSignerKeyVersion: signerKeyVersion,
            prevSignature: signature,
        };
    };
    /* A batch that gives these items new keys. */
    async function rekey(by: Account, items: Item[]) {
        const nodes = [];
        for (const { id } of items) {
            const row = await rowOf(id);
            nodes.push({
                id,
                changeSeq: row.changeSeq!,
                parentKeyEpoch: id === run.rootId ? row.parentKeyEpoch : run.targetEpoch,
                keyEnvelope: randomBytes(72),
                rotated: {
                    metadataEnvelope: randomBytes(100),
                    versions: (await versionsOf(id)).map((version) => ({
                        id: version.id,
                        contentKeyEnvelope: randomBytes(84),
                    })),
                    shares: [],
                    links: [],
                    unsealableLinks: [],
                },
            });
        }
        const done = await signed.rotateNodes({ ...run, userId: by.userId, nodes });
        expect(done.map(({ status }) => status)).toEqual(items.map(() => 'ok'));
    }

    beforeEach(async () => {
        const people: [Part, string][] = [];
        for (const part of records) {
            const { userId } = await member();
            await replacedVersion2(userId);
            expect(await deletesAccount(userId)).toBe(true);
            people.push([part, userId]);
        }
        gone = Object.fromEntries(people) as typeof gone;

        const drive = driveOf(ws, maya.userId);
        const folder = await drive.folder({ id: top.id, key: generateKey(), epoch: top.keyEpoch });
        [doc, other] = [await drive.file(folder), await drive.file(folder)];
        const started = await rotationsRepository.startRotation({
            workspaceId: ws,
            nodeId: folder.id,
            startedBy: ben.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        run = {
            workspaceId: ws,
            rootId: folder.id,
            targetEpoch: started.rotation.targetEpoch,
        };
        await rekey(ben, [folder, doc]);
        // After it: a share the batch doesn't seal again ends.
        editor = await member();
        await insertLegacyShare({
            workspaceId: ws,
            nodeId: folder.id,
            granterUserId: maya.userId,
            granteeUserId: editor.userId,
            role: 'editor',
            keyEpoch: run.targetEpoch,
            shareEnvelope: randomBytes(driveRepository.SHARE_ENVELOPE_BYTES),
        });
        await db.execute(
            `update drive_nodes set prev_metadata_signer = '${gone['name before']}' where id = '${doc.id}'`,
        );
        await db.execute(
            `update drive_replaced_parts set signer = '${gone.replaced}' where node_id = '${doc.id}'`,
        );
        expect(
            (await drive.rename({ ...doc, epoch: run.targetEpoch }, ben.userId, 'renamed')).status,
        ).toBe('ok');
        await db.update(driveKeptNames).set({ metadataSignerId: gone['kept name'] });
        const [entry, before, now] = [
            randomBytes(SIZES.historyEntry),
            doc.epoch,
            (await rowOf(doc.id)).keyEpoch,
        ];
        const ofDoc = { workspaceId: ws, nodeId: doc.id };
        await db.insert(driveHistoryKeys).values([
            { ...ofDoc, keyId: randomBytes(16), keyEpoch: before, ...listBy(gone.list) },
            {
                ...ofDoc,
                keyId: randomBytes(16),
                keyEpoch: now,
                keyEnvelope: entry,
                prevKeyEpoch: before,
                ...listBy(maya.userId),
                ...listBefore('list before'),
            },
            {
                ...ofDoc,
                keyId: randomBytes(16),
                keyEpoch: now,
                keyEnvelope: entry,
                prevKeyEpoch: before,
                prevKeyEnvelope: entry,
                ...listBy(gone['list of a key that opens']),
                ...listBefore('list before of a key that opens'),
            },
            {
                ...ofDoc,
                keyId: randomBytes(16),
                keyEpoch: now,
                ...listBy(maya.userId),
                ...listBefore('list before of a key that ended since'),
            },
            {
                workspaceId: ws,
                nodeId: other.id,
                keyId: randomBytes(16),
                keyEpoch: other.epoch,
                keyEnvelope: entry,
                prevKeyEpoch: other.epoch,
                ...listBy(gone['list of a file not reached']),
                ...listBefore('list before of a file not reached'),
            },
        ]);
    });

    /* Those of the people who are gone that anything the routes answer `who` with about the item names. */
    async function namedTo({ userId }: Account, { id }: Item) {
        const running = await driveRepository.activeRotation(db, ws);
        const items = async (page: Promise<{ items: { node: { id: string } }[] }>) =>
            (await page).items.filter(({ node }) => node.id === id);
        const nodes = async (page: Promise<{ nodes: { id: string }[] }>) =>
            (await page).nodes.filter((node) => node.id === id);
        const routes = [
            () => server.listHistory(userId, ws, id, undefined, true),
            () => items(server.kept(userId, ws, { item: id })),
            () => items(server.lookAt(userId, ws, { items: [id] })),
            () => items(server.replaced(userId, ws, { items: [id] })),
            ...(running
                ? [
                      () =>
                          nodes(
                              server.rotationWork(
                                  userId,
                                  ws,
                                  running.nodeId,
                                  null,
                                  undefined,
                                  true,
                              ),
                          ),
                      () => nodes(server.rotationItems(userId, ws, running.nodeId, [id], true)),
                  ]
                : []),
        ];
        let answers = '';
        for (const route of routes)
            try {
                answers += JSON.stringify(await route());
            } catch (error) {
                // Not theirs to ask.
                if (![403, 404].includes((error as server.DriveError).status)) throw error;
            }
        return records.filter((part) => answers.includes(gone[part]));
    }
    /* Whom each is told of, by the routes and so by the lookup. */
    async function told(item: Item) {
        const out: Record<string, readonly Part[]> = {};
        for (const [name, who] of Object.entries({ manager: maya, member: ben, editor })) {
            const { people } = await server.formerWriters(
                who.userId,
                ws,
                { nodeIds: [item.id], versionIds: [] },
                true,
            );
            out[name] = records.filter((part) => people.some(({ id }) => id === gone[part]));
            expect(out[name], name).toEqual(await namedTo(who, item));
        }
        return out;
    }
    const inWork = ['name before', 'list', 'list before'] as const;
    /* With the list of every past key, whether or not its key opens. */
    const kept = [
        'name before',
        'replaced',
        'kept name',
        'list',
        'list of a key that opens',
    ] as const;
    const withWork = records.filter((part) => [...inWork, ...kept].some((each) => each === part));
    const finish = async () => {
        // Its past key goes first, which a batch would have to bring along.
        await db.execute(`delete from drive_history_keys where node_id = '${other.id}'`);
        await rekey(maya, [other]);
        expect(await rotationsRepository.finishRotation(run)).toBe(true);
    };

    test('is told of to a member by the work of a key change while it runs, and to a manager by what is kept', async () => {
        expect(await told(doc)).toEqual({ manager: withWork, member: inWork, editor: [] });
        expect(await told(other)).toEqual({ manager: [], member: [], editor: [] });
        await finish();
        expect(await told(doc)).toEqual({ manager: kept.slice(1), member: [], editor: [] });
    });

    test('is told of to no member once the file is set aside, until a change is started for it', async () => {
        const { keyEpoch, parentId, parentKeyEpoch } = await rowOf(doc.id);
        await db.insert(driveKeptKeys).values({
            workspaceId: ws,
            nodeId: doc.id,
            replacedSeq: 1,
            keyEnvelope: randomBytes(72),
            keyEpoch,
            parentId: parentId!,
            parentKeyEpoch,
            byOther: false,
            repaired: false,
            frozen: true,
        });
        expect(await told(doc)).toEqual({ manager: kept, member: [], editor: [] });
        await finish();
        expect(await told(doc)).toEqual({ manager: kept, member: [], editor: [] });
        const again = await rotationsRepository.startRotation({
            workspaceId: ws,
            nodeId: doc.id,
            startedBy: maya.userId,
            frozen: true,
        });
        expect(again.status).toBe('ok');
        expect(await told(doc)).toEqual({ manager: withWork, member: inWork, editor: [] });
    });
});
