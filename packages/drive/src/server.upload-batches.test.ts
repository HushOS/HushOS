import { randomBytes, randomUUID } from 'node:crypto';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import { metadataStatement, versionStatement } from '../../db/src/signatures';
import {
    closeDatabase,
    createTestFamily,
    holdOwnWorkspace,
    insertLegacyShare,
    lockObserver,
    resetDatabase,
    setTestMember,
    signerFor,
} from '../../db/test/helpers';
import {
    epoch,
    file,
    folder,
    link,
    member,
    minted,
    root,
    share,
    uploadInput,
    type Account,
} from '../test/fixtures';
import type { UploadBegunView, UploadLandedView, UploadRefusedView } from './api';
import { finishUploads } from './finish-uploads';
import { deleteObjects, expireUploads } from './jobs';
import * as server from './server';
import type { ObjectStore } from './storage';

/*
 * A phone's backup, sent while nobody watches: up to 50 files at once into a folder the person chose,
 * with who may open it as they agreed (docs/photos-design.md 3.3). No photo may show up where somebody
 * can open it whom they haven't said yes to, however and whenever that came about; and what was
 * refused must not have to be sent again.
 */

const MiB = 1024n * 1024n;
const GiB = 1024n * MiB;
const HOUR = 3600_000;
/* What happens while the store works, what it was asked to finish, and what it was told to drop. */
const store = vi.hoisted(() => ({
    meanwhile: async () => {},
    opening: async () => {},
    opened: [] as string[],
    finished: [] as string[],
    dropped: [] as string[],
    ttls: new Set<number>(),
    broken: new Set<string>(),
}));
vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({
        createMultipart: async (key: string) => {
            store.opened.push(key);
            await store.opening();
            return `multipart-${key}`;
        },
        abortMultipart: async (key: string) => void store.dropped.push(key),
        completeMultipart: async (key: string) => {
            store.finished.push(key);
            await store.meanwhile();
            if (store.broken.has(key)) throw new Error('The store is away.');
            return { size: 1024 * 1024 };
        },
        presignPart: async (
            key: string,
            _id: string,
            part: number,
            _length: number,
            ttl: number,
        ) => {
            store.ttls.add(ttl);
            return `https://store.test/${key}?part=${part}`;
        },
    }),
}));

type Node = { id: string; keyEpoch: number };
let owner: Account;
let sam: Account;
/* My files > Pictures > Photos > 2026, and a folder beside them that Sam can open. */
let top: Node;
let pictures: Node;
let photos: Node;
let year: Node;
let beside: Node;

beforeEach(async () => {
    await resetDatabase();
    store.meanwhile = async () => {};
    store.opening = async () => {};
    for (const list of [store.opened, store.finished, store.dropped]) list.length = 0;
    store.ttls.clear();
    store.broken.clear();
    owner = await member();
    sam = await member();
    top = await root(owner);
    pictures = await folder(owner, top);
    photos = await folder(owner, pictures);
    year = await folder(owner, photos);
});
afterAll(closeDatabase);

const yes = (...who: string[]) => driveRepository.audienceDigest(who).toString('base64url');
const samToo = () => `person:${sam.userId}`;
const b64 = (bytes: Buffer) => bytes.toString('base64url');
const PARTS = [{ partNumber: 1, etag: 'e' }];

type BatchFile = Parameters<typeof server.beginUploads>[2]['files'][number];
async function photo(into: Node = year, drive = owner, by = drive): Promise<BatchFile> {
    const { node, ...rest } = await uploadInput(by, drive, into);
    const { parentId: _batch, ...kept } = node;
    return { ...rest, node: kept };
}
/* A new version of `old`, a file in the year's folder. */
async function versionOf(old: Awaited<ReturnType<typeof file>>): Promise<BatchFile> {
    const { node: _new, ...rest } = await uploadInput(owner, owner, year);
    const statement = versionStatement({
        workspaceId: owner.workspaceId,
        nodeId: old.id,
        versionId: rest.versionId,
        objectId: rest.objectId,
        contentSuite: 3,
        contentKeyEnvelope: Buffer.from(rest.contentKeyEnvelope, 'base64url'),
    });
    return {
        ...rest,
        versionSignature: b64(signerFor(owner.userId).sign(statement)),
        node: {
            existing: true,
            id: old.id,
            keyEpoch: old.keyEpoch,
            expectedVersionId: old.currentVersionId!,
        },
    };
}
const begin = async (files: BatchFile[], audience = yes(), into: Node = year, drive = owner) =>
    (
        await server.beginUploads(owner.userId, drive.workspaceId, {
            parentId: into.id,
            audience,
            files,
        })
    ).results;
const begun = (answer: UploadBegunView | UploadRefusedView | undefined) => {
    if (answer?.status !== 'begun') throw new Error(`Not begun: ${JSON.stringify(answer)}`);
    return answer.upload;
};
/* One photo sent and waiting to be finished. */
const sent = async (audience = yes(), into: Node = year, drive = owner) =>
    begun((await begin([await photo(into, drive, owner)], audience, into, drive))[0]).id;
const complete = async (id: string, audience = yes(), drive = owner, by = owner) =>
    (await server.completeUploads(by.userId, drive.workspaceId, [{ id, audience, parts: PARTS }]))
        .results[0]! as UploadLandedView | UploadRefusedView;
/* What gives a waiting upload new keys, as a new file in `into`. */
async function newKeys(id: string, into: Node, drive = owner) {
    const upload = (await driveRepository.getUpload(drive.workspaceId, id))!;
    const node = minted('node', drive.workspaceId);
    const { sign } = signerFor(owner.userId);
    const at = { workspaceId: drive.workspaceId, nodeId: node.id };
    const metadata = randomBytes(24 + 256 + 16);
    const content = randomBytes(84);
    return {
        mode: 'sibling' as const,
        node: {
            id: node.id,
            idSeed: node.seed,
            parentId: into.id,
            keyEpoch: await epoch(drive.workspaceId),
            parentKeyEpoch: into.keyEpoch,
            keyEnvelope: b64(randomBytes(72)),
            metadataEnvelope: b64(metadata),
            metadataSignature: b64(
                sign(
                    metadataStatement({
                        ...at,
                        kind: 'file',
                        metadataVersion: 1,
                        metadataEnvelope: metadata,
                    }),
                ),
            ),
        },
        contentKeyEnvelope: b64(content),
        versionSignature: b64(
            sign(
                versionStatement({
                    ...at,
                    versionId: upload.versionId,
                    objectId: upload.objectId!,
                    contentSuite: 3,
                    contentKeyEnvelope: content,
                }),
            ),
        ),
    };
}
const shown = async (into: Node = year, drive = owner) =>
    (await server.listChildren(owner.userId, drive.workspaceId, into.id)).children.length;
async function storage(drive = owner) {
    const figures = await driveRepository.getStorage(drive.workspaceId);
    return { used: figures!.used, reserved: figures!.reserved };
}
const RESERVED = { used: 0n, reserved: MiB };
const NOTHING = { used: 0n, reserved: 0n };
const until = (answer: UploadLandedView | UploadRefusedView) =>
    new Date((answer as UploadRefusedView).data!.keptUntil!).getTime();
