import { randomBytes, randomUUID } from 'node:crypto';
import { addLinksRepository, authRepository, driveRepository, openAddTicket } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { shutSentFiles } from '../../db/src/add-links-end';
import { db } from '../../db/src/client';
import { driveObjectDeletions, driveSentFiles } from '../../db/src/schema';
import { addLinkInput, closeDatabase, resetDatabase } from '../../db/test/helpers';
import { folder, member, minted, root, type Account } from '../test/fixtures';
import { startAddVisit } from './add-links';
import { endAddLinks } from './jobs';
import type { SendFileInput } from './api';
import * as sending from './sent-files';
import { hashToken } from './server';
import type { ObjectStore } from './storage';

/*
 * Sending through a link as its page does it: what it must show, how much it may ask, and that the
 * store and the database never keep an upload the other let go of. Space, visits and links that
 * end are tested in packages/db (sent-files.test.ts), the sealed parts over HTTP in the web app.
 */

const SIZE = 1_048_576;
const store = vi.hoisted(() => ({
    opened: [] as string[],
    dropped: [] as string[],
    meanwhile: async () => {},
}));
vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({
        createMultipart: async (key: string) => {
            store.opened.push(key);
            return `multipart-${key}`;
        },
        abortMultipart: async (key: string) => void store.dropped.push(key),
        completeMultipart: async () => {
            await store.meanwhile();
            return { size: SIZE };
        },
        presignPart: async (key: string, _id: string, part: number, length: number) =>
            `https://store.test/${key}?part=${part}&length=${length}`,
    }),
}));

const ADDRESS = '203.0.113.1';
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
let owner: Account;
let inbox: { id: string };
beforeEach(async () => {
    await resetDatabase();
    store.opened.length = 0;
    store.dropped.length = 0;
    store.meanwhile = async () => {};
    owner = await member();
    inbox = await folder(owner, await root(owner));
});
afterAll(closeDatabase);

async function link(over: Partial<Parameters<typeof addLinkInput>[1]> = {}) {
    const [token, pass] = [b64(randomBytes(32)), randomBytes(32)];
    const input = addLinkInput(
        { workspaceId: owner.workspaceId, nodeId: inbox.id, makerUserId: owner.userId },
        { tokenHash: hashToken(token), passHash: hashToken(pass), ...over },
    );
    expect((await addLinksRepository.createAddLink(input)).status).toBe('ok');
    const visit = async (earlier?: string) =>
        (await startAddVisit(token, ADDRESS, b64(pass), earlier)).ticket;
    return { id: input.id, token, visit };
}
function input(ticket: string, over: Partial<SendFileInput> = {}): SendFileInput {
    const object = minted('object', owner.workspaceId);
    return {
        ticket,
        id: randomUUID(),
        objectId: object.id,
        objectIdSeed: object.seed,
        contentSuite: 3,
        chunkCount: 1,
        contentNonce: b64(randomBytes(16)),
        ciphertextSize: String(SIZE),
        ...over,
    };
}
const PARTS = [{ partNumber: 1, etag: 'e' }];
const BOX = { keyEnvelope: b64(randomBytes(1704)), body: b64(randomBytes(296)) };
const rows = () => db.select().from(driveSentFiles);
/* What its page sends at the end of the upload that has this id. */
async function ending(id: string) {
    const row = (await rows()).find((one) => one.id === id)!;
    return { id, objectId: row.objectId, parts: PARTS, ...BOX };
}
async function storage() {
    const { used, reserved } = (await driveRepository.getStorage(owner.workspaceId))!;
    return { used, reserved };
}

