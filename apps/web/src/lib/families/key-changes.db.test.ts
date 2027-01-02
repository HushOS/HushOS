import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/drive';
import { newId } from '@hushos/crypto/ids';
import { packRecordSignature } from '@hushos/crypto/record-signature';
import type { NodeView } from '@hushos/drive/api';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../../../../packages/db/src/client';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';
import { stageChange } from '@/lib/groups/outbox';
import { removeMember } from '@/lib/groups/removal';
import { activeEntry } from '@/lib/groups/kept-removals';
import { syncGroup } from '@/lib/groups/sync';

/*
 * Key changes in a family by somebody on version 3 keys and by somebody on version 2 ones, over what each of them
 * wrote (docs/identity-v3-design.md 4): the real workers and the real server, and a device of somebody else that reads
 * what is there afterwards.
 */
vi.hoisted(() => {
    process.env.STORAGE_ENDPOINT ??= 'http://store.test';
    process.env.STORAGE_BUCKET ??= 'hushos-test';
    process.env.STORAGE_ACCESS_KEY_ID ??= 'test';
    process.env.STORAGE_SECRET_ACCESS_KEY ??= 'test';
    process.env.APP_ORIGIN ??= 'http://localhost:5173';
    process.env.EMAIL_FROM ??= 'HushOS <hushos@hushos.test>';
    process.env.BILLING_PROVIDER = 'none';
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.POLAR_WEBHOOK_SECRET;
    process.env.EMAIL_ADAPTER = 'log';
    process.env.DRIVE_PAST_KEYS_ENABLED = 'true';
});
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: { identity: false, files: true } }));
vi.mock('../../../../../packages/drive/src/part-check-watch', () => ({
    partCheck: () => ({ now: async () => 'off', known: () => 'off' }),
}));
/* What the store says it got: the upload's own size. */
const SIZE = vi.hoisted(() => ({ now: 0 }));
vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        createMultipart: async () => 'mp',
        abortMultipart: async () => {},
        presignPart: async () => 'https://store.test/part',
        presignGet: async () => 'https://store.test/part',
        listParts: async () => [{ partNumber: 1, size: SIZE.now, etag: 'one' }],
        completeMultipart: async () => ({ size: SIZE.now }),
    }),
}));
beforeEach(resetDatabase);
afterAll(closeDatabase);

type Family = Awaited<ReturnType<typeof family>>;
const landed = { status: 'sent', outcome: { status: 'landed' } };
const synced = async (device: Device, groupId: string) => {
    const result = await syncGroup(device.ctx, groupId);
    if (result.status !== 'accepted') throw new Error(result.status);
    return result;
};
/* What is in the folder gets its new keys, as the app goes on with it once somebody is out. */
async function walk(by: Device, groupId: string) {
    const { client, state } = await by.open(groupId);
    await client.walkRotation(state.view.rotation as never);
    expect((await synced(by, groupId)).areas[0]!.view.rotation).toBeNull();
}
async function remove(by: Device, { groupId }: Family, who: Person) {
    const { view } = await synced(by, groupId);
    const gone = await removeMember(by.ctx, groupId, {
        confirmed: activeEntry(view, who.userId)!,
        family: 'L',
        demoteFirst: true,
    });
    expect(gone.status).toBe('removed');
    await walk(by, groupId);
}
/* Every folder below the top one, by its name, as somebody's device reads who wrote it. */
async function read(by: Device, { groupId }: Family) {
    const { client, rootId } = await by.open(groupId);
    const { children } = await client.listFolder(rootId);
    const checks = await Promise.all(
        children.map(
            async (node) => [node.metadata?.name, await client.checkToSign(node)] as const,
        ),
    );
    return Object.fromEntries(checks);
}
const make = async (by: Device, { groupId }: Family, name: string) => {
    const { client, rootId } = await by.open(groupId);
    await client.createFolderPath((await client.listFolder(rootId)).folder, [name]);
};

