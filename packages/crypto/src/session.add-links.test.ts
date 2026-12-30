import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity, publicIdentity } from './account/identity';
import { openMetadata, openNodeKey, openVersion } from './drive/drive';
import { UNKNOWN_PHOTO } from './drive/photo';
import { addFilesKeys, openMakerRecord, sealDrop } from './drive/add-files';
import { createAddLinksSession, type SentFile } from './drive/session-add-links';
import { createWorkspaceGrant, openWorkspaceKey } from './drive/workspace';
import { deriveId } from './primitives/ids';
import { decode, encode } from './primitives/keys';
import {
    metadataSavedStatement,
    verifyStatement,
    versionSavedStatement,
} from './primitives/signatures';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from './session';
import { createSettingsKey } from './trust/contacts';

/*
 * A link that lets people add files, in the workers of the two people it is between: its maker's, on
 * two devices, and a stranger's page. What each side is given is only what the server would hand over.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [FOLDER, LINK, OTHER_LINK, REPORT] = [1, 2, 3, 6].map(uuid) as [
    string,
    string,
    string,
    string,
];
const PASSWORD = 'a password for senders';
const bytes = (count: number) => new Uint8Array(randomBytes(count));
const { fingerprint: _, ...photo } = UNKNOWN_PHOTO;

/* The store: what a page PUTs, by address, and what a device reads of it. */
const stored = new Map<string, Uint8Array>();
beforeEach(() => {
    stored.clear();
    vi.stubGlobal(
        'XMLHttpRequest',
        class {
            upload = {};
            status = 200;
            url = '';
            onload = () => {};
            open(_method: string, url: string) {
                this.url = url;
            }
            setRequestHeader() {}
            getResponseHeader = () => 'etag';
            send(body: Uint8Array) {
                stored.set(this.url, body.slice());
                queueMicrotask(() => this.onload());
            }
            abort() {}
        },
    );
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const [start, end] = (init.headers as { Range: string }).Range.slice('bytes='.length)
            .split('-')
            .map(Number) as [number, number];
        return new Response(stored.get(url)!.slice(start, end + 1), { status: 206 });
    });
});
afterEach(() => vi.unstubAllGlobals());

function worker() {
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<CryptoResults[K]>;
    return Object.assign(call, { lock: () => session.reset() });
}

/* The maker's account: what each of their devices opens, and one device with their folder open. */
async function maker(userId = USER) {
    const root = bytes(32);
    const identity = await createIdentity(root, userId);
    const grant = await createWorkspaceGrant(root, userId, WS, 1);
    const { envelope: settingsKey, key: opened } = await createSettingsKey(root.slice(), userId);
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    async function device() {
        const call = worker();
        await call('restore', { deviceKey, bundle });
        await call('identityOpen', { userId, identity });
        await call('driveOpenWorkspace', { userId, workspaceId: WS, grant });
        await call('settingsKeyOpen', { userId, settingsKey });
        return call;
    }
    const call = await device();
    const { nodes } = await call('driveCreateNodes', {
        workspaceId: WS,
        nodes: [
            {
                id: FOLDER,
                kind: 'folder',
                parentId: WS,
                parentKeyEpoch: 1,
                keyEpoch: 1,
                metadata: { name: 'Inbox', mime: null, size: null, modified: null },
            },
        ],
    });
    const folder = {
        parentId: WS,
        parentKeyEpoch: 1,
        keyEpoch: 1,
        metadataVersion: 1,
        ...nodes[0]!,
    };
    const folderKey = await openNodeKey(
        decode(nodes[0]!.keyEnvelope),
        await openWorkspaceKey(root, userId, grant),
        { workspaceId: WS, nodeId: FOLDER, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 },
    );
    return { call, device, folder, folderKey, identity, deviceKey, bundle, settingsKey: opened };
}
type Maker = Awaited<ReturnType<typeof maker>>;
const make = (call: Maker['call'], linkId = LINK, password: string | null = PASSWORD) =>
    call('driveAddLinkMake', {
        userId: USER,
        workspaceId: WS,
        nodeId: FOLDER,
        linkId,
        password,
        title: 'Holiday photos',
    });
