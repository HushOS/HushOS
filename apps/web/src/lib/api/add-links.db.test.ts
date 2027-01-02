import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { newId } from '@hushos/crypto/ids';
import {
    generateKey,
    openMetadata,
    openVersion,
    sealMetadata,
    sealVersion,
    wrapNodeKey,
} from '@hushos/crypto/drive';
import { uploadAudienceDigest } from '@hushos/crypto/backup-record';
import { linkKeyFrom, passwordKey } from '@hushos/crypto/links';
import { metadataSavedStatement, versionSavedStatement } from '@hushos/crypto/signatures';
import { audienceSaid, openersOf } from '@hushos/drive/openers';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { endedRows } from '@/components/drive/sharing/add-link-words';
import * as addFiles from '../../../../../packages/crypto/src/drive/add-files';
import type { driveRepository, openAddTicket } from '@hushos/db';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as familyFixture from '../../../../../packages/db/test/sharing-family';
import type * as signedWrites from '../../../../../packages/db/test/signed';
import { loadEdge, type Edge, type Reply } from '@/test/auth-edge.server';

/*
 * A link that lets people add files, over HTTP and Postgres: made by a device with the real crypto,
 * opened by a stranger's page with nothing but the address and the password. What decides who may
 * make, change and end one is tested in packages/db (add-links.test.ts, family-shares.test.ts), and
 * what stops an upload through one there and in packages/drive (sent-files.test.ts). The store is
 * a stand-in: it takes the bytes' word for their size.
 */

vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        createMultipart: async () => 'multipart',
        abortMultipart: async () => {},
        completeMultipart: async () => ({ size: 1_048_576 }),
        presignPart: async (key: string) => `https://store.test/${key}`,
        presignGet: async (key: string) => `https://store.test/${key}`,
    }),
}));

// The rows' words, without the client behind them.
vi.mock('@/lib/drive/drive', () => ({
    formatDay: (iso: string) => iso.slice(0, 10),
    formatWhen: (iso: string) => iso.slice(0, 10),
    formatTime: (iso: string) => iso.slice(11, 16),
}));

let edge: Edge;
let drive: typeof driveRepository;
let openTicket: typeof openAddTicket;
let helpers: typeof dbHelpers;
let signed: typeof signedWrites;
let families: typeof familyFixture;