const row = async (id: string, drive = owner) =>
    (await driveRepository.getUpload(drive.workspaceId, id))! as driveRepository.UploadRow;

const moved = async () => {
    await server.moveNode(owner.userId, owner.workspaceId, photos.id, {
        parentId: beside.id,
        parentKeyEpoch: beside.keyEpoch,
        keyEnvelope: b64(randomBytes(72)),
    });
    return samToo();
};
const linked = async (node: Node) => {
    await link(owner, node);
    const [made] = (await server.listSharedByMe(owner.userId)).links.filter(
        (one) => one.node.id === node.id,
    );
    return `link:${made!.id}`;
};
/* Every way more people come to open the year's folder, and who they are then. */
const openings: [string, () => Promise<string>][] = [
    ['the folder shared', async () => (await share(owner, year, sam, 'viewer'), samToo())],
    [
        'a folder above it shared',
        async () => (await share(owner, pictures, sam, 'editor'), samToo()),
    ],
    ['a link to the folder', () => linked(year)],
    ['a link to a folder above it', () => linked(pictures)],
    ['a folder above it moved into a shared one', moved],
];
const shareBeside = async () => {
    beside = await folder(owner, top);
    await share(owner, beside, sam, 'viewer');
};

describe('beginning', () => {
    test.each(openings)(
        '%s before: nothing begins, and who can open it is said',
        async (_how, open) => {
            await shareBeside();
            const who = await open();
            const [answer] = await begin([await photo()]);
            expect(answer).toMatchObject({
                status: 'refused',
                code: 'audience-changed',
                data: { audience: [who] },
            });
            expect(store.opened).toEqual([]);
            expect(await storage()).toEqual(NOTHING);
            // The person says yes to exactly that.
            begun((await begin([await photo()], yes(who)))[0]);
        },
    );

    test.each(openings)('%s while the store opens the upload: the same', async (_how, open) => {
        await shareBeside();
        store.opening = async () => {
            store.opening = async () => {};
            await open();
        };
        const [answer] = await begin([await photo()]);
        expect(answer).toMatchObject({ code: 'audience-changed' });
        expect(store.dropped).toEqual(store.opened);
        expect(await storage()).toEqual(NOTHING);
    });

    test('someone who writes through a share is refused, and told nothing of who else can open it', async () => {
        const erik = await member();
        await share(owner, year, sam, 'editor');
        await share(owner, year, erik, 'viewer');
        const files = [await photo(year, owner, sam)];
        const asked = { parentId: year.id, files };
        for (const audience of [yes(), yes(samToo(), `person:${erik.userId}`)]) {
            const answer = await server
                .beginUploads(sam.userId, owner.workspaceId, { ...asked, audience })
                .catch((error: unknown) => error);
            expect(answer).toMatchObject({ code: 'not-found', status: 404, data: undefined });
        }
        expect(store.opened).toEqual([]);
    });

    test('a new version of a file with people of its own needs a yes to them too', async () => {
        const shared = await file(owner, year);
        await share(owner, shared, sam, 'viewer');
        expect((await begin([await versionOf(shared)]))[0]).toMatchObject({
            code: 'audience-changed',
            data: { audience: [samToo()] },
        });
        const upload = begun((await begin([await versionOf(shared)], yes(samToo())))[0]);
        expect(await complete(upload.id, yes(samToo()))).toMatchObject({
            status: 'completed',
            node: { id: shared.id },
        });
    });

    test('one bad file stops none of the others, each answered in its place', async () => {
        const files = [await photo(), await photo(), await photo()];
        files[1]!.versionSignature = files[0]!.versionSignature;
        const answers = await begin(files);
        expect(answers.map((answer) => answer.id)).toEqual(files.map((one) => one.versionId));
        expect(answers.map((answer) => answer.status)).toEqual(['begun', 'refused', 'begun']);
        expect(answers[1]).toMatchObject({ code: 'bad-signature' });
        expect(store.dropped).toEqual([`ws/${owner.workspaceId}/${files[1]!.objectId}`]);
        expect((await storage()).reserved).toBe(2n * MiB);
    });

    test('sent again, its answer lost: the same uploads, nothing reserved twice', async () => {
        const files = [await photo(), await photo()];
        const first = (await begin(files)).map((answer) => begun(answer).id);
        await complete(first[0]!);
        const again = await begin(files);
        expect(again.map((answer) => begun(answer).id)).toEqual(first);
        // The finished one says so, and offers nothing to send.
        expect(again[0]).toMatchObject({ upload: { status: 'completed' }, parts: [] });
        expect(again[1]).toMatchObject({ upload: { status: 'open' }, parts: [{ partNumber: 1 }] });
        expect(store.opened).toHaveLength(2);
        expect(await storage()).toEqual({ used: MiB, reserved: MiB });
    });

    test('its uploads last two and a half days and their addresses half a day; one alone, as before', async () => {
        const hours = (at: string) => Math.round((new Date(at).getTime() - Date.now()) / HOUR);
        const [answer] = await begin([await photo()]);
        const upload = begun(answer);
        expect(hours(upload.expiresAt)).toBe(60);
        expect(hours((answer as UploadBegunView).urlExpiresAt)).toBe(12);
        await server.uploadPartUrls(owner.userId, owner.workspaceId, upload.id, 1, 1);
        expect([...store.ttls]).toEqual([12 * 3600]);
        store.ttls.clear();
        const alone = await server.beginUpload(
            owner.userId,
            owner.workspaceId,
            await uploadInput(owner, owner, year),
        );
        expect(hours(alone.upload.expiresAt)).toBe(24);
        expect([...store.ttls]).toEqual([3600]);
    });

    describe('a large file sent in lots', () => {
        /* `id` as if it had been begun `ago` hours before now, with `left` hours to go. */
        const age = (id: string, ago: number, left: number) =>
            db.$client.query(
                `update drive_uploads set created_at = now() - make_interval(mins => $2),
                                          expires_at = now() + make_interval(mins => $3) where id = $1`,
                [id, ago * 60, left * 60],
            );
        const row = async (id: string) => (await driveRepository.getUpload(owner.workspaceId, id))!;
        const left = async (id: string) =>
            Math.round(((await row(id)).expiresAt.getTime() - Date.now()) / HOUR);
        const more = (id: string, by = owner) =>
            server.uploadPartUrls(by.userId, owner.workspaceId, id, 1, 1);

        test('has sixty hours again with each, and keeps its place', async () => {
            const id = await sent();
            await age(id, 50, 10);
            const before = await storage();
            const answer = await more(id);
            expect(await left(id)).toBe(60);
            expect(answer.uploadExpiresAt).toBe((await row(id)).expiresAt.toISOString());
            expect(await storage()).toEqual(before);
        });

        test('ends seven days after it began, whatever is asked for', async () => {
            const id = await sent();
            await age(id, 6 * 24, 5);
            await more(id);
            await more(id);
            expect(await left(id)).toBe(24);
            await age(id, 7 * 24, 0);
            await expect(more(id)).rejects.toMatchObject({ code: 'expired' });
            await run();
            expect(await driveRepository.getUpload(owner.workspaceId, id)).toBeNull();
            expect((await storage()).reserved).toBe(0n);
        });

        test('nobody else keeps it open, though they may add to the folder', async () => {
            const id = await sent();
            await age(id, 50, 10);
            await share(owner, year, sam, 'editor');
            const { uploadExpiresAt } = await more(id, sam);
            expect(await left(id)).toBe(10);
            expect(uploadExpiresAt).toBe((await row(id)).expiresAt.toISOString());
        });

        test('one begun alone has a day again, and only for whoever began it', async () => {
            const { upload } = await server.beginUpload(
                owner.userId,
                owner.workspaceId,
                await uploadInput(owner, owner, year),
            );
            await age(upload.id, 20, 4);
            await share(owner, year, sam, 'editor');
            await more(upload.id, sam);
            expect(await left(upload.id)).toBe(4);
            await more(upload.id);
            expect(await left(upload.id)).toBe(24);
        });

        test('nobody whose access ended as they asked, and no move, gets more time', async () => {
            await share(owner, year, sam, 'editor');
            const { upload } = await server.beginUpload(
                sam.userId,
                owner.workspaceId,
                await uploadInput(sam, owner, year),
            );
            await age(upload.id, 20, 4);
            // Past the look at their access, as the share ends.
            await db.$client.query('update drive_shares set revoked_at = now()');
            const longer = (by: Account) =>
                driveRepository.extendUpload(owner.workspaceId, upload.id, by.userId, {
                    hours: 24,
                    most: 168,
                });
            await longer(sam);
            expect(await left(upload.id)).toBe(4);
            // Under the row's rules of a move out of another drive.
            const moved = await server.beginUpload(
                owner.userId,
                owner.workspaceId,
                await uploadInput(owner, owner, year),
            );
            await age(moved.upload.id, 20, 4);
            await db.$client.query(
                `update drive_uploads set move_workspace_id = $2, move_node_id = $3, move_version_id = $3,
                    move_change_seq = 1, move_freed_bytes = 0, move_by = $4 where id = $1`,
                [moved.upload.id, sam.workspaceId, randomUUID(), owner.userId],
            );
            await more(moved.upload.id);
            expect(await left(moved.upload.id)).toBe(4);
        });

        test('time is counted from when the lock is had: one that ended in the wait stays ended', async () => {
            const [ended, open] = [await sent(), await sent()];
            const held = lockObserver();
            /* More is asked for, and waits for the lock held here. */
            const asks = async (id: string) => {
                await held.query('begin');
                await held.query('select 1 from workspaces where id = $1 for update', [
                    owner.workspaceId,
                ]);
                const answer = more(id).then(
                    () => null,
                    (error: unknown) => error,
                );
                await vi.waitFor(async () => {
                    expect(await held.waitingOn('workspaces')).toBe(true);
                });
                return { answer };
            };
            try {
                const first = await asks(ended);
                await held.query(
                    'update drive_uploads set expires_at = clock_timestamp() where id = $1',
                    [ended],
                );
                await held.query('commit');
                expect(await first.answer).toMatchObject({ code: 'expired' });
                const second = await asks(open);
                const [had] = (await held.query('select clock_timestamp() as at')) as {
                    at: Date;
                }[];
                await held.query('commit');
                expect(await second.answer).toBeNull();
                expect((await row(open)).expiresAt.getTime()).toBeGreaterThanOrEqual(
                    had!.at.getTime() + 60 * 3600_000,
                );
            } finally {
                await held.end();
            }
        });

        test('one that ended meanwhile stays ended', async () => {
            const longer = (id: string) =>
                driveRepository.extendUpload(owner.workspaceId, id, owner.userId, {
                    hours: 60,
                    most: 168,
                });
            // The sweep may have it in hand as it is asked for.
            const over = await sent();
            await age(over, 61, -1);
            await longer(over);
            expect(await left(over)).toBe(-1);
            // Kept for its uploader's yes: three days from the refusal, and no longer.
            const kept = await sent();
            await share(owner, year, sam, 'viewer');
            await complete(kept);
            const until = (await row(kept)).expiresAt;
            await longer(kept);
            await expect(more(kept)).rejects.toMatchObject({ code: 'conflict' });
            expect((await row(kept)).expiresAt).toEqual(until);
        });

        test.each(['aborted', 'completing', 'completed'])(
            '%s while more is asked for: no addresses, and the sender hears which',
            async (status) => {
                const id = await sent();
                const held = lockObserver();
                try {
                    await held.query('begin');
                    await held.query(
                        `update drive_uploads set status = $2,
                            completing_at = case when $2 = 'completing' then now() end where id = $1`,
                        [id, status],
                    );
                    const asked = more(id);
                    asked.catch(() => {});
                    await vi.waitFor(async () => {
                        expect(await held.waitingOn('drive_uploads')).toBe(true);
                    });
                    await held.query('commit');
                    await expect(asked).rejects.toMatchObject({
                        code: 'conflict',
                        data: { status },
                    });
                } finally {
                    await held.end();
                }
            },
        );

        test.each(['given more time', 'being finished'])(
            'the sweep leaves one alone that is %s as it comes to it',
            async (what) => {
                const id = await sent();
                await age(id, 61, -1);
                const held = lockObserver();
                try {
                    await held.query('begin');
                    // Asked for in time, and not written yet as the sweep makes its list.
                    await held.query(
                        what === 'being finished'
                            ? `update drive_uploads set status = 'completing', completing_at = now() where id = $1`
                            : `update drive_uploads set expires_at = now() + interval '60 hours' where id = $1`,
                        [id],
                    );
                    const swept = run();
                    await vi.waitFor(async () => {
                        expect(await held.waitingOn('drive_uploads')).toBe(true);
                    });
                    await held.query('commit');
                    expect(await swept).toMatchObject({ expired: { examined: 1, aborted: 0 } });
                } finally {
                    await held.end();
                }
                expect((await row(id)).status).not.toBe('aborted');
                expect((await storage()).reserved).toBeGreaterThan(0n);
            },
        );

        test('no more time during a pause, nor for someone who left; the addresses still come', async () => {
            const { area, groupId, summer, family } = await summerFolder();
            const id = await sent(yes(family), summer, area);
            const its = async () =>
                (await driveRepository.getUpload(area.workspaceId, id))!.expiresAt.toISOString();
            const ask = () => server.uploadPartUrls(area.userId, area.workspaceId, id, 1, 1);
            await age(id, 50, 10);
            const end = await its();
            await db.$client.query(
                `insert into group_holds (group_id, user_id, expires_at) values ($1, $2, now() + interval '1 day')`,
                [groupId, area.userId],
            );
            const paused = await ask();
            expect(paused.uploadExpiresAt).toBe(end);
            expect(paused.parts).toHaveLength(1);
            expect(await its()).toBe(end);
            await db.$client.query('delete from group_holds');
            await ask();
            expect(await its()).not.toBe(end);
            // Gone between the look at their access and the time they'd be given.
            await age(id, 50, 10);
            const then = await its();
            await setTestMember({ groupId, userId: area.userId, state: 'left' });
            await driveRepository.extendUpload(area.workspaceId, id, area.userId, {
                hours: 60,
                most: 168,
            });
            expect(await its()).toBe(then);
        });
    });

    test('a file named twice, or more than fifty: nothing begins', async () => {
        const one = await photo();
        const many = Array.from({ length: 51 }, () => ({ ...one, versionId: randomUUID() }));
        for (const files of [[one, one], many, []])
            await expect(begin(files)).rejects.toMatchObject({ code: 'invalid' });
        expect(store.opened).toEqual([]);
    });

    test('a folder that is gone is said of the whole batch', async () => {
        const files = [await photo()];
        await server.trashNode(owner.userId, owner.workspaceId, year.id);
        expect((await begin(files))[0]).toMatchObject({ code: 'parent-trashed' });
        await server.purgeNode(owner.userId, owner.workspaceId, year.id);
        await expect(begin(files)).rejects.toMatchObject({ code: 'not-found', status: 404 });
    });
});