type MadeLink = CryptoResults['driveAddLinkMake'];
const recordOf = ({ makerRecord }: Pick<MadeLink, 'makerRecord'>, over: object = {}) => ({
    workspaceId: WS,
    nodeId: FOLDER,
    linkId: LINK,
    generation: 1,
    record: makerRecord,
    ...over,
});
const openPage = (
    call: ReturnType<typeof worker>,
    link: Pick<MadeLink, 'secret' | 'salt' | 'box' | 'title'>,
    password: string | null = PASSWORD,
    linkId = LINK,
) =>
    call('driveAddPageOpen', {
        workspaceId: WS,
        linkId,
        secret: link.secret,
        password,
        salt: link.salt,
        box: link.box,
        title: link.title,
    });

const details = {
    name: 'beach.jpg',
    mime: 'image/jpeg',
    modified: '2026-12-01T09:00:00.000Z',
    from: 'Erik',
};
/* One file from a page that is open to the store, as the server then lists it. */
async function send(call: ReturnType<typeof worker>, content: Uint8Array, at: number, link = LINK) {
    const [dropId, objectId] = [uuid(100 + at), uuid(200 + at)];
    const prepared = await call('driveSentPrepare', {
        workspaceId: WS,
        linkId: link,
        dropId,
        objectId,
        plaintextSize: content.length,
        thumbnail: new Uint8Array(900).fill(9),
        details,
    });
    const file = new Blob([content.slice()]);
    const url = `https://store.test/${objectId}`;
    for (let index = 0; index < prepared.chunkCount; index++) {
        await call('driveUploadEncrypt', { objectId, file, index });
        const sent = await call('driveUploadSend', { objectId, index, url: `${url}/${index}` });
        expect(sent.ok).toBe(true);
    }
    const parts = Array.from({ length: prepared.chunkCount }, (_, i) => stored.get(`${url}/${i}`)!);
    stored.set(url, new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer()));
    const waits: SentFile = {
        linkId: link,
        id: dropId,
        objectId,
        contentSuite: 3,
        ...prepared,
        ciphertextSize: String(prepared.ciphertextSize),
    };
    expect(stored.get(url)!.length).toBe(prepared.ciphertextSize);
    return { waits, url };
}
async function prove(call: Maker['call'], objectId: string, url: string) {
    const { chunkCount } = await call('driveSentRead', { reader: 'proof', objectId });
    return call('driveDownloadChunk', { reader: 'proof', url, index: chunkCount - 1 });
}
const takeIn = (call: Maker['call'], objectId: string) =>
    call('driveSentTakeIn', {
        workspaceId: WS,
        objectId,
        node: { parentId: FOLDER, parentKeyEpoch: 1, keyEpoch: 2 },
        name: 'beach (1).jpg',
        photo,
    });

