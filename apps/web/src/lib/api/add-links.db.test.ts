import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { newId } from '@hushos/crypto/ids';
import { linkKeyFrom, passwordKey } from '@hushos/crypto/links';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import * as addFiles from '../../../../../packages/crypto/src/drive/add-files';
import type { driveRepository, openAddTicket } from '@hushos/db';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as signedWrites from '../../../../../packages/db/test/signed';
import { loadEdge, type Edge, type Reply } from '@/test/auth-edge.server';

/*
 * A link that lets people add files, over HTTP and Postgres: made by a device with the real crypto,
 * opened by a stranger's page with nothing but the address and the password. What decides who may
 * make, change and end one is tested in packages/db (add-links.test.ts, family-shares.test.ts).
 */

let edge: Edge;
let drive: typeof driveRepository;
let openTicket: typeof openAddTicket;
let helpers: typeof dbHelpers;
let signed: typeof signedWrites;

beforeAll(async () => {
    edge = await loadEdge();
    // After loadEdge: these open the database it chose.
    ({ driveRepository: drive, openAddTicket: openTicket } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    signed = await import('../../../../../packages/db/test/signed');
});
beforeEach(async () => {
    await edge.resetDatabase();
    edge.state.address = '203.0.113.1';
});
afterAll(() => edge.closeDatabase());

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'));
const headers = { 'hushos-client': 'web/99.0.0' };
const PASSWORD = 'a password for senders';

type Person = Awaited<ReturnType<typeof someone>>;
/* Someone signed in, with a folder in their drive. */
async function someone() {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    // A signing key this test holds, in place of the random bytes the account registered with.
    await edge.db.execute(`delete from account_identities where user_id = '${who.userId}'`);
    await helpers.createTestIdentity(who.userId);
    const { workspaceId } = (await edge.db.select().from(edge.schema.personalWorkspaces)).find(
        (row) => row.userId === who.userId,
    )!;
    const keyEpoch = (await drive.allocateKeyEpochs(workspaceId, 1))!.from;
    const root = await signed.createRoot({
        workspaceId,
        userId: who.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch,
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(296),
        },
    });
    if (root.status !== 'created') throw new Error(root.status);
    const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) =>
        edge.call(method, path, body, { cookie, api: '/api/drive', headers });
    return { userId: who.userId, workspaceId, folder: root.root.id, call };
}

/* Everything a password goes into, sealed as the maker's device does (docs/editable-links-design.md 17). */
async function sealed(
    who: Person,
    link: { id: string; seed: Uint8Array; blind: Uint8Array; token: Uint8Array },
    settingsKey: Uint8Array,
    generation: number,
    password: string | null,
    title: string,
) {
    const ctx = { workspaceId: who.workspaceId, linkId: link.id };
    const { publicKeys } = await addFiles.addFilesKeys(link.seed, link.id);
    const secret = await addFiles.addFilesSecret(link.blind, publicKeys, ctx);
    const salt = randomBytes(16);
    const fromPassword = await passwordKey(password, salt);
    const linkKey = await linkKeyFrom(secret, fromPassword);
    return {
        secret,
        fields: {
            salt: b64(salt),
            box: b64(await addFiles.sealAddFilesBox(link.blind, publicKeys, linkKey, ctx)),
            title: b64(await addFiles.sealLinkTitle(title, linkKey, ctx)),
            makerRecord: b64(
                await addFiles.sealMakerRecord({ ...link, fromPassword }, settingsKey, {
                    ...ctx,
                    userId: who.userId,
                    nodeId: who.folder,
                    generation,
                }),
            ),
            passHash: createHash('sha256')
                .update(await addFiles.addFilesPass(linkKey, link.id))
                .digest('base64url'),
            hasPassword: password !== null,
        },
    };
}
async function madeBy(who: Person, over: object = {}) {
    const { id, seed: linkIdSeed } = await newId('link', who.workspaceId);
    const link = {
        ...addFiles.generateAddFilesSeed(),
        id,
        token: new Uint8Array(randomBytes(32)),
    };
    const settingsKey = new Uint8Array(randomBytes(32));
    const { secret, fields } = await sealed(who, link, settingsKey, 1, PASSWORD, 'Holiday photos');
    const reply = await who.call('POST', `/nodes/${who.folder}/add-links`, {
        workspaceId: who.workspaceId,
        linkId: id,
        linkIdSeed,
        token: b64(link.token),
        ...fields,
        spaceLimit: '5368709120',
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        ...over,
    });
    return { link, settingsKey, secret, token: b64(link.token), reply };
}

