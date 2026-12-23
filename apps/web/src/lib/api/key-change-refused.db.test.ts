import { randomBytes, randomUUID } from 'node:crypto';
import { metadataStatement } from '@hushos/crypto/signatures';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { driveRepository } from '@hushos/db';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as signedWrites from '../../../../../packages/db/test/signed';
import { loadEdge, type Edge, type Reply } from '@/test/auth-edge.server';

/*
 * A key change whose batch has an item the server refuses, over HTTP and Postgres: an older app signs
 * it in a form that would claim somebody else's words, here in a family's folder. The others get their
 * new keys, that one keeps the key it had, and the change stays open until it has a new one. What makes
 * a record refused is tested in packages/db (drive.rekeyed.test.ts).
 */

vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({}),
}));

let edge: Edge;
let drive: typeof driveRepository;
let helpers: typeof dbHelpers;
let signed: typeof signedWrites;

type Person = { userId: string; cookie: string };
type Item = { id: string; parent: string; kind: 'file' | 'folder' };
let manager: Person;
let member: Person;
let ws: string;
let top: string;
let shared: Item;

beforeAll(async () => {
    edge = await loadEdge({ GROUPS_ENABLED: 'true' });
    // After loadEdge: these open the database it chose.
    ({ driveRepository: drive } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    signed = await import('../../../../../packages/db/test/signed');
});
beforeEach(async () => {
    await edge.resetDatabase();
    manager = await someone();
    member = await someone();
    const { areaIds } = await helpers.createTestFamily({
        organizerId: manager.userId,
        members: [{ userId: member.userId }],
    });
    ws = areaIds[0]!;
    for (const { userId } of [manager, member])
        await helpers.holdOwnWorkspace({ userId, workspaceId: ws });
    const made = await signed.createRoot({
        workspaceId: ws,
        userId: manager.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: await epoch(),
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(296),
        },
    });
    if (made.status !== 'created') throw new Error(made.status);
    top = made.root.id;
    shared = await folder(top);
});
afterAll(() => edge.closeDatabase());

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const query = (text: string, values: unknown[] = []) => edge.db.$client.query(text, values);
const epoch = async () => (await drive.allocateKeyEpochs(ws, 1))!.from;