describe('a ticket', () => {
    test('is needed for everything, and must be this server’s and this link’s', async () => {
        const [on, other] = [await link(), await link()];
        const ticket = await on.visit();
        const begun = await sending.beginSentFile(on.token, ADDRESS, input(ticket));
        const asks = (token: string, shown: string) => [
            () => sending.beginSentFile(token, ADDRESS, input(shown)),
            () =>
                sending.sentFilePartUrls(token, ADDRESS, {
                    ticket: shown,
                    id: begun.id,
                    from: 1,
                    count: 1,
                }),
            async () =>
                sending.completeSentFile(token, ADDRESS, {
                    ticket: shown,
                    ...(await ending(begun.id)),
                }),
            () => sending.cancelSentFile(token, ADDRESS, { ticket: shown, id: begun.id }),
        ];
        for (const ask of asks(on.token, b64(randomBytes(72))))
            await expect(ask()).rejects.toMatchObject({ code: 'forbidden', status: 403 });
        for (const ask of [
            ...asks(other.token, ticket),
            ...asks(on.token, await other.visit()),
            ...asks(b64(randomBytes(32)), ticket),
        ])
            await expect(ask()).rejects.toMatchObject({ code: 'not-found', status: 404 });
        expect(await rows()).toMatchObject([{ id: begun.id, status: 'open' }]);
        expect(store.opened).toHaveLength(1);
    });

    test('whose half hour is over is refused, and the next one goes on with the same visit', async () => {
        const [on, other] = [await link(), await link()];
        const first = await on.visit();
        const { id } = await sending.beginSentFile(on.token, ADDRESS, input(first));
        vi.useFakeTimers({ now: Date.now() + 31 * 60_000, toFake: ['Date'] });
        try {
            const end = async (ticket: string) =>
                sending.completeSentFile(on.token, ADDRESS, { ticket, ...(await ending(id)) });
            await expect(end(first)).rejects.toMatchObject({ code: 'forbidden' });
            // One that doesn't show the last, or shows another link's, is a visit of its own.
            const elsewhere = await other.visit();
            const crossed = await on.visit(elsewhere);
            for (const ticket of [await on.visit(), crossed])
                await expect(end(ticket)).rejects.toMatchObject({ code: 'not-found' });
            expect(openAddTicket(crossed)!.visitId).not.toBe(openAddTicket(elsewhere)!.visitId);
            const next = await on.visit(first);
            expect(openAddTicket(next)!.visitId).toBe((await rows())[0]!.visitId);
            expect(await end(next)).toEqual({ received: true });
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('beginning', () => {
    test('what no client of ours sends is refused before the store hears of it', async () => {
        const on = await link();
        const ticket = await on.visit();
        const elsewhere = minted('object', randomUUID());
        for (const wrong of [
            { contentSuite: 2 },
            { objectId: elsewhere.id, objectIdSeed: elsewhere.seed },
            { objectIdSeed: undefined },
            { chunkCount: 2 },
            { ciphertextSize: '15' },
        ])
            await expect(
                sending.beginSentFile(on.token, ADDRESS, input(ticket, wrong)),
                JSON.stringify(Object.keys(wrong)),
            ).rejects.toMatchObject({ name: 'DriveError' });
        expect(store.opened).toEqual([]);
        expect(await rows()).toEqual([]);
    });

    test('with no room left: told so and no figure, and the upload is closed at the store', async () => {
        const on = await link({ spaceLimit: BigInt(SIZE) });
        const ticket = await on.visit();
        await sending.beginSentFile(on.token, ADDRESS, input(ticket));
        const refused = await sending
            .beginSentFile(on.token, ADDRESS, input(ticket))
            .catch((error: unknown) => error);
        expect(refused).toMatchObject({
            code: 'over-quota',
            message: 'There’s no more room here.',
            data: undefined,
        });
        expect(store.dropped).toEqual([store.opened[1]]);
        expect(await storage()).toEqual({ used: 0n, reserved: BigInt(SIZE) });
    });

    test('asked again because the answer was lost, it goes on, with the last space, place and try taken', async () => {
        const on = await link({ spaceLimit: BigInt(5 * SIZE) });
        const ticket = await on.visit();
        await used(`add:sends:visit:${openAddTicket(ticket)!.visitId}`, 295);
        for (let i = 0; i < 4; i++) await sending.beginSentFile(on.token, ADDRESS, input(ticket));
        const last = input(ticket);
        const first = await sending.beginSentFile(on.token, ADDRESS, last);
        const opened = store.opened.length;
        // The addresses are signed anew, for the parts of the same upload.
        expect(await sending.beginSentFile(on.token, ADDRESS, last)).toEqual({
            ...first,
            urlExpiresAt: expect.any(String),
        });
        expect([store.opened.length, store.dropped]).toEqual([opened, []]);
        expect(await storage()).toEqual({ used: 0n, reserved: BigInt(5 * SIZE) });
        // Another file under its id, and the same one from another visit, are no such thing.
        for (const other of [input(ticket, { id: last.id }), { ...last, ticket: await on.visit() }])
            await expect(sending.beginSentFile(on.token, ADDRESS, other)).rejects.toMatchObject({
                name: 'DriveError',
            });
        // The same one said to be otherwise: its parts wouldn't open under what is kept.
        for (const over of [
            { ciphertextSize: String(SIZE + 1) },
            { chunkCount: 2, ciphertextSize: String(12 * SIZE) },
            { contentNonce: b64(randomBytes(16)) },
        ])
            await expect(
                sending.beginSentFile(on.token, ADDRESS, { ...last, ...over }),
                Object.keys(over).join(),
            ).rejects.toMatchObject({ code: 'conflict' });
        const whole = { ticket, ...(await ending(last.id)) };
        expect(await sending.completeSentFile(on.token, ADDRESS, whole)).toEqual({
            received: true,
        });
    });

    test('the commit went through and its answer was lost: asked again, it goes on with the upload that is still open', async () => {
        const on = await link();
        const asked = input(await on.visit());
        const ask = () => sending.beginSentFile(on.token, ADDRESS, asked);
        const real = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
        const lost = vi.spyOn(db, 'transaction').mockImplementation((async (...args: unknown[]) => {
            const before = (await rows()).length;
            const result = await real(...args);
            if ((await rows()).length > before) throw new Error('Connection terminated');
            return result;
        }) as never);
        await expect(ask()).rejects.toThrow('Connection terminated');
        lost.mockRestore();
        expect(await rows()).toMatchObject([{ id: asked.id, status: 'open' }]);
        expect(store.dropped).toEqual([]);
        const { id, parts } = await ask();
        expect(parts).toHaveLength(1);
        expect(store.opened).toHaveLength(1);
        const { ticket } = asked;
        expect(
            await sending.completeSentFile(on.token, ADDRESS, { ticket, ...(await ending(id)) }),
        ).toEqual({
            received: true,
        });
    });

    test('the database went away before anything was written: closed at the store, and begun anew when asked again', async () => {
        const on = await link();
        const asked = input(await on.visit());
        const ask = () => sending.beginSentFile(on.token, ADDRESS, asked);
        // Once the store has opened it, which is after everything that only looks.
        const real = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
        const away = vi.spyOn(db, 'transaction').mockImplementation((async (...args: unknown[]) => {
            if (store.opened.length) throw new Error('Connection terminated');
            return real(...args);
        }) as never);
        await expect(ask()).rejects.toThrow('Connection terminated');
        away.mockRestore();
        expect(await rows()).toEqual([]);
        expect(store.dropped).toEqual(store.opened);
        await ask();
        expect(await rows()).toMatchObject([{ id: asked.id, status: 'open' }]);
    });

    test('asked again a day later it is over, though the clean-up hasn’t come yet', async () => {
        const on = await link();
        const file = input(await on.visit());
        await sending.beginSentFile(on.token, ADDRESS, file);
        const endsIn = (seconds: number) =>
            db.$client.query(
                'update drive_sent_files set expires_at = now() + make_interval(secs => $1) where id = $2',
                [seconds, file.id],
            );
        await endsIn(60);
        await sending.beginSentFile(on.token, ADDRESS, file);
        await endsIn(-1);
        await expect(sending.beginSentFile(on.token, ADDRESS, file)).rejects.toMatchObject({
            code: 'not-found',
        });
        expect(store.opened).toHaveLength(1);
    });

    test('asked twice at once, it is one upload, and the other is closed at the store', async () => {
        const on = await link();
        const once = input(await on.visit());
        const both = await Promise.all(
            [once, once].map((file) => sending.beginSentFile(on.token, ADDRESS, file)),
        );
        expect(both[0]).toEqual({ ...both[1], urlExpiresAt: expect.any(String) });
        expect(await rows()).toHaveLength(1);
        expect(store.dropped).toHaveLength(store.opened.length - 1);
        expect(await storage()).toEqual({ used: 0n, reserved: BigInt(SIZE) });
    });

    const used = (what: string, times: number) =>
        Promise.all(
            Array.from({ length: times }, () =>
                authRepository.consumeRateLimit(hashToken(what), 1000, 3_600_000),
            ),
        );
    const refused = { status: 429, message: 'You can send more in 60 minutes.' };

    /* A new visit is one more request with the pass, so the visit's number binds nobody who has it. */
    test('six hundred an hour through one link, however many visits; three hundred in one, and when to go on', async () => {
        const on = await link();
        const [mine, theirs] = [await on.visit(), await on.visit()];
        const send = async (ticket: string) => {
            const { id } = await sending.beginSentFile(on.token, ADDRESS, input(ticket));
            await sending.cancelSentFile(on.token, ADDRESS, { ticket, id });
        };
        await used(`add:sends:visit:${openAddTicket(mine)!.visitId}`, 299);
        await send(mine);
        await expect(send(mine)).rejects.toMatchObject(refused);
        vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ['Date'] });
        const later = await send(mine).catch((error: unknown) => error);
        vi.useRealTimers();
        expect(later).toMatchObject({ message: 'You can send more in 40 minutes.' });
        const { retryInSeconds } = (later as { data: { retryInSeconds: number } }).data;
        expect(retryInSeconds).toBeGreaterThan(39 * 60);
        expect(retryInSeconds).toBeLessThanOrEqual(40 * 60);
        // Another visit goes on, until the link itself has had its six hundred.
        await send(theirs);
        await used(`add:sends:link:${on.id}`, 597);
        await send(theirs);
        await expect(send(theirs)).rejects.toMatchObject(refused);
        await expect(send(await on.visit())).rejects.toMatchObject(refused);
        const other = await link();
        await sending.beginSentFile(other.token, ADDRESS, input(await other.visit()));
    });

    test('a try that begins nothing uses up nobody’s hour', async () => {
        const on = await link({ spaceLimit: BigInt(SIZE) });
        const [mine, theirs] = [await on.visit(), await on.visit()];
        await used(`add:sends:visit:${openAddTicket(mine)!.visitId}`, 298);
        await used(`add:sends:link:${on.id}`, 598);
        const begin = (ticket: string) => sending.beginSentFile(on.token, ADDRESS, input(ticket));
        const { id } = await begin(mine);
        for (let i = 0; i < 3; i++)
            await expect(begin(mine)).rejects.toMatchObject({ code: 'over-quota' });
        await sending.cancelSentFile(on.token, ADDRESS, { ticket: mine, id });
        await begin(mine);
        await expect(begin(mine)).rejects.toMatchObject(refused);
        // The link had none left: nor does that count for their visit.
        await expect(begin(theirs)).rejects.toMatchObject(refused);
        const visit = hashToken(`add:sends:visit:${openAddTicket(theirs)!.visitId}`);
        expect(await authRepository.rateLimitEndsAt(visit)).toBeNull();
    });

    test('a refusal whose answer from the database was lost: closed at the store, and nobody’s hour used up', async () => {
        const on = await link({ spaceLimit: BigInt(SIZE) });
        const ticket = await on.visit();
        await used(`add:sends:visit:${openAddTicket(ticket)!.visitId}`, 298);
        const begin = () => sending.beginSentFile(on.token, ADDRESS, input(ticket));
        const { id } = await begin();
        const real = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
        const lost = vi.spyOn(db, 'transaction').mockImplementation((async (...args: unknown[]) => {
            const result = await real(...args);
            if ((result as { status?: string } | undefined)?.status === 'full')
                throw new Error('Connection terminated');
            return result;
        }) as never);
        await expect(begin()).rejects.toThrow('Connection terminated');
        lost.mockRestore();
        expect(store.dropped).toEqual([store.opened[1]]);
        // The last one of the visit's hour is there still.
        await sending.cancelSentFile(on.token, ADDRESS, { ticket, id });
        await begin();
        await expect(begin()).rejects.toMatchObject(refused);
    });

    test('an address whose tries keep failing is stopped for a minute, before the store hears of more', async () => {
        const [full, open] = [await link({ spaceLimit: 16n }), await link()];
        const begin = (on: typeof full, ticket: string, address = ADDRESS) =>
            sending.beginSentFile(on.token, address, input(ticket));
        // Files that did begin don't count: a family behind one address sends as it likes.
        const theirs = await open.visit();
        await begin(open, theirs);
        // Two visits, since one may only ask 120 times a minute itself.
        for (const ticket of [await full.visit(), await full.visit()])
            for (let i = 0; i < 60; i++)
                await expect(begin(full, ticket)).rejects.toMatchObject({ code: 'over-quota' });
        const asked = store.opened.length;
        await expect(begin(full, await full.visit())).rejects.toMatchObject({
            status: 429,
            message: 'You can send more in 1 minute.',
        });
        expect(store.opened).toHaveLength(asked);
        await begin(open, theirs, '203.0.113.9');
    });

    test('a visitor who asks all the time is stopped alone, and the link goes on for others', async () => {
        const on = await link();
        const [mine, theirs] = [await on.visit(), await on.visit()];
        const ask = (ticket: string, address: string) =>
            sending.cancelSentFile(on.token, address, { ticket, id: randomUUID() });
        for (let i = 0; i < 120; i++)
            await expect(ask(mine, '203.0.113.9')).rejects.toMatchObject({ status: 404 });
        // From another address too: it is the visit that is counted.
        await expect(ask(mine, '203.0.113.10')).rejects.toMatchObject({ status: 429 });
        await sending.beginSentFile(on.token, ADDRESS, input(theirs));
        expect(await on.visit()).toEqual(expect.any(String));
    });
});

describe('ending', () => {
    test('every part once, or it is not over', async () => {
        const on = await link();
        const ticket = await on.visit();
        const size = String(12 * SIZE);
        const { id, parts } = await sending.beginSentFile(
            on.token,
            ADDRESS,
            input(ticket, { chunkCount: 2, ciphertextSize: size }),
        );
        expect(parts.map(({ length }) => length).reduce((a, b) => a + b)).toBe(12 * SIZE);
        for (const listed of [PARTS, [...PARTS, ...PARTS]])
            await expect(
                sending.completeSentFile(on.token, ADDRESS, {
                    ticket,
                    ...(await ending(id)),
                    parts: listed,
                }),
            ).rejects.toMatchObject({ code: 'invalid' });
        expect(await storage()).toEqual({ used: 0n, reserved: BigInt(size) });
    });

    test('with a box no page of ours seals, or another than the first, nothing is over', async () => {
        const on = await link();
        const ticket = await on.visit();
        const { id } = await sending.beginSentFile(on.token, ADDRESS, input(ticket));
        const end = async (over: object = {}) =>
            sending.completeSentFile(on.token, ADDRESS, { ticket, ...(await ending(id)), ...over });
        for (const wrong of [
            { keyEnvelope: b64(randomBytes(1703)) },
            // A length between the steps would say how long the name is.
            { body: b64(randomBytes(297)) },
            { body: b64(randomBytes(296 - 256)) },
            { body: b64(randomBytes(4392 + 256)) },
        ])
            await expect(end(wrong)).rejects.toMatchObject({ code: 'invalid' });
        expect(await rows()).toMatchObject([{ status: 'open', keyEnvelope: null, body: null }]);
        // The clean-up finishes no upload whose box never came, whole at the store or not.
        await db.$client.query("update drive_sent_files set expires_at = now() - interval '1 day'");
        expect(await sweep(async () => ({ size: SIZE }))).toMatchObject({
            received: 0,
            released: 1,
        });

        const again = await sending.beginSentFile(on.token, ADDRESS, input(ticket));
        const its = await ending(again.id);
        const last = (over: object = {}) =>
            sending.completeSentFile(on.token, ADDRESS, { ticket, ...its, ...over });
        // Said to be of another object: nothing of it stays, and the right one is taken after it.
        await expect(last({ objectId: randomUUID() })).rejects.toMatchObject({ code: 'conflict' });
        expect(await rows()).toMatchObject([{ status: 'open', keyEnvelope: null, body: null }]);
        const longest = { body: b64(randomBytes(4392)) };
        expect(await last(longest)).toEqual({ received: true });
        expect(await last(longest)).toEqual({ received: true });
        await expect(last()).rejects.toMatchObject({ code: 'conflict', status: 409 });
        const [row] = await rows();
        expect(row!.body!.toString('base64url')).toBe(longest.body);
    });

    test('a link stopped while the store puts it together takes nothing in', async () => {
        const on = await link();
        const ticket = await on.visit();
        const { id } = await sending.beginSentFile(on.token, ADDRESS, input(ticket));
        store.meanwhile = async () => {
            await addLinksRepository.stopAddLink(owner.workspaceId, on.id, owner.userId, null);
        };
        await expect(
            sending.completeSentFile(on.token, ADDRESS, { ticket, ...(await ending(id)) }),
        ).rejects.toMatchObject({ code: 'not-found' });
        expect(await rows()).toEqual([]);
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
        expect(await db.select().from(driveObjectDeletions)).toHaveLength(1);
    });
});

/* One whose request was cut off while the store was putting it together, over an hour ago. */
async function hung() {
    const on = await link();
    const ticket = await on.visit();
    const { id } = await sending.beginSentFile(on.token, ADDRESS, input(ticket));
    store.meanwhile = () => Promise.reject(new Error('cut off'));
    await expect(
        sending.completeSentFile(on.token, ADDRESS, { ticket, ...(await ending(id)) }),
    ).rejects.toThrow('cut off');
    await db.$client.query(
        "update drive_sent_files set completing_at = now() - interval '61 minutes' where id = $1",
        [id],
    );
    return on;
}
const sweep = (head: () => Promise<{ size: number } | null>) =>
    endAddLinks({
        primary: {
            head,
            abortMultipart: async (key: string) => void store.dropped.push(key),
        } as unknown as ObjectStore,
    });

/* A family's manager was asked about the link, and has kept it by now: it takes files again (family-add-links.test.ts). */
const shutMeanwhile = (id: string) => db.transaction((tx) => shutSentFiles(tx, [id]));

describe('what was on its way when its link was shut', () => {
    test('is over for good, which the page is told as it is, and starts over', async () => {
        const on = await link();
        const ticket = await on.visit();
        const asked = input(ticket);
        const { id } = await sending.beginSentFile(on.token, ADDRESS, asked);
        await shutMeanwhile(on.id);
        const over = { code: 'not-found', status: 404, message: 'This upload no longer exists.' };
        const { token } = on;
        await expect(
            sending.sentFilePartUrls(token, ADDRESS, { ticket, id, from: 1, count: 1 }),
        ).rejects.toMatchObject(over);
        await expect(
            sending.completeSentFile(token, ADDRESS, { ticket, ...(await ending(id)) }),
        ).rejects.toMatchObject(over);
        await expect(sending.beginSentFile(token, ADDRESS, asked)).rejects.toMatchObject({
            code: 'conflict',
            status: 409,
        });
        expect(await rows()).toMatchObject([{ id, status: 'open' }]);
        const next = await sending.beginSentFile(token, ADDRESS, input(ticket));
        await sending.completeSentFile(token, ADDRESS, { ticket, ...(await ending(next.id)) });
        expect(await sweep(async () => null)).toMatchObject({ received: 0, released: 1 });
        expect(store.dropped).toEqual([store.opened[0]]);
        expect(await rows()).toMatchObject([{ id: next.id, status: 'waiting' }]);
        expect(await storage()).toEqual({ used: BigInt(SIZE), reserved: 0n });
    });

    test('doesn’t land while the store puts it together, nor when the clean-up finds it whole there', async () => {
        const on = await link();
        const ticket = await on.visit();
        const { id } = await sending.beginSentFile(on.token, ADDRESS, input(ticket));
        store.meanwhile = () => shutMeanwhile(on.id);
        await expect(
            sending.completeSentFile(on.token, ADDRESS, { ticket, ...(await ending(id)) }),
        ).rejects.toMatchObject({ code: 'not-found', message: 'This upload no longer exists.' });
        expect(await db.select().from(driveObjectDeletions)).toHaveLength(1);
        await shutMeanwhile((await hung()).id);
        expect(await sweep(async () => ({ size: SIZE }))).toMatchObject({
            received: 0,
            released: 1,
        });
        expect(store.dropped).toEqual([store.opened[1]]);
        expect(await rows()).toEqual([]);
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
        expect(await db.select().from(driveObjectDeletions)).toHaveLength(2);
    });
});

describe('the clean-up', () => {
    test('receives one the store has whole, and lets go of one it hasn’t', async () => {
        await hung();
        expect(await sweep(async () => ({ size: SIZE }))).toEqual({
            ended: 0,
            received: 1,
            released: 0,
        });
        expect(await rows()).toMatchObject([{ status: 'waiting' }]);
        await hung();
        expect(await sweep(async () => null)).toMatchObject({ received: 0, released: 1 });
        expect(store.dropped).toEqual([store.opened[1]]);
        expect(await storage()).toEqual({ used: BigInt(SIZE), reserved: 0n });
    });

    test('lets go of nothing because the store didn’t answer', async () => {
        await hung();
        await expect(sweep(() => Promise.reject(new Error('unreachable')))).rejects.toThrow();
        expect(await rows()).toMatchObject([{ status: 'completing' }]);
    });

    test('closes uploads through a link that ended', async () => {
        const on = await link();
        await sending.beginSentFile(on.token, ADDRESS, input(await on.visit()));
        await addLinksRepository.stopAddLink(owner.workspaceId, on.id, owner.userId, null);
        expect(await sweep(async () => null)).toMatchObject({ released: 1 });
        expect(store.dropped).toEqual(store.opened);
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
    });
});