/* A stranger's page: no session, the token in its header. */
const visitor = (token: string) => {
    const as = { api: '/api/drive', headers: { ...headers, 'x-link-token': token } };
    return {
        open: () => edge.call('GET', '/add-links/open', undefined, as),
        visit: (pass: Uint8Array) =>
            edge.call('POST', '/add-links/visits', { pass: b64(pass) }, as),
    };
};
/* What the page works out from the reply, the address's secret and what the sender typed. */
async function page(opened: Reply, secret: Uint8Array, password: string | null) {
    const { id, workspaceId, salt, box, title } = opened.body.link;
    const ctx = { workspaceId, linkId: id };
    const linkKey = await linkKeyFrom(secret, await passwordKey(password, bytes(salt)));
    return {
        keys: () => addFiles.openAddFilesBox(bytes(box), secret, linkKey, ctx),
        title: () => addFiles.openLinkTitle(bytes(title), linkKey, ctx),
        pass: await addFiles.addFilesPass(linkKey, id),
    };
}

test('a stranger with the address and the password opens what the maker’s device made, and gets a ticket', async () => {
    const who = await someone();
    const { link, secret, token, reply } = await madeBy(who);
    expect(reply.status).toBe(200);

    const opened = await visitor(token).open();
    expect(opened.status).toBe(200);
    // Sealed, and no word of the folder, its maker or how much it may hold.
    expect(Object.keys(opened.body.link).sort()).toEqual(
        ['id', 'workspaceId', 'hasPassword', 'salt', 'box', 'title'].sort(),
    );
    const right = await page(opened, secret, PASSWORD);
    const { publicKeys } = await addFiles.addFilesKeys(link.seed, link.id);
    expect(b64(await right.keys())).toBe(b64(publicKeys));
    expect(await right.title()).toBe('Holiday photos');

    const visit = await visitor(token).visit(right.pass);
    expect(visit.status).toBe(200);
    expect(openTicket(visit.body.ticket)).toEqual({
        linkId: link.id,
        generation: 1,
        visitId: expect.any(String),
        endsAt: new Date(visit.body.endsAt),
    });
    const minutes = (Date.parse(visit.body.endsAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30);
    // Without the password there is no ticket, only the word that it isn't right.
    const wrong = await page(opened, secret, 'another password');
    expect(await visitor(token).visit(wrong.pass)).toMatchObject({
        status: 403,
        body: { code: 'forbidden' },
    });
});

test('a new password keeps the address, and the old one opens nothing more', async () => {
    const who = await someone();
    const { link, settingsKey, secret, token } = await madeBy(who);
    const before = await page(await visitor(token).open(), secret, PASSWORD);

    // Another of the maker's devices starts from what the server gives it.
    const listed = await who.call(
        'GET',
        `/nodes/${who.folder}/add-links?workspaceId=${who.workspaceId}`,
    );
    const { maker } = listed.body.links[0];
    const record = await addFiles.openMakerRecord(bytes(maker.record), settingsKey, {
        userId: who.userId,
        workspaceId: who.workspaceId,
        nodeId: who.folder,
        linkId: link.id,
        generation: maker.generation,
    });
    expect(b64(record.token)).toBe(token);
    const again = await sealed(who, { id: link.id, ...record }, settingsKey, 2, null, 'Photos');
    expect(b64(again.secret)).toBe(b64(secret));
    const changed = await who.call('PATCH', `/add-links/${link.id}`, {
        workspaceId: who.workspaceId,
        generation: maker.generation,
        seal: again.fields,
    });
    expect(changed.body.link).toMatchObject({ hasPassword: false, maker: { generation: 2 } });

    expect((await visitor(token).visit(before.pass)).status).toBe(403);
    const after = await page(await visitor(token).open(), secret, null);
    expect(await after.title()).toBe('Photos');
    expect((await visitor(token).visit(after.pass)).status).toBe(200);
});

test('a token that never was, a stopped link’s, one past its date and a suspended account’s get the same answer', async () => {
    const who = await someone();
    const [stopped, past] = [await madeBy(who), await madeBy(who)];
    const suspended = await someone();
    const theirs = await madeBy(suspended);
    expect((await visitor(theirs.token).open()).status).toBe(200);
    const pass = (await page(await visitor(stopped.token).open(), stopped.secret, PASSWORD)).pass;
    const body = { workspaceId: who.workspaceId };
    expect((await who.call('DELETE', `/add-links/${stopped.link.id}`, body)).body).toEqual({
        revoked: true,
    });
    expect(await who.call('DELETE', `/add-links/${stopped.link.id}`, body)).toMatchObject({
        status: 404,
        body: { code: 'ended' },
    });
    await edge.db.execute(
        `update drive_add_links set expires_at = now() - interval '1 second' where id = '${past.link.id}'`,
    );

    await edge.db.execute(`update users set suspended_at = now() where id = '${suspended.userId}'`);

    for (const ask of ['open', 'visit'] as const) {
        const answers: { status: number; said: unknown }[] = [];
        for (const token of [b64(randomBytes(32)), stopped.token, past.token, theirs.token]) {
            const { status, body: said } = await visitor(token)[ask](pass);
            answers.push({ status, said });
        }
        expect(answers[0]).toMatchObject({ status: 404, said: { code: 'not-found' } });
        expect(answers).toEqual(answers.map(() => answers[0]));
    }
});

test('someone else signed in can do nothing with it by its id', async () => {
    const [who, other] = [await someone(), await someone()];
    const { link, token } = await madeBy(who);
    // As the drive's owner would ask, and as one of their own.
    for (const workspaceId of [who.workspaceId, other.workspaceId]) {
        for (const [method, path, body] of [
            ['PATCH', `/add-links/${link.id}`, { workspaceId, generation: 1, spaceLimit: null }],
            ['DELETE', `/add-links/${link.id}`, { workspaceId }],
        ] as const)
            expect((await other.call(method, path, body)).status, `${method} ${path}`).toBe(404);
    }
    const list = `/nodes/${who.folder}/add-links?workspaceId=`;
    expect((await other.call('GET', list + who.workspaceId)).status).toBe(404);
    expect((await other.call('GET', list + other.workspaceId)).body).toEqual({ links: [] });
    // Nor put one of their own on a folder that isn't theirs.
    const theirs = await madeBy({ ...who, call: other.call });
    expect(theirs.reply.status).toBe(404);
    expect((await visitor(token).open()).status).toBe(200);
});

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

test('it has an end date, a year away at most, when it is made and whenever that is changed', async () => {
    const who = await someone();
    const { link } = await madeBy(who);
    for (const [expiresAt, status] of [
        [null, 400],
        [inDays(-1), 400],
        [inDays(367), 400],
        [inDays(3650), 400],
        [inDays(365), 200],
    ] as const) {
        expect((await madeBy(who, { expiresAt })).reply.status, `made: ${expiresAt}`).toBe(status);
        const changed = await who.call('PATCH', `/add-links/${link.id}`, {
            workspaceId: who.workspaceId,
            generation: 1,
            expiresAt,
        });
        expect(changed.status, `changed: ${expiresAt}`).toBe(status);
    }
});

test('it takes 100 MB of space or more, or no limit', async () => {
    const who = await someone();
    for (const [spaceLimit, status] of [
        [String(100 * 1024 * 1024 - 1), 400],
        [String(100 * 1024 * 1024), 200],
        [null, 200],
    ] as const)
        expect((await madeBy(who, { spaceLimit })).reply.status, `${spaceLimit}`).toBe(status);
});

test('one address, and one link, can only be asked for so much a minute', async () => {
    const who = await someone();
    const [first, second] = [await madeBy(who), await madeBy(who)];
    const ask = async (token: string, times: number) => {
        const statuses = [];
        for (let i = 0; i < times; i++) statuses.push((await visitor(token).open()).status);
        return statuses;
    };
    // The link's own share, from whatever address.
    const asked = await ask(first.token, 120);
    expect(new Set(asked)).toEqual(new Set([200]));
    edge.state.address = '203.0.113.2';
    expect(await ask(first.token, 1)).toEqual([429]);
    // Another link still answers there, until that address has asked its 300 for any token at all.
    expect(await ask(second.token, 1)).toEqual([200]);
    const guesses = [];
    for (let i = 0; i < 298; i++) guesses.push(await visitor(b64(randomBytes(32))).open());
    expect(new Set(guesses.map(({ status }) => status))).toEqual(new Set([404]));
    expect(await ask(second.token, 1)).toEqual([429]);
    edge.state.address = '203.0.113.3';
    expect(await ask(second.token, 1)).toEqual([200]);
});