type Opened = Awaited<ReturnType<Device['open']>>;
/* The file `name` of the top folder, or a new version of it where it is there, in suite 4 by who can. */
async function write(by: Device, { groupId }: Family, name: string) {
    const at = await by.open(groupId);
    const { folder, children } = await at.client.listFolder(at.rootId);
    const over = children.find((node) => node.metadata?.name === name);
    const { ws } = at;
    const [node, version, object] = await Promise.all([
        over ? { id: over.id, seed: '' } : newId('node', ws),
        newId('version', ws),
        newId('object', ws),
    ]);
    const keyEpoch = over?.keyEpoch ?? (await by.driveApi.allocateEpochs(ws, 1)).from;
    const metadata = { name, mime: null, size: 5, modified: null };
    const place = { parentId: folder.id, parentKeyEpoch: folder.keyEpoch, keyEpoch };
    let input: object = { existing: true, id: node.id, keyEpoch };
    if (over) input = { ...input, expectedVersionId: over.currentVersion!.id };
    else {
        const made = await by.call('driveCreateNodes', {
            workspaceId: ws,
            nodes: [{ id: node.id, kind: 'file', ...place, metadata }],
        });
        const { id, ...envelopes } = made.nodes[0]!;
        input = { existing: false, id, idSeed: node.seed, ...place, ...envelopes };
    }
    const {
        checks: _,
        thumbnail: __,
        ...prepared
    } = await by.call('driveUploadPrepare', {
        workspaceId: ws,
        nodeId: node.id,
        versionId: version.id,
        objectId: object.id,
        keyEpoch,
        plaintextSize: 5,
        contentSuite: SIGNED_CONTENT_SUITE,
    });
    SIZE.now = prepared.ciphertextSize;
    const signed = prepared.contentSuite === SIGNED_CONTENT_SUITE;
    const objectId = object.id;
    const hello = { objectId, file: new Blob(['hello']), index: 0 };
    const { digest } = await by.call('driveUploadEncrypt', hello);
    const { upload } = await by.driveApi.beginUpload(ws, {
        node: input,
        versionId: version.id,
        versionIdSeed: version.seed,
        objectId: object.id,
        objectIdSeed: object.seed,
        ...prepared,
        ciphertextSize: String(prepared.ciphertextSize),
        ...(signed && {
            ...(await by.call('driveUploadSign', { workspaceId: ws, objectId })),
            parts: [{ partNumber: 1, sha256: digest }],
        }),
    } as never);
    const parts = signed ? undefined : [{ partNumber: 1, etag: 'one' }];
    await by.driveApi.completeUpload(ws, upload.id, parts);
    return { ws, id: node.id };
}
const named = async ({ client, rootId }: Opened, name: string) =>
    (await client.listFolder(rootId)).children.find((node) => node.metadata?.name === name)!;

type Checked = Awaited<ReturnType<typeof read>>[string];
/* Who wrote it, by whom it was locked again, and whether both are good. */
const said = (checked: Checked) => {
    const note = checked!.rekeyed!.metadata!;
    return [checked!.metadata, note.writer?.id, note.integrity, note.by?.id, note.bound];
};
const by = (writer: Person, changer: Person, as = 'verified') => [
    as,
    writer.userId,
    'verified',
    changer.userId,
    true,
];
/* How many items keep whose signature, and in which version each change of their keys is signed. */
const signedLonger = async () =>
    (
        await db.$client.query(
            `select octet_length(metadata_rekey_signature) > 64 as both, count(*)::int as items
             from drive_nodes where metadata_rekey_signature is not null and parent_id is not null
             group by 1`,
        )
    ).rows;