describe('finishing', () => {
    test('nobody else can open it: the photo lands', async () => {
        expect(await complete(await sent())).toMatchObject({
            status: 'completed',
            published: true,
        });
        expect(await shown()).toBe(1);
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });
    });

    describe.each(openings)('%s', (_how, open) => {
        test.each([
            ['after it began', (change: () => Promise<unknown>) => change()],
            [
                'while the store finishes it',
                async (change: () => Promise<unknown>) => {
                    store.meanwhile = async () => {
                        store.meanwhile = async () => {};
                        await change();
                    };
                },
            ],
        ])('%s: kept, and shown to nobody until there is a yes', async (_when, at) => {
            await shareBeside();
            const id = await sent();
            let who = '';
            await at(async () => {
                who = await open();
            });
            const answer = await complete(id);
            expect(answer).toMatchObject({
                status: 'refused',
                code: 'audience-changed',
                data: { audience: [who] },
            });
            expect(Math.round((until(answer) - Date.now()) / HOUR)).toBe(72);
            expect(await shown()).toBe(0);
            expect(await storage()).toEqual(RESERVED);
            // The old yes again changes nothing, the waiting time included.
            const still = await complete(id);
            expect(still).toMatchObject({ code: 'audience-changed' });
            expect(until(still)).toBe(until(answer));
            expect(await shown()).toBe(0);
            // The new one finishes it, with nothing sent again.
            expect(await complete(id, yes(who))).toMatchObject({ status: 'completed' });
            expect(await shown()).toBe(1);
            expect(store.opened).toHaveLength(1);
            expect(await storage()).toEqual({ used: MiB, reserved: 0n });
        });
    });

    test('a share saved while the photo waits for the folder’s lock is seen', async () => {
        const id = await sent();
        const other = lockObserver();
        store.meanwhile = async () => {
            await other.query('begin');
            await other.query('select 1 from workspaces where id = $1 for no key update', [
                owner.workspaceId,
            ]);
            await other.query(
                `insert into drive_shares (workspace_id, node_id, granter_user_id, grantee_user_id, role, key_epoch, share_envelope)
                 values ($1, $2, $3, $4, 'viewer', $5, $6)`,
                [
                    owner.workspaceId,
                    photos.id,
                    owner.userId,
                    sam.userId,
                    photos.keyEpoch,
                    randomBytes(4565),
                ],
            );
            setTimeout(() => void other.query('commit'), 300);
        };
        expect(await complete(id)).toMatchObject({ code: 'audience-changed' });
        expect(await shown()).toBe(0);
        await other.end();
    });

    test('fewer people than agreed: refused with who is left, and finished with that', async () => {
        const shareId = await share(owner, year, sam, 'viewer');
        const id = await sent(yes(samToo()));
        await server.revokeShare(owner.userId, owner.workspaceId, shareId);
        expect(await complete(id, yes(samToo()))).toMatchObject({
            code: 'audience-changed',
            data: { audience: [] },
        });
        expect(await complete(id)).toMatchObject({ status: 'completed' });
    });

    test('a link past its end date counts for nothing, and counts again once that is moved', async () => {
        const who = await linked(year);
        const linkId = who.slice('link:'.length);
        const end = (at: number) =>
            server.updateLink(owner.userId, owner.workspaceId, linkId, {
                keyEpoch: year.keyEpoch,
                expiresAt: new Date(Date.now() + at).toISOString(),
            });
        await db.$client.query(
            `update drive_links set expires_at = now() - interval '1 minute' where id = $1`,
            [linkId],
        );
        const id = await sent();
        await end(HOUR);
        expect(await complete(id)).toMatchObject({
            code: 'audience-changed',
            data: { audience: [who] },
        });
        // Another role, another end date: the same people.
        await end(2 * HOUR);
        expect(await complete(id, yes(who))).toMatchObject({ status: 'completed' });
    });

    test('through the single route too, by what was agreed at the start', async () => {
        const id = await sent();
        await share(owner, year, sam, 'viewer');
        await expect(
            server.completeUpload(owner.userId, owner.workspaceId, id, PARTS),
        ).rejects.toMatchObject({ code: 'audience-changed', status: 409 });
        // And that route has no way to give another yes.
        await expect(
            server.completeUpload(owner.userId, owner.workspaceId, id, PARTS),
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(await shown()).toBe(0);
    });

    test('a yes in a request that is refused for its name record counts for nothing', async () => {
        const id = await sent();
        await share(owner, year, sam, 'viewer');
        const name = {
            metadataVersion: 1,
            keyEpoch: 1,
            metadataEnvelope: b64(randomBytes(24 + 256 + 16)),
            metadataSignature: b64(randomBytes(64)),
        };
        const { results } = await server.completeUploads(owner.userId, owner.workspaceId, [
            { id, audience: yes(samToo()), parts: PARTS, name },
        ]);
        expect(results).toMatchObject([{ code: 'bad-signature' }]);
        await expect(
            server.completeUpload(owner.userId, owner.workspaceId, id, PARTS),
        ).rejects.toMatchObject({ code: 'audience-changed' });
        expect(await shown()).toBe(0);
    });

    test('an upload begun alone can’t be finished in a batch', async () => {
        const { upload } = await server.beginUpload(
            owner.userId,
            owner.workspaceId,
            await uploadInput(owner, owner, year),
        );
        expect(await complete(upload.id)).toMatchObject({ code: 'invalid' });
        expect((await row(upload.id)).status).toBe('open');
    });

    test('one the store fails for stops none of the others, and goes through when sent again', async () => {
        const files = [await photo(), await photo(), await photo()];
        const ids = (await begin(files)).map((answer) => begun(answer).id);
        store.broken.add(`ws/${owner.workspaceId}/${files[1]!.objectId}`);
        const all = () =>
            server.completeUploads(
                owner.userId,
                owner.workspaceId,
                ids.map((id) => ({ id, audience: yes(), parts: PARTS })),
            );
        const { results } = await all();
        expect(results.map((answer) => answer.id)).toEqual(ids);
        expect(results.map((answer) => answer.status)).toEqual([
            'completed',
            'refused',
            'completed',
        ]);
        expect(results[1]).toMatchObject({ code: 'unavailable' });
        store.broken.clear();
        expect((await all()).results).toMatchObject([
            { status: 'completed', published: false },
            { status: 'completed', published: true },
            { status: 'completed', published: false },
        ]);
        expect(await shown()).toBe(3);
    });
});