describe('a link that lets people add files', () => {
    test('what a stranger sends becomes a file on another of the maker’s devices, marked as sent', async () => {
        const who = await maker();
        const link = await make(who.call);
        const page = worker();
        expect((await openPage(page, link)).title).toBe('Holiday photos');
        const content = bytes(9_000_000);
        const { waits, url } = await send(page, content, 1);

        const call = await who.device();
        await call('driveOpenNodes', { workspaceId: WS, nodes: [who.folder] });
        const { files } = await call('driveSentOpen', {
            userId: USER,
            links: [recordOf(link)],
            files: [waits],
        });
        expect(files).toEqual([{ ...details, size: content.length }]);
        // Not before the store's bytes have shown that the sizes are true.
        await expect(takeIn(call, waits.objectId)).rejects.toThrow(/can’t be added yet/);
        // The page learns that it opens, and nothing of what is in it.
        expect(await prove(call, waits.objectId, url)).toEqual({
            ok: true,
            plaintext: new Uint8Array(0),
            index: 1,
        });
        // Listed again meanwhile, as every look at what waits does.
        await call('driveSentOpen', { userId: USER, links: [recordOf(link)], files: [waits] });
        // Known still, so that it isn't read again.
        const again = { reader: 'again', objectId: waits.objectId };
        expect(await call('driveSentRead', again)).toEqual({ chunkCount: 2, proven: true });
        await call('driveDownloadClose', { reader: 'again' });
        const taken = await takeIn(call, waits.objectId);
        // Taken in on two devices at once it is one file: its ids are the same on both.
        const third = await who.device();
        await third('driveOpenNodes', { workspaceId: WS, nodes: [who.folder] });
        await third('driveSentOpen', { userId: USER, links: [recordOf(link)], files: [waits] });
        await prove(third, waits.objectId, url);
        const { node, version: made } = await takeIn(third, waits.objectId);
        expect([node, made]).toEqual([taken.node, taken.version]);
        expect(await deriveId('node', WS, node.seed)).toBe(node.id);

        const at = { workspaceId: WS, nodeId: taken.node.id };
        const nodeKey = await openNodeKey(decode(taken.keyEnvelope), who.folderKey, {
            ...at,
            parentId: FOLDER,
            parentKeyEpoch: 1,
            keyEpoch: 2,
        });
        const metadata = decode(taken.metadataEnvelope);
        const opened = await openMetadata(metadata, nodeKey, { ...at, metadataVersion: 1 });
        expect(opened).toMatchObject({
            name: 'beach (1).jpg',
            mime: details.mime,
            size: content.length,
            modified: details.modified,
            attributes: { 'sent-link': LINK, 'sent-name': 'Erik' },
        });
        const version = { ...at, versionId: taken.version.id, objectId: waits.objectId };
        const envelope = decode(taken.contentKeyEnvelope);
        expect(await openVersion(envelope, nodeKey, { ...version, suite: 3 })).toMatchObject({
            plaintextSize: content.length,
            thumbnailBytes: 900,
        });
        // Signed as saved from a link: never as the maker's own writing.
        const key = decode(publicIdentity(who.identity).signingPublicKey);
        const holds = (statement: Uint8Array, signature: string) =>
            verifyStatement(statement, decode(signature), key);
        expect(
            await holds(
                await metadataSavedStatement({ ...at, kind: 'file', metadataVersion: 1 }, metadata),
                taken.metadataSignature,
            ),
        ).toBe(true);
        expect(
            await holds(
                await versionSavedStatement({ ...version, contentSuite: 3 }, envelope),
                taken.versionSignature,
            ),
        ).toBe(true);
    });

    test('a file whose last chunk isn’t the one it says is damaged, and is never taken in', async () => {
        const who = await maker();
        const link = await make(who.call);
        const page = worker();
        await openPage(page, link);
        const { waits, url } = await send(page, bytes(5000), 1);
        const links = [recordOf(link)];
        await who.call('driveSentOpen', { userId: USER, links, files: [waits] });
        const object = stored.get(url)!;
        object[10]! ^= 1;
        expect(await prove(who.call, waits.objectId, url)).toMatchObject({
            ok: false,
            damaged: true,
        });
        await expect(takeIn(who.call, waits.objectId)).rejects.toThrow(/can’t be added yet/);
        // The very bytes, read again: a store that was wrong once doesn't lose the file.
        object[10]! ^= 1;
        expect((await prove(who.call, waits.objectId, url)).ok).toBe(true);
        await takeIn(who.call, waits.objectId);
    });

    test('a proof that ends after the server listed another file under that object counts for neither', async () => {
        const who = await maker();
        const link = await make(who.call);
        const [page, elsewhere] = [worker(), worker()];
        await openPage(page, link);
        await openPage(elsewhere, link);
        const { waits, url } = await send(page, bytes(5000), 1);
        const object = stored.get(url)!;
        const { waits: other } = await send(elsewhere, bytes(5000), 1);
        stored.set(url, object);
        const open = (file: SentFile) =>
            who.call('driveSentOpen', { userId: USER, links: [recordOf(link)], files: [file] });
        await open(waits);
        const read = globalThis.fetch;
        let answer = () => {};
        const reading = new Promise<void>((begun) =>
            vi.stubGlobal('fetch', async (...asked: Parameters<typeof fetch>) => {
                begun();
                await new Promise<void>((resolve) => (answer = resolve));
                return read(...asked);
            }),
        );
        const proof = prove(who.call, waits.objectId, url);
        const refused = expect(proof).rejects.toThrow(/isn’t open here/);
        await reading;
        await open(other);
        answer();
        await refused;
        await expect(takeIn(who.call, waits.objectId)).rejects.toThrow(/can’t be added yet/);
    });

    test('one that doesn’t open, or lies about its size, keeps nothing beside it out', async () => {
        const who = await maker();
        const [link, other] = [await make(who.call), await make(who.call, OTHER_LINK)];
        const page = worker();
        await openPage(page, link);
        const [good, larger, moved, longer, garbled, later] = [
            await send(page, bytes(300), 1),
            await send(page, bytes(300), 2),
            await send(page, bytes(300), 3),
            await send(page, bytes(300), 4),
            await send(page, bytes(300), 5),
            await send(page, bytes(300), 7),
        ];
        // In a suite the box can say and nothing here takes in yet.
        const at = { workspaceId: WS, linkId: LINK, dropId: uuid(108), objectId: uuid(208) };
        const { seed } = await openMakerRecord(decode(recordOf(link).record), who.settingsKey, {
            userId: USER,
            workspaceId: WS,
            nodeId: FOLDER,
            linkId: LINK,
            generation: 1,
        });
        const some = new Uint8Array(32).fill(7);
        const next = await sealDrop(
            {
                suite: 4,
                record: {
                    contentKey: some,
                    plaintextSize: 300,
                    thumbnailBytes: 0,
                    thumbnailHash: null,
                },
                root: some,
            },
            details,
            (await addFilesKeys(seed, LINK)).publicKeys,
            at,
        );
        await openPage(page, other, PASSWORD, OTHER_LINK);
        const elsewhere = await send(page, bytes(300), 6, OTHER_LINK);
        const { files } = await who.call('driveSentOpen', {
            userId: USER,
            links: [
                recordOf(link),
                // As it was before a password changed since.
                recordOf(other, { linkId: OTHER_LINK, generation: 2 }),
            ],
            files: [
                {
                    ...larger.waits,
                    ciphertextSize: String(Number(larger.waits.ciphertextSize) + 1),
                },
                { ...moved.waits, objectId: uuid(299) },
                { ...longer.waits, chunkCount: 2 },
                { ...garbled.waits, contentNonce: 'AA' },
                // Its envelopes may be written as no version before it reads.
                { ...later.waits, contentSuite: 5, keyEnvelope: 'no drop', body: 'nor this' },
                {
                    ...later.waits,
                    id: at.dropId,
                    objectId: at.objectId,
                    contentSuite: 4,
                    keyEnvelope: encode(next.keyEnvelope),
                    body: encode(next.bodyEnvelope),
                },
                elsewhere.waits,
                good.waits,
            ],
        });
        expect(files.map((file) => ('error' in file ? file.error : file.name))).toEqual([
            'file',
            'file',
            'file',
            'file',
            'later',
            'later',
            'link',
            details.name,
        ]);
        await expect(
            who.call('driveSentRead', { reader: 'r', objectId: larger.waits.objectId }),
        ).rejects.toThrow(/isn’t open here/);
    });

    test('a wrong password and keys the address doesn’t name open no page, and nothing is sent from one', async () => {
        const who = await maker();
        const [link, other] = [await make(who.call), await make(who.call)];
        const page = worker();
        await expect(openPage(page, link, 'another password')).rejects.toThrow(
            /could not be opened/,
        );
        // The server's own box, made for the same link and password.
        await expect(openPage(page, { ...link, box: other.box })).rejects.toThrow(
            /could not be opened/,
        );
        await expect(send(page, bytes(10), 1)).rejects.toThrow(/Open the link again/);
        // A title it swapped isn't shown, and the page opens all the same.
        expect((await openPage(page, { ...link, title: other.title })).title).toBe('');
        await send(page, bytes(10), 1);
    });

    test('a new password keeps the address, the title and what was sent, and ends the old one', async () => {
        const who = await maker();
        const link = await make(who.call);
        const page = worker();
        const before = await openPage(page, link);
        const { waits } = await send(page, bytes(10), 1);
        const changed = await who.call('driveAddLinkChange', {
            userId: USER,
            ...recordOf(link),
            sealedTitle: link.title,
            password: 'a newer password',
        });
        if (!('seal' in changed)) throw new Error('Nothing was sealed again.');
        const { seal } = changed;
        const now = { ...seal, secret: link.secret };
        await expect(openPage(worker(), now)).rejects.toThrow(/could not be opened/);
        const after = await openPage(worker(), now, 'a newer password');
        expect(after.title).toBe('Holiday photos');
        expect(after.pass).not.toBe(before.pass);
        const hash = await crypto.subtle.digest('SHA-256', decode(after.pass));
        expect(seal.passHash).toBe(encode(new Uint8Array(hash)));

        const next = recordOf(seal, { generation: 2 });
        const own = { userId: USER, ...next };
        expect(await who.call('driveAddLinkSecret', own)).toEqual({
            token: link.token,
            secret: link.secret,
        });
        const opened = await who.call('driveSentOpen', {
            userId: USER,
            links: [next],
            files: [waits],
        });
        expect(opened.files).toMatchObject([{ name: details.name }]);
        // Another title alone, under the password it has now, without typing it.
        const titled = await who.call('driveAddLinkChange', {
            ...own,
            sealedTitle: seal.title,
            title: 'Winter',
        });
        if (!('title' in titled)) throw new Error('The title wasn’t sealed.');
        expect((await openPage(worker(), { ...now, ...titled }, 'a newer password')).title).toBe(
            'Winter',
        );
        expect(
            await who.call('driveAddLinkTitles', {
                userId: USER,
                links: [
                    { ...next, title: titled.title },
                    { ...next, title: link.title },
                    { ...recordOf(link, { generation: 2 }), title: link.title },
                ],
            }),
        ).toEqual({ titles: ['Winter', '', null] });
    });

    test('a lock lets go of it all, and another account opens nothing', async () => {
        const who = await maker();
        const link = await make(who.call);
        const page = worker();
        await openPage(page, link);
        const { waits, url } = await send(page, bytes(10), 1);
        const links = [recordOf(link)];
        await who.call('driveSentOpen', { userId: USER, links, files: [waits] });
        await prove(who.call, waits.objectId, url);
        const { deviceKey, bundle } = who;
        who.call.lock();
        await expect(make(who.call)).rejects.toThrow(/Unlock your account first/);
        await who.call('restore', { deviceKey, bundle });
        await expect(make(who.call)).rejects.toThrow(/Open your settings key first/);
        await expect(
            who.call('driveSentRead', { reader: 'r', objectId: waits.objectId }),
        ).rejects.toThrow(/isn’t open here/);

        const other = await maker(uuid(77));
        await expect(
            other.call('driveSentOpen', { userId: USER, links, files: [waits] }),
        ).rejects.toThrow(/Unlock your account first/);
        expect(
            await other.call('driveSentOpen', { userId: uuid(77), links, files: [waits] }),
        ).toEqual({ files: [{ error: 'link' }] });
    });

    test('an address to one’s own folder names no family, and no list takes it', async () => {
        const who = await maker();
        const link = await make(who.call);
        const pinOf = async (record: string) => {
            const { settingsKey } = who;
            const at = { userId: USER, workspaceId: WS, nodeId: FOLDER, linkId: LINK };
            return (await openMakerRecord(decode(record), settingsKey, { ...at, generation: 1 }))
                .pin;
        };
        expect(await pinOf(link.makerRecord)).toEqual(new Uint8Array(32));
        const own = { workspaceId: WS, row: null, seen: 0 };
        const input = { userId: USER, nodeId: FOLDER, linkId: LINK, password: null, title: '' };
        await expect(
            who.call('driveAddLinkMake', { ...input, workspaceId: WS, links: own }),
        ).rejects.toThrow(/Only a family’s folder/);
        await expect(who.call('driveAddLinksRead', own)).rejects.toThrow(/Only a family’s folder/);
        // A folder that isn't open here is nobody's yet: a family's must not pass for one's own.
        await expect(
            who.call('driveAddLinkMake', { ...input, workspaceId: uuid(8) }),
        ).rejects.toThrow(/Open Drive first/);
    });

    test('a family’s older list is refused when a newer one was read while it opened', async () => {
        const opens: ((text: string) => void)[] = [];
        const lists = createAddLinksSession({
            settingsKey: () => new Uint8Array(32),
            familyOf: () => ({ groupId: uuid(9), groupKeyVersion: 1, groupKeyDigest: '' }),
            openLinks: () => new Promise((resolve) => opens.push(resolve)),
            sealLinks: () => Promise.reject(new Error('nothing is written here')),
        });
        const row = (version: number) => ({ version, workspaceKeyVersion: 1, envelope: '' });
        const read = (version: number) =>
            lists.listLinks({ workspaceId: WS, row: row(version), seen: 0 });
        const [older, newer] = [read(1), read(2)];
        const empty = '{"format":1,"links":{}}';
        opens[1]!(empty);
        await expect(newer).resolves.toEqual({ state: 'here', seen: 2, links: [] });
        opens[0]!(empty);
        await expect(older).rejects.toThrow(/older list of links/);
    });

    test('a page’s report gives an operator its title', async () => {
        const who = await maker();
        const link = await make(who.call);
        const page = worker();
        const about = { workspaceId: WS, linkId: LINK, reportId: REPORT };
        const operators = [{ userId: USER, ...publicIdentity(who.identity) }];
        await expect(page('driveSealPageReport', { ...about, operators })).rejects.toThrow(
            /Open the link again/,
        );
        await openPage(page, link);
        const { envelopes } = await page('driveSealPageReport', { ...about, operators });
        const opened = await who.call('driveOpenPageReport', {
            ...about,
            operatorUserId: USER,
            keyEnvelope: envelopes[0]!.keyEnvelope,
            title: link.title,
            sealTo: [],
        });
        expect(opened.title).toBe('Holiday photos');
    });
});