describe('a key change in a family', () => {
    test('by somebody on version 3 keys keeps who wrote what, in either version', async () => {
        const f = await family();
        await make(f.b, f, 'by Bob');
        await make(f.a, f, 'by Alice before');
        await f.alice.upgradeKeys(f.a);
        await make(f.a, f, 'by Alice');
        await remove(f.a, f, f.mallory);
        expect(await signedLonger()).toEqual([{ both: true, items: 3 }]);
        // As each of the two reads it.
        for (const device of [f.a, f.b]) {
            const names = await read(device, f);
            expect(said(names['by Bob']!)).toEqual(by(f.bob, f.alice));
            expect(said(names['by Alice before']!)).toEqual(by(f.alice, f.alice));
            expect(said(names['by Alice']!)).toEqual(by(f.alice, f.alice));
        }
    });

    test('by somebody on version 2 keys keeps them too, and so does the next one by the other', async () => {
        const f = await family();
        const roles = { kind: 'roles' as const, userId: f.bob.userId, roles: ['members' as const] };
        expect(await stageChange(f.a.ctx, f.groupId, roles)).toMatchObject(landed);
        await make(f.b, f, 'by Bob');
        await f.alice.upgradeKeys(f.a);
        await make(f.a, f, 'by Alice');
        await remove(f.b, f, f.mallory);
        expect(await signedLonger()).toEqual([{ both: false, items: 2 }]);
        for (const device of [f.a, f.b]) {
            const names = await read(device, f);
            expect(said(names['by Bob']!)).toEqual(by(f.bob, f.bob));
            expect(said(names['by Alice']!)).toEqual(by(f.alice, f.bob));
        }
        await remove(f.a, f, f.bob);
        expect(await signedLonger()).toEqual([{ both: true, items: 2 }]);
        const names = await read(f.a, f);
        expect(said(names['by Bob']!)).toEqual(by(f.bob, f.alice, 'former-member'));
        expect(said(names['by Alice']!)).toEqual(by(f.alice, f.alice));
    });

    test('goes on with the new keys where the account got them elsewhere meanwhile', async () => {
        const f = await family();
        for (const name of ['One', 'Two', 'Three']) await make(f.a, f, name);
        const { view } = await synced(f.a, f.groupId);
        const gone = await removeMember(f.a.ctx, f.groupId, {
            confirmed: activeEntry(view, f.mallory.userId)!,
            family: 'L',
        });
        expect(gone.status).toBe('removed');
        await f.alice.upgradeKeys(await deviceOf(f.alice, []));
        await walk(f.a, f.groupId);
        expect(await signedLonger()).toEqual([{ both: true, items: 3 }]);
        for (const checked of Object.values(await read(f.b, f)))
            expect(said(checked)).toEqual(by(f.alice, f.alice));
    });

    test('leaves what somebody wrote through a link to a manager on version 3 keys, and takes the rest', async () => {
        const f = await family();
        for (const name of ['One', 'Through a link']) await make(f.b, f, name);
        const at = await f.b.open(f.groupId);
        const { id } = await named(at, 'Through a link');
        const signature = packRecordSignature({
            form: 'written',
            writer: 'link',
            version: 1,
            linkId: crypto.randomUUID(),
            originVersion: null,
            held: false,
            signature: crypto.getRandomValues(new Uint8Array(64)),
        });
        await db.$client.query(
            'update drive_nodes set metadata_signer = null, metadata_signature = $2 where id = $1',
            [id, Buffer.from(signature)],
        );
        await expect(remove(f.a, f, f.mallory)).rejects.toThrow();
        expect(await signedLonger()).toEqual([{ both: false, items: 1 }]);
        await f.alice.upgradeKeys(f.a);
        await walk(f.a, f.groupId);
        expect(await signedLonger()).toEqual(
            expect.arrayContaining([
                { both: false, items: 1 },
                { both: true, items: 1 },
            ]),
        );
        // And the next change takes it along as it was: opened by whoever reads it, still nobody's of the family.
        await remove(f.a, f, f.bob);
        expect(await signedLonger()).toEqual([{ both: true, items: 2 }]);
        const now = await f.a.open(f.groupId);
        const look = now.client.lookAt(await named(now, 'Through a link'));
        await look.ask(new AbortController().signal);
        const { rekeyed } = (await look.judge()).checks;
        expect(rekeyed!.metadata).toMatchObject({
            by: { id: f.alice.userId },
            integrity: 'verified',
            bound: true,
        });
    });

    test('isn’t held up by a record whose half the server keeps back, and says so', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        await make(f.a, f, 'by Alice');
        await db.$client.query('delete from drive_signature_halves');
        await remove(f.a, f, f.mallory);
        for (const device of [f.a, f.b]) {
            const at = await device.open(f.groupId);
            const look = at.client.lookAt(await named(at, 'by Alice'));
            await look.ask(new AbortController().signal);
            const { checks, whole } = await look.judge();
            expect(whole).toBe(false);
            // Alice's own change of the keys holds; whether the record is hers isn't said, nor that it isn't.
            expect(said(checks)).toEqual(by(f.alice, f.alice, 'unchecked'));
            expect(checks.waits?.metadata ?? null).toBeNull();
        }
    });
});

/* A past key's entry, and how its list is signed: 64 bytes in version 1. */
const entries = async () =>
    (
        await db.$client.query(
            `select waits, octet_length(signature) > 64 as both, octet_length(listed) / 32 as listed
             from drive_history_keys order by key_epoch, key_id`,
        )
    ).rows;