/*
 * A photo landed, the phone never heard of it, and somebody deleted it for good before the phone
 * asked again. "Not found" would have it sent a second time: back in the folder it was deleted from.
 */
describe('deleted for good before the phone heard that it landed', () => {
    const deleted = async (id: string, drive = owner, node?: string) => {
        const gone = node ?? (await row(id, drive)).nodeId;
        await server.trashNode(owner.userId, drive.workspaceId, gone);
        await server.purgeNode(owner.userId, drive.workspaceId, gone);
    };
    const LANDED = { status: 'completed', published: false, node: null };
    const everything = async () =>
        Promise.all(
            [
                'drive_uploads',
                'drive_nodes',
                'file_versions',
                'workspaces',
                'drive_object_deletions',
            ].map(async (table) => (await db.$client.query(`select * from ${table}`)).rows),
        );

    test('the one who sent it is told that it had, and nothing changes by that', async () => {
        const id = await sent();
        await complete(id);
        await deleted(id);
        const before = await everything();
        expect(await complete(id)).toMatchObject({ id, ...LANDED });
        // Asked without an audience, as a single upload is: as before.
        expect(await driveRepository.startCompleting(owner.workspaceId, id, owner.userId)).toEqual({
            status: 'not-found',
        });
        expect(await everything()).toEqual(before);
        expect(await storage()).toEqual(NOTHING);
    });

    test('with the folder it was in as well, before the job got to what is in there', async () => {
        const id = await sent();
        await complete(id);
        await deleted(id, owner, photos.id);
        expect(await complete(id)).toMatchObject(LANDED);
    });

    test('in the Trash it is still the file it became', async () => {
        const id = await sent();
        const landed = (await complete(id)) as UploadLandedView;
        await server.trashNode(owner.userId, owner.workspaceId, landed.node!.id);
        expect(await complete(id)).toMatchObject({
            status: 'completed',
            published: false,
            node: { id: landed.node!.id },
        });
    });

    test('one that never landed is not found, and goes again', async () => {
        const [cancelled, inside] = [await sent(), await sent()];
        await server.abortUpload(owner.userId, owner.workspaceId, cancelled);
        await deleted(inside, owner, year.id);
        for (const id of [cancelled, inside])
            expect(await complete(id)).toMatchObject({ status: 'refused', code: 'not-found' });
    });

    test('in a family’s folder: to nobody but the one who sent it, and only while they are in it', async () => {
        const { area, groupId, summer, family } = await summerFolder();
        const id = await sent(yes(family), summer, area);
        const keys = { id, audience: yes(family), attach: await newKeys(id, summer, area) };
        await complete(id, yes(family), area);
        await deleted(id, area);
        const erik = await member();
        const nobody = { status: 'refused', code: 'not-found' };
        expect(await complete(id, yes(family), area, sam)).toMatchObject(nobody);
        await expect(complete(id, yes(family), area, erik)).rejects.toMatchObject({
            code: 'not-found',
        });
        expect(await complete(id, yes(family), area)).toMatchObject(LANDED);
        const attach = async (by: Account) =>
            (await server.attachUploads(by.userId, area.workspaceId, [keys])).results[0];
        expect(await attach(owner)).toMatchObject(LANDED);
        expect(await attach(sam)).toMatchObject(nobody);
        await setTestMember({ groupId, userId: owner.userId, state: 'left' });
        await expect(complete(id, yes(family), area)).rejects.toMatchObject({ code: 'not-found' });
    });
});