/* Someone signed in, whose signing key this test holds. */
async function someone(): Promise<Person> {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    await query('delete from account_identities where user_id = $1', [who.userId]);
    await helpers.createTestIdentity(who.userId);
    return { userId: who.userId, cookie };
}
async function rowOf(id: string) {
    return (await edge.db.select().from(edge.schema.driveNodes)).find((row) => row.id === id)!;
}
async function newItem(parent: string) {
    return {
        parentId: parent,
        envelopes: {
            keyEpoch: await epoch(),
            parentKeyEpoch: (await rowOf(parent)).keyEpoch,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(296),
        },
    };
}
/* The member's: what a key change must keep as theirs. */
async function folder(parent: string): Promise<Item> {
    const id = randomUUID();
    const made = await signed.createFolders({
        workspaceId: ws,
        userId: member.userId,
        folders: [{ id, ...(await newItem(parent)) }],
    });
    if (made.status !== 'created') throw new Error(made.status);
    return { id, parent, kind: 'folder' };
}
async function file(parent: string): Promise<Item> {
    const id = randomUUID();
    const objectId = randomUUID();
    const begun = await signed.beginUpload({
        workspaceId: ws,
        userId: member.userId,
        node: { existing: false, id, ...(await newItem(parent)) },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        object: {
            id: objectId,
            objectKey: `ws/${ws}/${objectId}`,
            contentSuite: 2,
            chunkSize: 8 * 1024 * 1024,
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: 1016n,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    await drive.startCompleting(ws, begun.uploadId);
    const done = await drive.finishCompleting(ws, begun.uploadId, 1016n);
    if (done.status !== 'published') throw new Error(done.status);
    return { id, parent, kind: 'file' };
}

const post = (who: Person, path: string, body: object) =>
    edge.call(
        'POST',
        `/nodes/${shared.id}/rotation${path}`,
        { workspaceId: ws, ...body },
        { cookie: who.cookie, api: '/api/drive', headers: { 'hushos-client': 'web/99.0.0' } },
    );
async function start(who: Person, options: object = {}) {
    const { status, body } = await post(who, '', options);
    expect(status).toBe(200);
    return body.rotation.targetEpoch as number;
}
/*
 * An item as `who`'s device sends it. `signs`: 'kept' keeps the writer's signature, as every app does
 * there; 'own' signs the name as `who`'s, which the server doesn't take; 'nobody' signs with noise.
 */
async function sent(
    who: Person,
    item: Item,
    target: number,
    { signs = 'kept', againAt }: { signs?: 'kept' | 'own' | 'nobody'; againAt?: number } = {},
) {
    const row = await rowOf(item.id);
    const metadataEnvelope = randomBytes(296);
    const at = againAt ?? target;
    const wire = (rekey: { originKeyEnvelope: Buffer; signature: Buffer } | null) =>
        rekey && {
            originKeyEnvelope: b64(rekey.originKeyEnvelope),
            signature: b64(rekey.signature),
        };
    const fields = { nodeId: item.id, kind: item.kind, metadataVersion: row.metadataVersion };
    const statement = Buffer.from(
        await metadataStatement({ workspaceId: ws, ...fields }, metadataEnvelope),
    );
    const name = {
        kept: async () => ({
            metadataRekey: wire(
                await signed.metadataRekey(who.userId, ws, item.id, at, metadataEnvelope),
            ),
        }),
        own: async () => ({
            metadataSignature: b64(helpers.signerFor(who.userId).sign(statement)),
        }),
        nobody: async () => ({ metadataSignature: b64(randomBytes(64)) }),
    }[signs];
    const versions = [];
    if (row.currentVersionId) {
        const id = row.currentVersionId;
        const envelope = randomBytes(84);
        versions.push({
            id,
            contentKeyEnvelope: b64(envelope),
            rekey: wire(await signed.versionRekey(who.userId, ws, item.id, id, at, envelope)),
        });
    }
    return {
        id: item.id,
        changeSeq: row.changeSeq!,
        parentKeyEpoch: (await rowOf(item.parent)).keyEpoch,
        keyEnvelope: b64(randomBytes(72)),
        rotated: {
            metadataEnvelope: b64(metadataEnvelope),
            ...(await name()),
            versions,
            shares: [],
            links: [],
            unsealableLinks: [],
            ...(againAt ? { againAt } : {}),
        },
    };
}
type Sent = Awaited<ReturnType<typeof sent>>;
/* A folder and what is in it in one batch: each is sent under the key its folder has by then. */
const under = (item: Sent, target: number): Sent => ({ ...item, parentKeyEpoch: target });
const batch = (who: Person, nodes: Sent[]) => post(who, '/nodes', { nodes });
const outcomes = ({ body }: Reply) =>
    ((body.results ?? body.data.results) as { status: string }[]).map(({ status }) => status);
/* The change as the drive has it, once whoever walks it has asked for what is left. */
async function stillOpen(who: Person) {
    await edge.call('GET', `/nodes/${shared.id}/rotation/work?workspaceId=${ws}`, undefined, {
        cookie: who.cookie,
        api: '/api/drive',
        headers: { 'hushos-client': 'web/99.0.0' },
    });
    return (await drive.activeRotation(edge.db, ws)) !== null;
}

test('a refused file says so for itself, the others get new keys, and the change stays open until it has one', async () => {
    const [bad, good] = [await file(shared.id), await file(shared.id)];
    const target = await start(manager);
    const before = await rowOf(bad.id);
    const answer = await batch(manager, [
        await sent(manager, shared, target),
        under(await sent(manager, bad, target, { signs: 'own' }), target),
        under(await sent(manager, good, target), target),
    ]);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
        results: [
            { id: shared.id, status: 'ok' },
            { id: bad.id, status: 'unsupported' },
            { id: good.id, status: 'ok' },
        ],
    });
    // As it was in everything, its place in the feed included.
    expect(await rowOf(bad.id)).toEqual(before);
    expect((await rowOf(good.id)).keyEpoch).toBe(target);
    expect(await stillOpen(manager)).toBe(true);
    // Sent the same way again, it isn't worn down.
    expect(
        outcomes(await batch(manager, [await sent(manager, bad, target, { signs: 'own' })])),
    ).toEqual(['unsupported']);
    expect(await stillOpen(manager)).toBe(true);

    expect(outcomes(await batch(manager, [await sent(manager, bad, target)]))).toEqual(['ok']);
    expect(await stillOpen(manager)).toBe(false);
});

test('what is in a refused folder waits with it, and what is beside it doesn’t', async () => {
    const bad = await folder(shared.id);
    const inside = await file(bad.id);
    const beside = await file(shared.id);
    const target = await start(manager);
    const answer = await batch(manager, [
        await sent(manager, shared, target),
        under(await sent(manager, bad, target, { signs: 'own' }), target),
        under(await sent(manager, inside, target), target),
        under(await sent(manager, beside, target), target),
    ]);
    expect(answer.status).toBe(200);
    expect(outcomes(answer)).toEqual(['ok', 'unsupported', 'parent-not-ready', 'ok']);
    expect((await rowOf(inside.id)).keyEpoch).toBeLessThan(target);
    expect(await stillOpen(manager)).toBe(true);
});

test('one refused in the first batch doesn’t hold up the next', async () => {
    const [bad, first, second] = [
        await file(shared.id),
        await file(shared.id),
        await file(shared.id),
    ];
    const target = await start(manager);
    const answers = [
        await batch(manager, [
            await sent(manager, shared, target),
            under(await sent(manager, bad, target, { signs: 'own' }), target),
            under(await sent(manager, first, target), target),
        ]),
        await batch(manager, [await sent(manager, second, target)]),
    ];
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(answers.map(outcomes)).toEqual([['ok', 'unsupported', 'ok'], ['ok']]);
    expect(await stillOpen(manager)).toBe(true);
});

/*
 * Beside an item that waits for a manager putting something back: a refused one leaves it at that, but
 * a wrong signature comes first, or the device would wait and sign with the same keys again.
 */
test.each([
    { signs: 'own', says: 'unsupported', answers: [409, 'rotating'] },
    { signs: 'nobody', says: 'bad-signature', answers: [400, 'bad-signature'] },
] as const)('“repair” beside “$says” is $answers', async ({ signs, says, answers }) => {
    const [next, bad] = [await file(shared.id), await file(shared.id)];
    // What the member's device sends of a key change is kept, and a manager's puts it back in the next.
    const first = await start(manager);
    const all = [
        await sent(member, shared, first),
        under(await sent(member, next, first), first),
        under(await sent(member, bad, first), first),
    ];
    expect(outcomes(await batch(member, all))).toEqual(['ok', 'ok', 'ok']);
    expect(await stillOpen(manager)).toBe(false);
    const target = await start(manager, { repair: true });
    expect(outcomes(await batch(manager, [await sent(manager, shared, target)]))).toEqual(['ok']);

    // The manager's time is over between the two items of this one.
    const nodes = [await sent(member, next, target), await sent(member, bad, target, { signs })];
    const waiting = (count: number) =>
        vi.waitFor(async () => {
            const { rows } = await query(
                `select 1 from pg_stat_activity
                 where datname = current_database() and wait_event_type = 'Lock'`,
            );
            expect(rows).toHaveLength(count);
        });
    const lock = `select from workspaces where id = '${ws}' for update`;
    const held = await edge.db.$client.connect();
    let answer;
    try {
        await held.query(`begin; ${lock}`);
        const asked = batch(member, nodes);
        await waiting(1);
        const over = query(
            `begin; ${lock}; update drive_rotations set repair_until = now(); commit`,
        );
        await waiting(2);
        await held.query('commit');
        await over;
        answer = await asked;
    } finally {
        await held.query('rollback');
        held.release();
    }
    expect(outcomes(answer)).toEqual(['repair', says]);
    expect([answer.status, answer.body.code]).toEqual(answers);
});

test('one that has its new key and is refused another is an error, as every released app needs it', async () => {
    const [again, other] = [await folder(shared.id), await file(shared.id)];
    const target = await start(manager);
    await batch(manager, [
        await sent(manager, shared, target),
        under(await sent(manager, again, target), target),
    ]);
    const has = await rowOf(again.id);
    expect(has.keyEpoch).toBe(target);
    const answer = await batch(manager, [
        await sent(manager, again, target, { signs: 'own', againAt: await epoch() }),
        await sent(manager, other, target),
    ]);
    expect(answer.status).toBe(409);
    expect(answer.body.code).toBe('unsupported');
    expect(outcomes(answer)).toEqual(['unsupported', 'ok']);
    expect(await rowOf(again.id)).toEqual(has);
});

test('a node twice in a batch: each is judged by what was sent in its place', async () => {
    const bad = await file(shared.id);
    const target = await start(manager);
    await batch(manager, [await sent(manager, shared, target)]);
    const late = await sent(manager, bad, target, { againAt: await epoch() });
    const answer = await batch(manager, [
        await sent(manager, bad, target, { signs: 'own' }),
        { ...late, changeSeq: late.changeSeq - 1 },
    ]);
    expect(outcomes(answer)).toEqual(['unsupported', 'stale']);
    expect(answer.status).toBe(200);
});

test('a signature that isn’t by the account’s keys is an error: its device opens them again', async () => {
    const [bad, good] = [await file(shared.id), await file(shared.id)];
    const target = await start(manager);
    const answer = await batch(manager, [
        await sent(manager, shared, target),
        under(await sent(manager, bad, target, { signs: 'nobody' }), target),
        under(await sent(manager, good, target), target),
    ]);
    expect(answer.status).toBe(400);
    expect(answer.body.code).toBe('bad-signature');
    expect(outcomes(answer)).toEqual(['ok', 'bad-signature', 'ok']);
    expect((await rowOf(bad.id)).keyEpoch).toBeLessThan(target);
});