beforeAll(async () => {
    edge = await loadEdge({ NOTIFICATIONS_ENABLED: 'true', PUSH_RELAY_URL: RELAY });
    // After loadEdge: these open the database it chose.
    ({ driveRepository: drive, openAddTicket: openTicket } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    signed = await import('../../../../../packages/db/test/signed');
    families = await import('../../../../../packages/db/test/sharing-family');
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
const RELAY = 'https://relay.hush.example';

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
    const call = (
        method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
        path: string,
        body?: object,
    ) => edge.call(method, path, body, { cookie, api: '/api/drive', headers });
    return {
        userId: who.userId,
        email: who.email,
        workspaceId,
        folder: root.root.id,
        folderKeyEpoch: root.root.keyEpoch,
        // Only this test's: the server is given nothing that says what it is.
        folderKey: generateKey(),
        call,
        cookie,
    };
}

/* Everything a password goes into, sealed as the maker's device does (docs/editable-links-design.md 17). */
async function sealed(
    who: Person,
    link: { id: string; seed: Uint8Array; blind: Uint8Array; token: Uint8Array; pin: Uint8Array },
    settingsKey: Uint8Array,
    generation: number,
    password: string | null,
    title: string,
) {
    const ctx = { workspaceId: who.workspaceId, linkId: link.id };
    const { publicKeys } = await addFiles.addFilesKeys(link.seed, link.id);
    const secret = await addFiles.addFilesSecret(link, publicKeys, ctx);
    const salt = randomBytes(16);
    const fromPassword = await passwordKey(password, salt);
    const linkKey = await linkKeyFrom(secret, fromPassword);
    return {
        secret,
        fields: {
            salt: b64(salt),
            box: b64(await addFiles.sealAddFilesBox(link, publicKeys, linkKey, ctx)),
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
async function madeBy(who: Person, over: object = {}, password: string | null = PASSWORD) {
    const { id, seed: linkIdSeed } = await newId('link', who.workspaceId);
    const link = {
        ...addFiles.generateAddFilesSeed(),
        id,
        token: new Uint8Array(randomBytes(32)),
        pin: await addFiles.addFilesPin(id, null),
    };
    const settingsKey = new Uint8Array(randomBytes(32));
    const { secret, fields } = await sealed(who, link, settingsKey, 1, password, 'Holiday photos');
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
    return { link, settingsKey, secret, password, token: b64(link.token), reply };
}

/* A stranger's page: no session, the token in its header. */
const visitor = (token: string) => {
    const as = { api: '/api/drive', headers: { ...headers, 'x-link-token': token } };
    return {
        open: () => edge.call('GET', '/add-links/open', undefined, as),
        visit: (pass: Uint8Array, ticket?: string) =>
            edge.call('POST', '/add-links/visits', { pass: b64(pass), ticket }, as),
        send: (method: 'POST' | 'DELETE', path: string, body: object) =>
            edge.call(method, `/add-links/files${path}`, body, as),
        report: (body: object, cookie?: string) =>
            edge.call('POST', '/add-links/reports', body, { ...as, cookie }),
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

test('a stranger reports the page with its title as the server has it, and nothing of the folder', async () => {
    const who = await someone();
    const { link, secret, token } = await madeBy(who);
    const operator = await helpers.createTestAccount();
    await helpers.createTestIdentity(operator.userId);
    await helpers.setTestAdmin(operator.userId);
    const { body: opened } = await visitor(token).open();
    const seen = await page({ body: opened } as Reply, secret, PASSWORD);
    const { ticket } = (await visitor(token).visit(seen.pass)).body;
    const made = async (over: object = {}) => {
        const { id, seed } = await newId('report', who.workspaceId);
        return {
            id,
            reportIdSeed: seed,
            ticket,
            title: opened.link.title,
            category: 'malware',
            reason: 'It asks for passports.',
            reporterEmail: null,
            keys: [{ operatorUserId: operator.userId, keyEnvelope: b64(randomBytes(1224)) }],
            ...over,
        };
    };
    const rows = () => edge.db.select().from(edge.schema.driveReports);
    const refused = [
        // The path and the token alone, as somebody without the password has them.
        [await made({ ticket: b64(randomBytes(72)) }), undefined, 403],
        [await made({ title: b64(randomBytes(442)) }), undefined, 409],
        [
            await made({
                keys: [{ operatorUserId: who.userId, keyEnvelope: b64(randomBytes(1224)) }],
            }),
            undefined,
            409,
        ],
        [await made(), who.cookie, 409],
        // An id made for somebody else's workspace.
        [await made({ reportIdSeed: (await newId('report', randomUUID())).seed }), undefined, 400],
    ] as const;
    for (const [body, cookie, status] of refused)
        expect((await visitor(token).report(body, cookie)).status).toBe(status);
    expect(await rows()).toEqual([]);

    const sent = await made();
    expect((await visitor(token).report(sent)).body).toEqual({
        report: { id: sent.id },
        duplicate: false,
    });
    const [row] = await rows();
    expect(row).toMatchObject({ linkId: link.id, nodeId: null, reporterUserId: null });
    expect(b64(row!.pageTitle!)).toBe(opened.link.title);

    // Again is the same report, until this address has sent twenty in the hour.
    const again = await made();
    const statuses: number[] = [];
    while (statuses.length < 20 && statuses.at(-1) !== 429)
        statuses.push((await visitor(token).report(again)).status);
    expect(statuses[0]).toBe(200);
    expect(statuses.at(-1)).toBe(429);
    expect(await rows()).toHaveLength(1);
});

/* A file of 1 MB sent through the link by a stranger who has the password. */
async function sentThrough(
    who: Person,
    { link, secret, token, password }: Awaited<ReturnType<typeof madeBy>>,
    dropId = randomUUID(),
) {
    const visitors = visitor(token);
    const opened = await page(await visitors.open(), secret, password);
    const { ticket } = (await visitors.visit(opened.pass)).body;
    const object = await newId('object', who.workspaceId);
    const ctx = {
        workspaceId: who.workspaceId,
        linkId: link.id,
        dropId,
        objectId: object.id,
    };
    // The longest a name and a sender's can be, so that no length is refused on the way.
    const details = {
        name: 'é'.repeat(100) + '.jpg',
        mime: 'image/jpeg',
        modified: '2026-12-01T09:00:00.000Z',
        from: 'Erik',
    };
    const record = {
        contentKey: new Uint8Array(randomBytes(32)),
        plaintextSize: 1_000_000,
        thumbnailBytes: 0,
    };
    const drop = await addFiles.sealDrop({ suite: 3, record }, details, await opened.keys(), ctx);
    const begun = await visitors.send('POST', '', {
        ticket,
        id: ctx.dropId,
        objectId: object.id,
        objectIdSeed: object.seed,
        contentSuite: 3,
        chunkCount: 1,
        contentNonce: b64(randomBytes(16)),
        ciphertextSize: '1048576',
    });
    expect(begun.status).toBe(200);
    expect(begun.body.parts).toEqual([
        { partNumber: 1, length: 1_048_576, url: expect.stringContaining(object.id) },
    ]);
    const more = await visitors.send('POST', `/${ctx.dropId}/parts`, { ticket, from: 1, count: 1 });
    expect(more.body.parts).toEqual(begun.body.parts);
    const again = (await visitors.visit(opened.pass, ticket)).body.ticket;
    const parts = [{ partNumber: 1, etag: 'etag' }];
    const end = (on = visitors, shown = again) =>
        on.send('POST', `/${ctx.dropId}/complete`, {
            ticket: shown,
            objectId: ctx.objectId,
            keyEnvelope: b64(drop.keyEnvelope),
            body: b64(drop.bodyEnvelope),
            parts,
        });
    const whole = await end();
    expect(whole).toMatchObject({ status: 200, body: { received: true } });
    expect((await visitors.send('DELETE', `/${ctx.dropId}`, { ticket })).status).toBe(409);
    return { ctx, details, record, end };
}

/* Everything that waits for `who`, opened as one of their devices opens it, from the server's word alone. */
async function openedBy(who: Person, settingsKey: Uint8Array) {
    const { status, body } = await who.call('GET', '/add-links/waiting');
    expect(status).toBe(200);
    expect(body.after).toBeNull();
    return Promise.all(
        body.files.map(async (file: any) => {
            const link = body.links.find(({ id }: any) => id === file.linkId);
            const { seed } = await addFiles.openMakerRecord(bytes(link.record), settingsKey, {
                userId: who.userId,
                workspaceId: link.workspaceId,
                nodeId: link.nodeId,
                linkId: link.id,
                generation: link.generation,
            });
            const opened = await addFiles.openDrop(
                { keyEnvelope: bytes(file.keyEnvelope), bodyEnvelope: bytes(file.body) },
                await addFiles.addFilesKeys(seed, link.id),
                {
                    workspaceId: link.workspaceId,
                    linkId: link.id,
                    dropId: file.id,
                    objectId: file.objectId,
                },
                file.contentSuite,
            );
            const ended = link.ended as boolean;
            return { file, ended, record: opened.file.record, details: opened.details };
        }),
    );
}

/* One of them as its maker's device asks for it: sealed anew under a key of the folder, and signed. */
async function sealedFor(
    who: Person,
    { file, record, details }: any,
    /* The file it already is, whose ids it keeps. */
    as?: { node: { id: string; idSeed: string }; versionId: string; versionIdSeed: string },
) {
    const [node, version] = as
        ? [
              { id: as.node.id, seed: as.node.idSeed },
              { id: as.versionId, seed: as.versionIdSeed },
          ]
        : [await newId('node', who.workspaceId), await newId('version', who.workspaceId)];
    const { workspaceId } = who;
    const at = { workspaceId, nodeId: node.id };
    const keyEpoch = (await drive.allocateKeyEpochs(workspaceId, 1))!.from;
    const epochs = { keyEpoch, parentKeyEpoch: who.folderKeyEpoch };
    const nodeKey = generateKey();
    const metadata = await sealMetadata(
        {
            name: details.name,
            mime: details.mime,
            modified: details.modified,
            size: record.plaintextSize,
        },
        nodeKey,
        { ...at, metadataVersion: 1 },
    );
    const of = { ...at, versionId: version.id, objectId: file.objectId };
    const content = await sealVersion(record, nodeKey, { ...of, suite: file.contentSuite });
    const sign = async (statement: Promise<Uint8Array>) =>
        b64(helpers.signerFor(who.userId).sign(Buffer.from(await statement)));
    return {
        nodeKey,
        asked: {
            linkId: file.linkId,
            id: file.id,
            audience: b64(drive.audienceDigest([])),
            node: {
                id: node.id,
                idSeed: node.seed,
                parentId: who.folder,
                ...epochs,
                keyEnvelope: b64(
                    await wrapNodeKey(nodeKey, who.folderKey, {
                        ...at,
                        ...epochs,
                        parentId: who.folder,
                    }),
                ),
                metadataEnvelope: b64(metadata),
                metadataSignature: await sign(
                    metadataSavedStatement({ ...at, kind: 'file', metadataVersion: 1 }, metadata),
                ),
            },
            versionId: version.id,
            versionIdSeed: version.seed,
            contentKeyEnvelope: b64(content),
            versionSignature: await sign(
                versionSavedStatement({ ...of, contentSuite: file.contentSuite }, content),
            ),
        },
    };
}

test('what a stranger sends waits sealed, opens for the maker alone, and becomes a file of theirs', async () => {
    const [who, other] = [await someone(), await someone()];
    const made = await madeBy(who);
    const { ctx, details, record } = await sentThrough(who, made);
    // Stopped, the link still keeps what opens it.
    await who.call('DELETE', `/add-links/${made.link.id}`, { workspaceId: who.workspaceId });
    const [waits, ...none] = await openedBy(who, made.settingsKey);
    expect(none).toEqual([]);
    expect(waits).toMatchObject({
        ended: true,
        details,
        record,
        file: { id: ctx.dropId, url: expect.stringContaining(ctx.objectId) },
    });

    const { asked, nodeKey } = await sealedFor(who, waits);
    const body = { workspaceId: who.workspaceId, files: [asked] };
    const path = '/add-links/waiting/take-in';
    // Somebody else, who knows every id of it.
    expect(await other.call('GET', '/add-links/waiting')).toMatchObject({
        body: { links: [], files: [] },
    });
    expect((await other.call('POST', path, body)).status).toBe(404);
    const file = `/add-links/${made.link.id}/waiting/${ctx.dropId}`;
    const deleted = (by: Person, { workspaceId }: Person) =>
        by.call('DELETE', file, { workspaceId });
    expect((await deleted(other, who)).status).toBe(404);
    expect((await deleted(other, other)).body).toEqual({ deleted: false });

    for (let asks = 0; asks < 2; asks++) {
        const { status, body: said } = await who.call('POST', path, body);
        expect(status).toBe(200);
        expect(said.results).toMatchObject([
            { id: ctx.dropId, status: 'taken', node: { id: asked.node.id } },
        ]);
    }
    const listing = await who.call(
        'GET',
        `/nodes/${who.folder}/children?workspaceId=${who.workspaceId}`,
    );
    const [node] = listing.body.children;
    const at = { workspaceId: who.workspaceId, nodeId: node.id };
    const name = await openMetadata(bytes(node.metadataEnvelope), nodeKey, {
        ...at,
        metadataVersion: node.metadataVersion,
    });
    expect(name.name).toBe(details.name);
    const { id: versionId, objectId, contentSuite, contentKeyEnvelope } = node.currentVersion;
    expect(
        await openVersion(bytes(contentKeyEnvelope), nodeKey, {
            ...at,
            versionId,
            objectId,
            suite: contentSuite,
        }),
    ).toEqual(record);
    expect(objectId).toBe(ctx.objectId);
    // What the app offers Report by.
    expect(node.currentVersion.byLink).toBe(true);
    expect((await who.call('GET', '/add-links/waiting')).body).toMatchObject({ files: [] });
    expect((await deleted(who, who)).body).toEqual({ deleted: false });
});

/* The answer to its end was lost, and a page that heard "no such upload" would send it all again. */
test('asked for its end again after it was taken in, one is received, through its own link alone', async () => {
    const who = await someone();
    const [made, other] = [await madeBy(who), await madeBy(who)];
    const { end } = await sentThrough(who, made);
    const [waits] = await openedBy(who, made.settingsKey);
    const { asked } = await sealedFor(who, waits);
    const body = { workspaceId: who.workspaceId, files: [asked] };
    const { body: said } = await who.call('POST', '/add-links/waiting/take-in', body);
    expect(said.results).toMatchObject([{ status: 'taken' }]);
    expect(await end()).toMatchObject({ status: 200, body: { received: true } });

    const elsewhere = visitor(other.token);
    const opened = await page(await elsewhere.open(), other.secret, PASSWORD);
    const { ticket } = (await elsewhere.visit(opened.pass)).body;
    expect((await end(elsewhere, ticket)).status).toBe(404);
});

test('its maker’s device is told that files came, by ids alone, and nobody else’s is', async () => {
    const [who, other] = [await someone(), await someone()];
    const pings: { handle: string; id: string; class: string }[] = [];
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
        if (String(url) !== `${RELAY}/v1/ping`) throw new Error(`Unexpected request to ${url}.`);
        pings.push(JSON.parse(init?.body as string));
        return new Response(null, { status: 202 });
    });
    try {
        const notified = (by: Person, method: 'GET' | 'PUT', path: string, body?: unknown) =>
            edge.call(method, path, body, { cookie: by.cookie, api: '/api/notifications' });
        const registered = async (by: Person) => {
            const handle = randomBytes(32).toString('base64url');
            const target = { kind: 'relay', handle };
            expect((await notified(by, 'PUT', '/registration', target)).status).toBe(200);
            return handle;
        };
        const [handle] = [await registered(who), await registered(other)];
        const made = await madeBy(who);
        const { link } = made;
        /* What their device is told after the only ping since the last. */
        const told = async () => {
            await edge.quiet();
            expect(pings).toEqual([{ handle, id: expect.any(String), class: 'other' }]);
            const { id } = pings.pop()!;
            const { status, body } = await notified(who, 'GET', '');
            expect(status).toBe(200);
            const [event, ...others] = body.notifications;
            expect(others).toEqual([]);
            const { workspaceId, folder: nodeId } = who;
            expect(event).toMatchObject({ id, data: { workspaceId, nodeId, linkId: link.id } });
            expect(Object.keys(event.data)).toHaveLength(3);
            return event.kind;
        };
        await sentThrough(who, made);
        expect(await told()).toBe('link-files');
        await sentThrough(who, made);
        await edge.quiet();
        expect(pings).toEqual([]);

        // No room for another: its begin is refused.
        const { driveAddLinks } = edge.schema;
        await edge.db.update(driveAddLinks).set({ spaceLimit: 2n << 20n });
        await expect(sentThrough(who, made)).rejects.toThrow();
        expect(await told()).toBe('link-full');
    } finally {
        vi.unstubAllGlobals();
    }
});

/* Said otherwise by the two, what waits for the folder would never go in. */
test('who can open a folder is the same to its maker’s device and to the server, with a link past its end', async () => {
    const [who, sam] = [await someone(), await someone()];
    const made = await madeBy(who);
    const at = { workspaceId: who.workspaceId, nodeId: who.folder, granterUserId: who.userId };
    const shared = await drive.createShare({
        ...at,
        granteeUserId: sam.userId,
        role: 'viewer',
        keyEpoch: who.folderKeyEpoch,
        shareEnvelope: randomBytes(4565),
    });
    expect(shared.status).toBe('ok');
    const [live, past] = [randomUUID(), randomUUID()];
    for (const id of [live, past]) {
        const link = await drive.createLink({
            ...at,
            id,
            tokenHash: randomBytes(32),
            keyEpoch: who.folderKeyEpoch,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: false,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        expect(link.status).toBe('ok');
    }
    await edge.db.execute(
        `update drive_links set expires_at = now() - interval '1 second' where id = '${past}'`,
    );
    const { folder, workspaceId } = who;
    const list = async (of: string) =>
        (await who.call('GET', `/nodes/${folder}/${of}?workspaceId=${workspaceId}`)).body[of];
    const openers = await openersOf([folder], {
        shares: () => list('shares'),
        links: () => list('links'),
        noted: async () => [],
    });
    const said = audienceSaid(openers, null);
    expect(said.sort()).toEqual([`link:${live}`, `person:${sam.userId}`]);
    // And it is what the server takes a file on.
    await sentThrough(who, made);
    const [waits] = await openedBy(who, made.settingsKey);
    const { asked } = await sealedFor(who, waits);
    const { body } = await who.call('POST', '/add-links/waiting/take-in', {
        workspaceId,
        files: [{ ...asked, audience: uploadAudienceDigest(said) }],
    });
    expect(body.results).toMatchObject([{ status: 'taken' }]);
});

test('one that is refused, or gone, says so and holds up none beside it', async () => {
    const who = await someone();
    const made = await madeBy(who);
    for (let i = 0; i < 3; i++) await sentThrough(who, made);
    const waits = await openedBy(who, made.settingsKey);
    const [first, second, third] = (
        await Promise.all(waits.map((file) => sealedFor(who, file)))
    ).map(({ asked }) => asked);
    await who.call('DELETE', `/add-links/${made.link.id}/waiting/${second!.id}`, {
        workspaceId: who.workspaceId,
    });
    const files = [
        { ...first!, audience: b64(drive.audienceDigest([`person:${who.userId}`])) },
        second!,
        third!,
    ];
    const { body } = await who.call('POST', '/add-links/waiting/take-in', {
        workspaceId: who.workspaceId,
        files,
    });
    expect(body.results).toMatchObject([
        { id: first!.id, status: 'refused', code: 'audience-changed' },
        { id: second!.id, status: 'gone' },
        { id: third!.id, status: 'taken' },
    ]);
    const left = await openedBy(who, made.settingsKey);
    expect(left.map(({ file }) => file.id)).toEqual([first!.id]);
    const list = `/nodes/${who.folder}/add-links?workspaceId=${who.workspaceId}`;
    const { links, undo } = (await who.call('GET', list)).body;
    expect(links[0].maker).toMatchObject({ waiting: 1, files: 2, bytes: String(2 * 1_048_576) });
    // The one that waits deleted, the one taken in to the Trash, and the link over.
    const { id: linkId } = made.link;
    expect(undo).toEqual([
        {
            linkId,
            madeById: who.userId,
            endedAt: null,
            since: null,
            files: 1,
            changed: 0,
            waiting: 1,
            waitingUntil: expect.any(String),
        },
    ]);
    const undone = await who.call('POST', `/add-links/${linkId}/undo`, {
        workspaceId: who.workspaceId,
        waitingUntil: undo[0].waitingUntil,
    });
    expect(undone).toMatchObject({ status: 200, body: { trashed: 1, deleted: 1 } });
    expect((await who.call('GET', list)).body).toEqual({ links: [], undo: [] });
    expect((await visitor(made.token).open()).status).toBe(404);
});

test('two links that end at one moment are told apart by what the server says of them', async () => {
    const who = await someone();
    const made = [await madeBy(who), await madeBy(who), await madeBy(who)];
    for (const [at, times] of [1, 1, 2].entries())
        for (let i = 0; i < times; i++) await sentThrough(who, made[at]!);
    // All three run out at one moment, and are ended in one go, as a family's setting ends them.
    await edge.db.execute(`update drive_add_links set expires_at = now() - interval '1 minute'`);
    const { endExpiredAddLinks } = await import('@hushos/db');
    expect(await endExpiredAddLinks()).toBe(3);

    const list = `/nodes/${who.folder}/add-links?workspaceId=${who.workspaceId}`;
    const read = async () => {
        const { links, undo } = (await who.call('GET', list)).body;
        expect(links).toEqual([]);
        return endedRows(undo, () => 'Sam');
    };
    const rows = await read();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map(({ undo }) => undo.endedAt)).size).toBe(1);
    const said = rows.map(({ name, line }) => `${name}: ${line}`);
    expect(new Set(said).size).toBe(3);
    expect(rows.find(({ undo }) => undo.waiting === 2)!.name).toBe('Link ended');
    expect(said.filter((words) => /^Link [12] ended: /.test(words))).toHaveLength(2);
    // Each keeps its number when they are read again, as the question does.
    expect((await read()).map(({ undo, name }) => [undo.linkId, name])).toEqual(
        rows.map(({ undo, name }) => [undo.linkId, name]),
    );
});

test('two links’ senders who chose the same id for a file don’t hold each other up', async () => {
    const who = await someone();
    const [first, second] = [await madeBy(who), await madeBy(who)];
    const { ctx } = await sentThrough(who, first);
    await sentThrough(who, second, ctx.dropId);
    // Each link's record opens with its own settings key here, so one is opened at a time.
    const { files } = (await who.call('GET', '/add-links/waiting')).body;
    const asked = await Promise.all(
        files.map(
            async (file: any) =>
                (
                    await sealedFor(who, {
                        file,
                        details: { name: 'a.jpg', mime: null, modified: null },
                        record: {
                            contentKey: generateKey(),
                            plaintextSize: 1,
                            thumbnailBytes: 0,
                        },
                    })
                ).asked,
        ),
    );
    const { body } = await who.call('POST', '/add-links/waiting/take-in', {
        workspaceId: who.workspaceId,
        files: asked,
    });
    expect(body.results).toMatchObject([{ status: 'taken' }, { status: 'taken' }]);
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
            ['POST', `/add-links/${link.id}/undo`, { workspaceId, waitingUntil: null }],
        ] as const)
            expect((await other.call(method, path, body)).status, `${method} ${path}`).toBe(404);
    }
    const list = `/nodes/${who.folder}/add-links?workspaceId=`;
    expect((await other.call('GET', list + who.workspaceId)).status).toBe(404);
    expect((await other.call('GET', list + other.workspaceId)).body).toEqual({
        links: [],
        undo: [],
    });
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
    const nothing = { workspaceId: who.workspaceId, generation: 1 };
    expect((await who.call('PATCH', `/add-links/${link.id}`, nothing)).body).toMatchObject({
        code: 'invalid',
    });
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

/* A manager, a plain member and somebody outside, the first two in one family's folder. */
async function relatives() {
    const [manager, member, outsider] = [await someone(), await someone(), await someone()];
    const f = await families.familyOf('everyone', { people: [manager, member, outsider] });
    const there = {
        workspaceId: f.areaId,
        folder: f.root.id,
        folderKeyEpoch: f.root.keyEpoch,
        folderKey: generateKey(),
    };
    return { f, manager: { ...manager, ...there }, member: { ...member, ...there }, outsider };
}
const documentOver = (over: number) => ({
    over,
    envelope: b64(randomBytes(1064)),
    workspaceKeyVersion: 1,
});
/* What waits for a member, whoever's link brought it, opened with what the folder's document would hold. */
async function openedWith(who: Person, link: { id: string; seed: Uint8Array }) {
    const { status, body } = await who.call('GET', '/add-links/waiting?everyone=1');
    expect(status).toBe(200);
    const keys = await addFiles.addFilesKeys(link.seed, link.id);
    const opened = await Promise.all(
        body.files.map(async (file: any) => {
            const sent = await addFiles.openDrop(
                { keyEnvelope: bytes(file.keyEnvelope), bodyEnvelope: bytes(file.body) },
                keys,
                {
                    workspaceId: who.workspaceId,
                    linkId: link.id,
                    dropId: file.id,
                    objectId: file.objectId,
                },
                file.contentSuite,
            );
            return { file, record: sent.file.record, details: sent.details };
        }),
    );
    return { links: body.links, opened };
}

/* Without a password: stretching one takes seconds, and nothing here is about it. */
const inFamily = (who: Person, over: object = {}) => madeBy(who, over, null);

test('in a family’s folder a link goes with its document, and what it brings is any member’s to take in', async () => {
    const { f, manager, member } = await relatives();
    const bare = await inFamily(member);
    expect(bare.reply).toMatchObject({
        status: 409,
        body: { code: 'unsupported', message: 'Update HushOS to make this link.' },
    });
    const document = documentOver(0);
    const made = await inFamily(member, { document });
    expect(made.reply).toMatchObject({
        status: 200,
        body: { document: { version: 1, envelope: document.envelope } },
    });
    // Another device's, from before that one: it is told what there is now.
    expect((await inFamily(manager, { document: documentOver(0) })).reply).toMatchObject({
        status: 409,
        body: { code: 'stale', data: { document: { version: 1 } } },
    });
    // Which key it is under is said with it: a device that is behind must not take it for damaged.
    const kept = `/workspaces/${f.areaId}/documents`;
    expect((await manager.call('GET', `${kept}/add-links`)).body).toMatchObject({
        document: { version: 1, envelope: document.envelope, workspaceKeyVersion: 1 },
    });
    const { ctx, details } = await sentThrough(member, made);
    expect((await manager.call('GET', '/add-links/waiting')).body).toMatchObject({ files: [] });
    const { links, opened } = await openedWith(manager, made.link);
    expect(links).toEqual([
        {
            id: made.link.id,
            workspaceId: f.areaId,
            nodeId: f.root.id,
            madeById: member.userId,
            ended: false,
            path: [f.root.id],
            trashed: [],
        },
    ]);
    expect(opened).toMatchObject([{ details, file: { id: ctx.dropId } }]);

    const audience = b64(drive.audienceDigest([`family:${f.groupId}`]));
    const keyId = b64(randomBytes(16));
    const { asked } = await sealedFor(manager, opened[0]);
    const taking = async (file: object) => {
        const { status, body } = await manager.call('POST', '/add-links/waiting/take-in', {
            workspaceId: f.areaId,
            readBack: true,
            files: [{ ...asked, audience, keyId, ...file }],
        });
        expect(status, JSON.stringify(body)).toBe(200);
        return body.results[0];
    };
    const first = await taking({});
    expect(first).toMatchObject({ status: 'taken', node: { id: asked.node.id } });
    const { fileVersions, driveSentFiles } = edge.schema;
    const [version] = await edge.db.select().from(fileVersions);
    expect(b64(version!.keyId!)).toBe(keyId);

    // Nobody has said that it opens: after a while each member's device is given it again.
    expect((await openedWith(member, made.link)).opened).toEqual([]);
    await edge.db.update(driveSentFiles).set({ takenAt: new Date(Date.now() - 11 * 60_000) });
    const again = (await openedWith(member, made.link)).opened;
    expect(again).toMatchObject([
        {
            file: {
                taken: {
                    nodeId: asked.node.id,
                    versionId: asked.versionId,
                    takenSeq: first.takenSeq,
                },
            },
        },
    ]);
    // It doesn't, say: sealed anew over the key that was read, under the ids it has.
    const anew = (await sealedFor(manager, opened[0], asked)).asked;
    const mends = asked.node.keyEnvelope;
    const second = await taking({ ...anew, audience, mends });
    expect(second).toMatchObject({
        status: 'taken',
        node: { keyEnvelope: anew.node.keyEnvelope },
    });
    const { dropId: id, objectId } = ctx;
    const close = async (who: Person, { takenSeq }: { takenSeq: number }) =>
        (
            await who.call('POST', '/add-links/waiting/close', {
                workspaceId: f.areaId,
                files: [{ linkId: made.link.id, id, objectId, takenSeq }],
            })
        ).body;
    // The first device's word comes late: it is about a file that is sealed anew by now.
    expect(await close(manager, first)).toEqual({ closed: 0 });
    expect(await close(member, second)).toEqual({ closed: 1 });
    expect(await close(manager, second)).toEqual({ closed: 0 });
});

test('a family’s manager answers for the link of a member who went, and its page says it is shut meanwhile', async () => {
    const { f, manager, member, outsider } = await relatives();
    const [one, two] = [
        await inFamily(member, { document: documentOver(0) }),
        await inFamily(member, { document: documentOver(1) }),
    ];
    // The manager's new password, without a record: the maker is told which one theirs is of.
    const { makerRecord: _, ...seal } = (
        await sealed(manager, two.link, two.settingsKey, 2, 'another password', 'Photos')
    ).fields;
    const changed = await manager.call('PATCH', `/add-links/${two.link.id}`, {
        workspaceId: f.areaId,
        generation: 1,
        seal,
    });
    expect(changed).toMatchObject({
        status: 200,
        body: { link: { maker: null, manage: { generation: 2, title: seal.title } } },
    });
    const list = `/nodes/${f.root.id}/add-links?workspaceId=${f.areaId}`;
    expect((await member.call('GET', list)).body.links[1].maker).toMatchObject({
        generation: 2,
        recordGeneration: 1,
    });

    const seen = await page(await visitor(one.token).open(), one.secret, one.password);
    const { ticket } = (await visitor(one.token).visit(seen.pass)).body;
    await f.next([{ name: 'sharing', value: 'everyone' }], { left: 'removed' });
    const shut = {
        status: 423,
        body: { code: 'held', message: 'This link isn’t taking files right now.' },
    };
    expect(await visitor(one.token).open()).toMatchObject(shut);
    expect(await visitor(one.token).visit(seen.pass)).toMatchObject(shut);
    expect(
        await visitor(one.token).send('POST', `/${randomUUID()}/parts`, {
            ticket,
            from: 1,
            count: 1,
        }),
    ).toMatchObject(shut);

    const all = `/workspaces/${f.areaId}/add-links`;
    const listed = async (who: Person = manager) => (await who.call('GET', all)).body;
    const { links, ended } = await listed();
    expect(ended).toEqual([]);
    expect(links).toMatchObject([
        { id: one.link.id, choice: { after: 'removed' }, maker: null, manage: { generation: 1 } },
        { id: two.link.id, choice: { after: 'removed' } },
    ]);
    for (const who of [member, outsider]) expect((await who.call('GET', all)).status).toBe(404);
    // The phones name no choice yet, which says that the link was shown with none.
    const off = async (since?: string | null) =>
        (
            await manager.call('DELETE', `/add-links/${one.link.id}`, {
                workspaceId: f.areaId,
                since,
            })
        ).status;
    expect(await off()).toBe(409);
    const undo = { workspaceId: f.areaId, waitingUntil: null };
    const undone = await manager.call('POST', `/add-links/${one.link.id}/undo`, undo);
    expect(undone).toMatchObject({ status: 409, body: { code: 'stale' } });
    const keep = (who: Person, since: string) =>
        who.call('POST', `/add-links/${one.link.id}/keep`, { workspaceId: f.areaId, since });
    expect((await keep(manager, '2026-12-01T00:00:00.000Z')).status).toBe(409);
    expect((await keep(member, links[0].choice.since)).status).toBe(404);
    const kept = await keep(manager, links[0].choice.since);
    expect(kept.status).toBe(200);
    expect(kept.body.link).not.toHaveProperty('choice');
    expect(await off(links[0].choice.since)).toBe(409);
    expect((await visitor(one.token).open()).status).toBe(200);

    // The second's entry isn't in the document the manager's device read.
    const lost = (documentVersion: number) =>
        manager.call('POST', `/add-links/${two.link.id}/lost`, {
            workspaceId: f.areaId,
            documentVersion,
        });
    expect((await lost(1)).status).toBe(409);
    expect((await lost(2)).body).toMatchObject({ link: { choice: { after: 'lost' } } });
    const replace = async () => {
        const old = (await listed()).links.find(({ id }: any) => id === two.link.id);
        const { id, spaceLimit, expiresAt, choice, manage } = old;
        const { generation, title } = manage;
        const replaces = { id, generation, title, spaceLimit, expiresAt, since: choice.since };
        return inFamily(manager, { document: documentOver(2), replaces });
    };
    expect((await replace()).reply).toMatchObject({
        status: 409,
        body: {
            code: 'folder-owed-keys',
            message: 'This folder is being updated. Try again in a moment.',
        },
    });
    // The new keys that the removal made due.
    await edge.db.execute(`update workspaces set rotation_due_at = null where id = '${f.areaId}'`);
    const replaced = await replace();
    expect(replaced.reply.status).toBe(200);
    expect((await listed()).links.map(({ id }: any) => id)).toEqual([
        one.link.id,
        replaced.link.id,
    ]);
    expect(await off()).toBe(200);
});

test('links whose makers’ accounts are gone name nobody, and nobody as the same person', async () => {
    const { f, manager, member } = await relatives();
    const made = [
        await inFamily(member, { document: documentOver(0) }),
        await inFamily(member, { document: documentOver(1) }),
    ];
    await sentThrough(member, made[0]!);
    await edge.db.execute(`delete from users where id = '${member.userId}'`);
    const { links } = (await manager.call('GET', `/workspaces/${f.areaId}/add-links`)).body;
    const makers = links.map(({ madeById }: any) => madeById);
    const { opened, links: waiting } = await openedWith(manager, made[0]!.link);
    expect(opened).toHaveLength(1);
    expect(waiting[0].madeById).toBe(makers[0]);
    expect(new Set(makers).size).toBe(2);
    const people = (await edge.db.select().from(edge.schema.users)).map(({ id }) => id);
    for (const id of [...makers, ...makers.map(() => member.userId)])
        expect(people).not.toContain(id);
    expect(makers).not.toContain(member.userId);

    // Its page is still there to be reported, by somebody who isn't signed in as well.
    const operator = await helpers.createTestAccount();
    await helpers.createTestIdentity(operator.userId);
    await helpers.setTestAdmin(operator.userId);
    const opens = await visitor(made[0]!.token).open();
    const seen = await page(opens, made[0]!.secret, null);
    const { ticket } = (await visitor(made[0]!.token).visit(seen.pass)).body;
    const { id, seed } = await newId('report', f.areaId);
    const reported = await visitor(made[0]!.token).report({
        id,
        reportIdSeed: seed,
        ticket,
        title: opens.body.link.title,
        category: 'malware',
        reason: 'It asks for passports.',
        reporterEmail: null,
        keys: [{ operatorUserId: operator.userId, keyEnvelope: b64(randomBytes(1224)) }],
    });
    expect(reported.status).toBe(200);
    const [report] = await edge.db.select().from(edge.schema.driveReports);
    expect(report).toMatchObject({ linkId: made[0]!.link.id, uploaderUserId: null });
});

test('a page whose title a manager changed is reported as that manager’s, by its maker too', async () => {
    const { f, manager, member } = await relatives();
    const made = await inFamily(member, { document: documentOver(0) });
    const title = b64(randomBytes(442));
    const changed = await manager.call('PATCH', `/add-links/${made.link.id}`, {
        workspaceId: f.areaId,
        generation: 1,
        title,
    });
    expect(changed.status).toBe(200);
    const operator = await helpers.createTestAccount();
    await helpers.createTestIdentity(operator.userId);
    await helpers.setTestAdmin(operator.userId);
    const visitors = visitor(made.token);
    const { pass } = await page(await visitors.open(), made.secret, null);
    const { ticket } = (await visitors.visit(pass)).body;
    const report = async (who: Person) => {
        const { id, seed } = await newId('report', f.areaId);
        const body = {
            id,
            reportIdSeed: seed,
            ticket,
            title,
            category: 'malware',
            reason: 'It asks for passports.',
            reporterEmail: null,
            keys: [{ operatorUserId: operator.userId, keyEnvelope: b64(randomBytes(1224)) }],
        };
        return visitors.report(body, who.cookie);
    };
    expect((await report(manager)).status).toBe(409);
    expect((await report(member)).status).toBe(200);
    const rows = await edge.db.select().from(edge.schema.driveReports);
    expect(rows).toMatchObject([{ uploaderUserId: manager.userId }]);
});

test('a family’s document of links is written only in a family’s folder', async () => {
    const { f, manager } = await relatives();
    const own = await someone();
    const put = (who: Person, workspaceId: string) =>
        who.call('PUT', `/workspaces/${workspaceId}/documents/add-links`, {
            version: 0,
            envelope: b64(randomBytes(1064)),
            keyVersion: 1,
        });
    expect((await put(own, own.workspaceId)).status).toBe(400);
    expect(await put(manager, f.areaId)).toMatchObject({
        status: 200,
        body: { document: { kind: 'add-links', version: 1 } },
    });
});

test('whoever deletes for good is told how many wait there, and says so as they delete', async () => {
    const { f, manager, member } = await relatives();
    const link = await inFamily(member, { document: documentOver(0) });
    await sentThrough(member, link);
    const counts = async (who: Person, of = '') =>
        (await who.call('GET', `/add-links/waiting/counts${of}`)).body.links;
    // Not even of their own link: they can't delete the family's folder.
    expect(await counts(member)).toEqual([]);
    const [told] = await counts(manager);
    expect(told).toEqual({
        linkId: link.link.id,
        workspaceId: f.areaId,
        nodeId: f.root.id,
        path: [f.root.id],
        trashed: [],
        files: 1,
        // To the microsecond, and sent back as it was said.
        until: expect.stringMatching(/T[\d:]{8}\.\d{6}Z$/),
    });
    // Of what emptying that Trash takes: nothing, as the folder isn't in it.
    expect(await counts(manager, `?trash=${f.areaId}&upTo=4711`)).toEqual([]);
    const never = `/add-links/waiting/counts?trash=${f.areaId}&upTo=yesterday`;
    expect((await manager.call('GET', never)).status).toBe(400);
    await sentThrough(member, link);

    const { linkId, files, until } = told;
    const leaves = (who: Person, body: object) =>
        edge.call('POST', `/groups/${f.groupId}/leave`, body, {
            cookie: who.cookie,
            api: '/api',
            headers,
        });
    const left = await leaves(member, {});
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    // Whoever is the last one there takes the folder with them.
    const waiting = [{ linkId, files: 2, until: expect.any(String) }];
    expect(await leaves(manager, {})).toMatchObject({
        status: 409,
        body: {
            code: 'files-waiting',
            message: '2 files sent through links are waiting here. Update HushOS to delete them.',
            data: { waiting },
        },
    });
    const refused = await leaves(manager, { waiting: [{ linkId, files, until }] });
    expect(refused).toMatchObject({
        status: 409,
        body: { message: 'More files came in.', data: { waiting } },
    });
    // Asked again, the links go off first: with a stale number too, from when on it can't grow.
    const again = { waiting: [{ linkId, files, until }], endLinks: true };
    expect(await leaves(manager, again)).toMatchObject({
        status: 409,
        body: { data: { waiting } },
    });
    expect((await visitor(link.token).open()).status).not.toBe(200);
    const gone = await leaves(manager, { waiting: refused.body.data.waiting, endLinks: true });
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(await edge.db.select().from(edge.schema.driveSentFiles)).toEqual([]);
});