describe('a refused upload', () => {
    test('waits while its folder is in the Trash, and goes with the folder for good', async () => {
        const id = await sent();
        const other = await sent();
        await server.trashNode(owner.userId, owner.workspaceId, photos.id);
        for (const one of [id, other]) {
            const answer = await complete(one);
            expect(answer).toMatchObject({ code: 'parent-trashed' });
            expect(until(answer)).toBeGreaterThan(Date.now());
        }
        expect(await storage()).toEqual({ used: 0n, reserved: 2n * MiB });
        await server.restoreNodes(owner.userId, owner.workspaceId, [photos.id]);
        expect(await complete(id)).toMatchObject({ status: 'completed' });
        await server.trashNode(owner.userId, owner.workspaceId, year.id);
        await server.purgeNode(owner.userId, owner.workspaceId, year.id);
        // Whoever asks first after the folder went, the phone or the job, lets go of it.
        expect(await complete(other)).toMatchObject({ code: 'not-found' });
        await db.$client.query('update drive_uploads set expires_at = now() where status = $1', [
            'conflicted',
        ]);
        await run();
        expect((await storage()).reserved).toBe(0n);
    });

    test('goes once its three days are over, and can’t be finished after', async () => {
        const id = await sent();
        await share(owner, year, sam, 'viewer');
        await complete(id);
        expect(await run()).toMatchObject({ examined: 0, expired: { examined: 0 } });
        await db.$client.query(`update drive_uploads set expires_at = now() where id = $1`, [id]);
        expect(await complete(id, yes(samToo()))).toMatchObject({ code: 'expired' });
        expect(await run()).toMatchObject({ expired: { aborted: 1 } });
        expect(await storage()).toEqual(NOTHING);
        // Nothing of the empty file it would have become is left.
        expect((await db.$client.query(`select 1 from drive_uploads`)).rowCount).toBe(0);
    });

    test('found by the job, its answer never sent: kept all the same, for its own three days', async () => {
        const id = await sent();
        store.meanwhile = async () => {
            throw new Error('The server stopped.');
        };
        await complete(id);
        store.meanwhile = async () => {};
        await share(owner, year, sam, 'viewer');
        await db.$client.query(
            `update drive_uploads set completing_at = now() - interval '2 hours', expires_at = now() + interval '1 minute' where id = $1`,
            [id],
        );
        expect(await run()).toMatchObject({ kept: 1, expired: { examined: 0 } });
        expect((await row(id)).refusedFor).toBe('audience');
        expect((await row(id)).expiresAt.getTime()).toBeGreaterThan(Date.now() + 71 * HOUR);
        expect(await storage()).toEqual(RESERVED);
        expect(await complete(id, yes(samToo()))).toMatchObject({ status: 'completed' });
    });

    describe('its end asked for, and never put together at the store', () => {
        const hoursLater = (id: string) =>
            db.$client.query(
                `update drive_uploads set completing_at = now() - interval '2 hours' where id = $1`,
                [id],
            );
        const cutOff = async (id: string) => {
            store.broken.add(store.opened.at(-1)!);
            await complete(id);
            store.broken.clear();
            await hoursLater(id);
        };

        test('its phone can end it for as long as it has time, and then it goes', async () => {
            const id = await sent();
            await cutOff(id);
            expect(await run(null)).toMatchObject({ examined: 1, waiting: 1, letGo: 0 });
            expect(await storage()).toEqual(RESERVED);
            expect(await complete(id)).toMatchObject({ status: 'completed', published: true });
            // Put together after the job had asked: the next run finds it.
            const late = await sent();
            await cutOff(late);
            await run(null);
            await hoursLater(late);
            expect(await run()).toMatchObject({ finished: 1 });

            const over = await sent();
            const key = store.opened.at(-1);
            await cutOff(over);
            await db.$client.query(`update drive_uploads set expires_at = now() where id = $1`, [
                over,
            ]);
            expect(await run(null)).toMatchObject({ examined: 1, letGo: 1 });
            expect(await storage()).toEqual({ used: 2n * MiB, reserved: 0n });
            // The store may put it together after all: whatever is under its key goes as well.
            const deleted: string[] = [];
            const primary = { delete: async (one: string) => void deleted.push(one) };
            await deleteObjects({ primary: primary as unknown as ObjectStore, replica: null });
            expect(deleted).toEqual([key]);
        });

        test('any other goes, as its app can only start over once it is gone', async () => {
            const { upload } = await server.beginUpload(
                owner.userId,
                owner.workspaceId,
                await uploadInput(owner, owner, year),
            );
            await db.$client.query(
                `update drive_uploads set status = 'completing', completing_at = now()`,
            );
            await hoursLater(upload.id);
            expect(await run(null)).toMatchObject({ examined: 1, waiting: 0, letGo: 1 });
            expect(await storage()).toEqual(NOTHING);
        });
    });

    test('its object gone from the store since: the job lets go of it, as it has no parts to go on with', async () => {
        const id = await sent();
        await share(owner, year, sam, 'viewer');
        await complete(id);
        await db.$client.query(
            `update drive_uploads set status = 'completing', completing_at = now() - interval '2 hours' where id = $1`,
            [id],
        );
        expect(await run(null)).toMatchObject({ examined: 1, letGo: 1 });
        expect(await storage()).toEqual(NOTHING);
    });

    test('past 10 GiB the oldest go, over every drive; the newest stays, however large', async () => {
        const { areaIds, groupId } = await createTestFamily({ organizerId: owner.userId });
        const area = { ...owner, workspaceId: areaIds[0]! };
        await holdOwnWorkspace(area);
        const summer = await root(area);
        const family = `family:${groupId}`;
        const ids = [
            [await sent(yes(family), summer, area), area],
            [await sent(), owner],
            [await sent(), owner],
            [await sent(), owner],
        ] as const;
        await share(owner, year, sam, 'viewer');
        // Weighed after the fact: nothing here reads the bytes, and the drives are small.
        const weigh = async (id: string, size: bigint) => {
            await db.$client.query(
                `with was as (select workspace_id, reserved_bytes from drive_uploads where id = $1),
                      up as (update drive_uploads set reserved_bytes = $2 where id = $1)
                 update workspace_storage set reserved_bytes = workspace_storage.reserved_bytes - was.reserved_bytes + $2
                 from was where workspace_storage.workspace_id = was.workspace_id`,
                [id, size.toString()],
            );
        };
        const left = async () =>
            (
                await db.$client.query(
                    `select id from drive_uploads where status = 'conflicted' order by refused_at`,
                )
            ).rows.map(({ id }: { id: string }) => id);
        const [first, second, third, last] = ids.map(([id]) => id) as [
            string,
            string,
            string,
            string,
        ];
        await weigh(first, 3n * GiB);
        await weigh(second, 4n * GiB);
        await weigh(third, 3n * GiB);
        await weigh(last, 20n * GiB);
        await complete(first, yes(), area);
        await complete(second);
        // Exactly 10 GiB: all of them stay.
        await complete(third);
        expect(await left()).toEqual([first, second, third]);
        await complete(last);
        expect(await left()).toEqual([last]);
        expect((await storage(area)).reserved).toBe(0n);
        expect((await storage()).reserved).toBe(20n * GiB);
    });

    test('one account’s limit never touches another’s', async () => {
        const { areaIds, groupId } = await createTestFamily({
            organizerId: owner.userId,
            members: [{ userId: sam.userId }],
        });
        const area = { ...owner, workspaceId: areaIds[0]! };
        await holdOwnWorkspace(area);
        await holdOwnWorkspace({ ...area, userId: sam.userId });
        const summer = await root(area);
        const family = yes(`family:${groupId}`);
        const theirs = begun(
            (
                await server.beginUploads(sam.userId, area.workspaceId, {
                    parentId: summer.id,
                    audience: family,
                    files: [await photo(summer, area, sam)],
                })
            ).results[0],
        ).id;
        const mine = await sent(family, summer, area);
        await db.$client.query('update drive_uploads set reserved_bytes = $1', [
            (9n * GiB).toString(),
        ]);
        await db.$client.query('update workspace_storage set reserved_bytes = $1', [
            (18n * GiB).toString(),
        ]);
        await complete(theirs, yes(), area, sam);
        await complete(mine, yes(), area);
        const { rows } = await db.$client.query('select status from drive_uploads');
        expect(rows).toEqual([{ status: 'conflicted' }, { status: 'conflicted' }]);
    });
});