/* Bob writes a file, shares it out of the family and ends that, and his device gives it new keys. */
async function changedByBob(f: Family, both = false) {
    for (let times = 0; times < 2; times++) await write(f.b, f, 'plan');
    const at = await f.b.open(f.groupId);
    const contact = { userId: f.carol.userId, ...f.carol.served };
    await at.client.share(await named(at, 'plan'), contact, 'viewer');
    const plan = await named(at, 'plan');
    await at.client.revokeShare(plan, (await at.client.nodeShares(plan))[0]!);
    expect(await at.client.rekeyItem(at.ws, plan.id)).toBe('rekeyed');
    expect(await entries()).toEqual([{ waits: true, both, listed: 1 }]);
}
/* A manager's device compares what members' key changes replaced (kept-items.ts). */
async function compare(by: Device, { groupId }: Family, meanwhile = async () => {}) {
    const { client, ws } = await by.open(groupId);
    const changeKeys = async (node: NodeView) => {
        await meanwhile();
        return client.changeKeptKeys(node, false);
    };
    const { confirmed, restored, left } = await client.settleReplaced(ws, { changeKeys });
    return { confirmed, restored, left };
}
const versionsOf = async (by: Device, { groupId }: Family, name: string) => {
    const at = await by.open(groupId);
    const versions = await at.client.versions(await named(at, name));
    return versions.map(({ integrity, listed = null }) => [integrity, listed]);
};

/*
 * What somebody who looks at the earlier version is told, both halves of it and of its list asked for. Of one that
 * isn't on a good list it is `unchecked`.
 */
async function earlierLooked(by: Device, { groupId }: Family) {
    const at = await by.open(groupId);
    const plan = await named(at, 'plan');
    const look = at.client.lookAt(plan, (await at.client.versions(plan))[1]!);
    await look.ask(new AbortController().signal);
    const { checks, whole } = await look.judge();
    return [checks.version, whole];
}

describe('a list that a member closed a file’s key with, once its manager is on version 3 keys', () => {
    test('stays as it is after that member is gone: nothing waits and nothing is signed again', async () => {
        const f = await family();
        await changedByBob(f);
        await f.alice.upgradeKeys(f.a);
        await remove(f.a, f, f.bob);
        expect(await compare(f.a, f)).toEqual({ confirmed: 1, restored: 0, left: 0 });
        expect(await entries()).toEqual([{ waits: false, both: false, listed: 1 }]);
        expect(await versionsOf(f.m, f, 'plan')).toEqual([
            ['former-member', null],
            ['former-member', 'listed'],
        ]);
    });

    test.each(['left', 'deleted their account'])(
        'is signed again by both halves where the file’s entry doesn’t name it, and who signed it has %s',
        async (how) => {
            const f = await family();
            await changedByBob(f);
            await f.alice.upgradeKeys(f.a);
            await remove(f.a, f, f.bob);
            if (how !== 'left')
                await db.$client.query('delete from users where id = $1', [f.bob.userId]);
            // As a device leaves it that doesn't have the key it closes.
            await db.$client.query('update drive_history_keys set key_envelope = null');
            expect(await compare(f.a, f)).toEqual({ confirmed: 1, restored: 1, left: 0 });
            expect(await entries()).toEqual([{ waits: false, both: true, listed: 1 }]);
            expect(await earlierLooked(f.m, f)).toEqual(['former-member', true]);
        },
    );

    test('is compared once more where the manager’s keys are new ones by the time it is put right', async () => {
        const f = await family();
        await changedByBob(f);
        await remove(f.a, f, f.bob);
        await db.$client.query('update drive_history_keys set key_envelope = null');
        const elsewhere = async () => f.alice.upgradeKeys(await deviceOf(f.alice, []));
        expect(await compare(f.a, f, elsewhere)).toEqual({ confirmed: 1, restored: 1, left: 0 });
        expect(await entries()).toEqual([{ waits: false, both: true, listed: 1 }]);
        expect(await earlierLooked(f.m, f)).toEqual(['former-member', true]);
    });

    test('waits with its file where both halves closed it, until somebody on version 3 keys is here', async () => {
        const f = await family();
        await f.bob.upgradeKeys(f.b);
        await changedByBob(f, true);
        await remove(f.a, f, f.bob);
        await db.$client.query('update drive_history_keys set key_envelope = null');
        expect(await compare(f.a, f)).toEqual({ confirmed: 0, restored: 0, left: 1 });
        // A key change of the folder isn't held up by it.
        await remove(f.a, f, f.mallory);
        expect(await entries()).toEqual([{ waits: true, both: true, listed: 1 }]);
        await f.alice.upgradeKeys(f.a);
        expect(await compare(f.a, f)).toEqual({ confirmed: 1, restored: 1, left: 0 });
        expect(await entries()).toEqual([{ waits: false, both: true, listed: 1 }]);
        expect(await earlierLooked(f.a, f)).toEqual(['former-member', true]);
    });
});