/* Both jobs an upload that was left may meet: the one that finishes it, and the one that ends it. */
const run = async (stored: { size: number } | null = { size: Number(MiB) }) => {
    const primary = {
        listParts: async () => null,
        head: async () => stored,
        abortMultipart: async () => {},
    } as unknown as ObjectStore;
    return {
        ...(await finishUploads({ primary })),
        expired: await expireUploads({ primary, replica: null }),
    };
};

/* A family's folder of the owner's, and Sam beside them in it. */
async function summerFolder() {
    const { areaIds, groupId } = await createTestFamily({
        organizerId: owner.userId,
        members: [{ userId: sam.userId }],
    });
    const area = { ...owner, workspaceId: areaIds[0]! };
    await holdOwnWorkspace(area);
    await holdOwnWorkspace({ ...area, userId: sam.userId });
    return { area, groupId, summer: await root(area), family: `family:${groupId}` };
}

describe('in a family’s folder', () => {
    test('the family is one yes: someone new in it, or someone who left, asks nobody', async () => {
        const { area, groupId, summer, family } = await summerFolder();
        const nora = await member();
        const id = await sent(yes(family), summer, area);
        await setTestMember({ groupId, userId: nora.userId, state: 'active' });
        await setTestMember({ groupId, userId: sam.userId, state: 'left' });
        expect(await complete(id, yes(family), area)).toMatchObject({ status: 'completed' });
        // Not agreeing to it, or to another family, is no yes.
        const refused = { code: 'audience-changed', data: { audience: [family] } };
        for (const none of [yes(), yes(`family:${randomUUID()}`)])
            expect((await begin([await photo(summer, area)], none, summer, area))[0]).toMatchObject(
                refused,
            );
    });

    test('someone outside it that a member shares it with does ask', async () => {
        const { area, summer, family } = await summerFolder();
        const erik = await member();
        const id = await sent(yes(family), summer, area);
        await insertLegacyShare({
            workspaceId: area.workspaceId,
            nodeId: summer.id,
            granterUserId: sam.userId,
            granteeUserId: erik.userId,
            role: 'viewer',
            keyEpoch: summer.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        const who = [family, `person:${erik.userId}`];
        expect(await complete(id, yes(family), area)).toMatchObject({
            code: 'audience-changed',
            data: { audience: who },
        });
        expect(await complete(id, yes(...who), area)).toMatchObject({ status: 'completed' });
    });

    test('only whoever began it says yes, also once it was refused', async () => {
        const { area, summer, family } = await summerFolder();
        const erik = await member();
        const id = await sent(yes(family), summer, area);
        await insertLegacyShare({
            workspaceId: area.workspaceId,
            nodeId: summer.id,
            granterUserId: sam.userId,
            granteeUserId: erik.userId,
            role: 'viewer',
            keyEpoch: summer.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        const all = yes(family, `person:${erik.userId}`);
        expect(await complete(id, all, area, sam)).toMatchObject({ code: 'not-found' });
        await complete(id, yes(family), area);
        expect(await complete(id, all, area, sam)).toMatchObject({ code: 'not-found' });
        expect(await shown(summer, area)).toBe(0);
        expect(await complete(id, all, area)).toMatchObject({ status: 'completed' });
    });

    test('a pause keeps it until it is over; leaving the family lets it go', async () => {
        const { area, groupId, summer, family } = await summerFolder();
        const pause = () =>
            db.$client.query(
                `insert into group_holds (group_id, user_id, expires_at) values ($1, $2, now() + interval '1 day')`,
                [groupId, owner.userId],
            );
        const lifted = () => db.$client.query('delete from group_holds');
        const [id, other] = [
            await sent(yes(family), summer, area),
            await sent(yes(family), summer, area),
        ];
        // Paused before it asks: the store isn't asked either, and the upload stays as it was.
        await pause();
        expect(await complete(id, yes(family), area)).toMatchObject({ code: 'held' });
        expect(store.finished).toEqual([]);
        await lifted();
        for (const one of [id, other]) {
            store.meanwhile = async () => {
                await pause();
            };
            const answer = await complete(one, yes(family), area);
            expect(answer).toMatchObject({ code: 'held' });
            expect(until(answer)).toBeGreaterThan(Date.now());
            store.meanwhile = async () => {};
            await lifted();
        }
        expect(await complete(id, yes(family), area)).toMatchObject({ status: 'completed' });
        await setTestMember({ groupId, userId: owner.userId, state: 'left' });
        await db.$client.query(
            `update drive_uploads set status = 'completing', completing_at = now() - interval '2 hours' where id = $1`,
            [other],
        );
        expect(await run()).toMatchObject({ letGo: 1 });
        expect((await storage(area)).reserved).toBe(0n);
    });
});

describe('someone who left the family and only has a share of the folder now', () => {
    async function leaving() {
        const { area, groupId, summer, family } = await summerFolder();
        const erik = await member();
        const shares = (grantee: Account) =>
            insertLegacyShare({
                workspaceId: area.workspaceId,
                nodeId: summer.id,
                granterUserId: owner.userId,
                granteeUserId: grantee.userId,
                role: 'editor',
                keyEpoch: summer.keyEpoch,
                shareEnvelope: randomBytes(4565),
            });
        const audience = yes(family);
        const files = [await photo(summer, area, sam), await photo(summer, area, sam)];
        const send = async (some: typeof files) =>
            (
                await server.beginUploads(sam.userId, area.workspaceId, {
                    parentId: summer.id,
                    audience,
                    files: some,
                })
            ).results;
        return {
            area,
            audience,
            both: () => send(files),
            begin: async () => (await send(files.slice(0, 1)))[0],
            leaves: async () => {
                await shares(sam);
                await shares(erik);
                await setTestMember({ groupId, userId: sam.userId, state: 'left' });
            },
            everyone: [family, samToo(), `person:${erik.userId}`],
        };
    }

    test('as it begins: refused like anyone from outside, without who else can open it', async () => {
        const { begin: beginTheirs, leaves } = await leaving();
        store.opening = leaves;
        const answer = await beginTheirs();
        expect(answer).toMatchObject({ code: 'not-found' });
        expect(answer).not.toHaveProperty('data');
    });

    test('as it finishes: kept, not said why, and no guess gets it through', async () => {
        const { area, audience, begin: beginTheirs, leaves, everyone } = await leaving();
        const { id } = begun(await beginTheirs());
        store.meanwhile = leaves;
        const answer = await complete(id, audience, area, sam);
        expect(answer).toMatchObject({ code: 'not-found' });
        expect(answer).not.toHaveProperty('data');
        expect((await row(id, area)).refusedFor).toBe('audience');
        const digest = driveRepository.audienceDigest(everyone);
        expect(
            await driveRepository.startCompleting(
                area.workspaceId,
                id,
                sam.userId,
                undefined,
                digest,
            ),
        ).toEqual({ status: 'not-found' });
        const keys = {
            mode: 'same-node' as const,
            userId: sam.userId,
            keyEpoch: 1,
            contentKeyEnvelope: randomBytes(84),
            versionSignature: randomBytes(64),
        };
        expect(
            await driveRepository.attachUpload(area.workspaceId, id, { ...keys, audience: digest }),
        ).toEqual({ status: 'not-found' });
    });

    test('its end never reached the store: it goes at once, though the folder was shared with them since', async () => {
        const { area, audience, begin: beginTheirs, leaves } = await leaving();
        const { id } = begun(await beginTheirs());
        store.broken.add(store.opened.at(-1)!);
        await complete(id, audience, area, sam);
        await db.$client.query(
            `update drive_uploads set completing_at = now() - interval '2 hours' where id = $1`,
            [id],
        );
        await leaves();
        expect(await run(null)).toMatchObject({ examined: 1, letGo: 1 });
        expect(await storage(area)).toEqual(NOTHING);
    });

    test('what is kept for them still counts toward their limit, though they aren’t told', async () => {
        const { area, audience, both, leaves } = await leaving();
        const [first, second] = (await both()).map((one) => begun(one).id) as [string, string];
        await complete(first, yes(), area, sam);
        await db.$client.query('update drive_uploads set reserved_bytes = $1 where id = $2', [
            (10n * GiB).toString(),
            first,
        ]);
        await db.$client.query(
            'update workspace_storage set reserved_bytes = $1 where workspace_id = $2',
            [(10n * GiB + MiB).toString(), area.workspaceId],
        );
        store.meanwhile = leaves;
        expect(await complete(second, audience, area, sam)).toMatchObject({ code: 'not-found' });
        expect(await driveRepository.getUpload(area.workspaceId, first)).toBeNull();
        expect(await storage(area)).toEqual(RESERVED);
    });
});

describe('new keys for a waiting upload', () => {
    /* The year's folder gets a new key while the photo is on its way, as a key change gives it. */
    const rekeyed = async (node: Node = year) => {
        await db.$client.query('update drive_nodes set key_epoch = key_epoch + 1 where id = $1', [
            node.id,
        ]);
        return { id: node.id, keyEpoch: node.keyEpoch + 1 };
    };
    type Attach = Parameters<typeof server.attachUploads>[2][number];
    const attach = async (...uploads: Attach[]) =>
        (await server.attachUploads(owner.userId, owner.workspaceId, uploads)).results;

    test('a key change keeps the yes: the photo waits for keys, not for the person', async () => {
        const id = await sent();
        const now = await rekeyed();
        const answer = await complete(id);
        expect(answer).toMatchObject({ code: 'conflict', data: { conflicted: true } });
        expect(until(answer)).toBeGreaterThan(Date.now() + 71 * HOUR);
        // Asking again doesn't help, and still says that it waits.
        expect(await complete(id)).toMatchObject({
            code: 'conflict',
            data: { conflicted: true, keptUntil: expect.any(String) },
        });
        const keys = await newKeys(id, now);
        expect(await attach({ id, audience: yes(), attach: keys })).toMatchObject([
            { id, status: 'completed', published: true, node: { id: keys.node.id } },
        ]);
        expect(await shown()).toBe(1);
        // Its answer lost: the same again.
        expect(await attach({ id, audience: yes(), attach: keys })).toMatchObject([
            { status: 'completed', published: false, node: { id: keys.node.id } },
        ]);
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });
    });

    test('past its time, new keys come too late, also before the job has run', async () => {
        const id = await sent();
        const now = await rekeyed();
        await complete(id);
        const upload = { id, audience: yes(), attach: await newKeys(id, now) };
        const ends = (at: string) =>
            db.$client.query(`update drive_uploads set expires_at = ${at} where id = $1`, [id]);
        await ends('now()');
        expect(await attach(upload)).toMatchObject([{ code: 'expired' }]);
        expect(await shown()).toBe(0);
        await ends(`now() + interval '1 minute'`);
        expect(await attach(upload)).toMatchObject([{ status: 'completed' }]);
    });

    test('a key change and a new person together: new keys don’t get it past the question', async () => {
        const id = await sent();
        const now = await rekeyed();
        await share(owner, now, sam, 'viewer');
        expect(await complete(id)).toMatchObject({ code: 'conflict' });
        const keys = await newKeys(id, now);
        expect(await attach({ id, audience: yes(), attach: keys })).toMatchObject([
            { code: 'audience-changed', data: { audience: [samToo()] } },
        ]);
        expect(await shown()).toBe(0);
        expect(await storage()).toEqual(RESERVED);
        expect(await attach({ id, audience: yes(samToo()), attach: keys })).toMatchObject([
            { status: 'completed' },
        ]);
    });

    test('for a new version: the same question, of the file and the folders above it', async () => {
        const old = await file(owner, year);
        const { id } = begun((await begin([await versionOf(old)]))[0]);
        const now = await rekeyed(old);
        expect(await complete(id)).toMatchObject({ code: 'conflict' });
        await share(owner, now, sam, 'viewer');
        const upload = await row(id);
        const content = randomBytes(84);
        const statement = versionStatement({
            workspaceId: owner.workspaceId,
            nodeId: old.id,
            versionId: upload.versionId,
            objectId: upload.objectId!,
            contentSuite: 3,
            contentKeyEnvelope: content,
        });
        const keys = {
            mode: 'same-node' as const,
            keyEpoch: now.keyEpoch,
            contentKeyEnvelope: b64(content),
            versionSignature: b64(signerFor(owner.userId).sign(statement)),
        };
        expect(await attach({ id, audience: yes(), attach: keys })).toMatchObject([
            { code: 'audience-changed', data: { audience: [samToo()] } },
        ]);
        const before = await server.listChildren(owner.userId, owner.workspaceId, year.id);
        expect(before.children[0]!.currentVersion!.id).toBe(old.currentVersionId);
        expect(await attach({ id, audience: yes(samToo()), attach: keys })).toMatchObject([
            { status: 'completed', node: { id: old.id, currentVersion: { id: upload.versionId } } },
        ]);
    });

    test('asked of the folder it goes to, not of the one it was sent for', async () => {
        await shareBeside();
        const id = await sent();
        await rekeyed();
        await complete(id);
        const keys = await newKeys(id, beside);
        expect(await attach({ id, audience: yes(), attach: keys })).toMatchObject([
            { code: 'audience-changed', data: { audience: [samToo()] } },
        ]);
        expect(await shown(beside)).toBe(0);
    });

    test('not without a yes: the single route refuses it', async () => {
        const id = await sent();
        const now = await rekeyed();
        await complete(id);
        await share(owner, now, sam, 'viewer');
        await expect(
            server.attachUpload(owner.userId, owner.workspaceId, id, await newKeys(id, now)),
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(await shown()).toBe(0);
    });

    test('each file’s keys are checked for itself: one under the old key stops none of the others', async () => {
        const ids = [await sent(), await sent(), await sent()];
        const now = await rekeyed();
        for (const id of ids) await complete(id);
        const [good, old, other] = [
            await newKeys(ids[0]!, now),
            await newKeys(ids[1]!, year),
            await newKeys(ids[2]!, now),
        ];
        // The third is signed for the first.
        other.versionSignature = good.versionSignature;
        const answers = await attach(
            ...[good, old, other].map((keys, at) => ({
                id: ids[at]!,
                audience: yes(),
                attach: keys,
            })),
        );
        expect(answers).toMatchObject([
            { id: ids[0], status: 'completed' },
            { id: ids[1], code: 'stale' },
            { id: ids[2], code: 'bad-signature' },
        ]);
        expect(await shown()).toBe(1);
        expect((await storage()).reserved).toBe(2n * MiB);
    });

    test('by whoever began it alone', async () => {
        const { area, summer, family } = await summerFolder();
        const id = await sent(yes(family), summer, area);
        const now = await rekeyed(summer);
        await complete(id, yes(family), area);
        const upload = { id, audience: yes(family), attach: await newKeys(id, now, area) };
        const by = async (who: Account) =>
            (await server.attachUploads(who.userId, area.workspaceId, [upload])).results[0];
        expect(await by(sam)).toMatchObject({ code: 'not-found' });
        expect(await shown(summer, area)).toBe(0);
        expect(await by(owner)).toMatchObject({ status: 'completed' });
    });
});
