import { randomBytes, randomUUID } from 'node:crypto';
import type { CryptoRequests } from '@hushos/crypto';
import { halfId } from '@hushos/crypto/half-id';
import { KEY_CHANGE_PENDING, KEY_UNOPENED } from '@hushos/crypto/protocol';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { driveInVersionTwo, person } from '../test/version-two';
import type { NodeView, ReplacedPage } from './api';
import { newWait } from './act-wait';
import type { DriveNode } from './client';
import { createMemoryMirror } from './mirror';
import { integrityIssues, PENDING, RECORD_UNSURE } from './trust';
import { isUnsent } from './write-gate';

/*
 * What a person does with records signed in version 2, whose lattice halves the server keeps apart: it waits for them
 * once, and goes on only by what they say. Records in version 1 bring nobody to ask for anything. Real keys, the real
 * worker, and a server in memory that may answer late, not at all, or leave one out.
 */
type Drive = Awaited<ReturnType<typeof driveInVersionTwo>>;
afterEach(() => void vi.useRealTimers());

/* A signature by the same person in the same form, of nothing. */
const anotherOf = (signature: string | null | undefined) =>
    Buffer.concat([Buffer.from(signature!, 'base64url').subarray(0, 12), randomBytes(64)]).toString(
        'base64url',
    );
const askedFor = (drive: Drive) => ({
    halves: drive.asked('signatureHalves').length,
    writers: drive.asked('writers').length,
});
const NOTHING = { halves: 0, writers: 0 };
const read = (node: DriveNode | null) =>
    node?.integrity === PENDING
        ? node.integrity
        : [node?.integrity?.metadata, node?.integrity?.version];
const unsure = (work: Promise<unknown>) =>
    expect(work).rejects.toThrow('HushOS couldn’t check who wrote this');
/* Somebody opens it: it is asked about, and judged by what came. */
async function lookAt(
    { client }: Drive,
    node: DriveNode,
    version?: Parameters<Drive['client']['lookAt']>[1],
    signal = new AbortController().signal,
) {
    const item = client.lookAt(node, version);
    await item.ask(signal);
    return { ...item, integrity: (await item.judge()).checks };
}
/* Everything is let run, and the clock is moved on until `work` is over. */
async function byTheClock<T>(work: Promise<T>) {
    const from = Date.now();
    const over = work.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
    );
    let done = false;
    void over.then(() => (done = true));
    while (!done) {
        await new Promise((resolve) => setImmediate(resolve));
        if (!done && vi.getTimerCount()) await vi.advanceTimersByTimeAsync(100);
    }
    return { ...(await over), took: Date.now() - from } as {
        value?: T;
        error?: unknown;
        took: number;
    };
}
const onTheClock = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

describe('records signed in version 1', () => {
    test('are listed, renamed, copied, put back and given new keys with nothing asked of the server', async () => {
        const drive = await driveInVersionTwo(undefined, { before: true });
        const { client, put, save, top, owner, friend } = drive;
        const folder = await put('folder', 'Trip', top, owner, 1);
        const file = await put('file', 'plan.txt', folder, friend, 1);
        const before = file.currentVersion!.id;
        await save(file, owner, 1);
        const row = await drive.listed(file.id);
        expect(read(row)).toEqual(['verified', 'verified']);
        await client.rename(row, 'plans.txt');
        const listings = () => drive.asked('children').length;
        const from = listings();
        await client.copyTree(await drive.listed(folder.id), await rootOf(drive), 'Trip 2');
        // The row, the top folder, the two folders of the copy: each folder is listed once for it.
        expect(listings() - from).toBe(3);
        await client.restoreVersion(await drive.listed(file.id), before);
        await client.rotate(await drive.listed(file.id));
        expect(drive.sent).toHaveLength(1);
        expect(askedFor(drive)).toEqual(NOTHING);
    });
});

/*
 * Signed as it leaves, a request takes a moment that it didn't before: what ended meanwhile is asked about after that.
 * Fails where a copy goes out that was cancelled, or is of a session that is over.
 */
describe('a copy that ends while it is signed', () => {
    test.each([
        ['a file’s, cancelled', 'file', 'cancel'],
        ['a folder’s, cancelled', 'folder', 'cancel'],
        ['a file’s, at a lock', 'file', 'lock'],
        ['a folder’s, at a lock', 'folder', 'lock'],
    ] as const)('%s, isn’t sent', async (_, kind, how) => {
        const drive = await driveInVersionTwo();
        const { client, server, call } = drive;
        const item = await drive.put(kind, 'Trip', drive.top, drive.owner, 2);
        const [row, into] = [await drive.listed(item.id), await rootOf(drive)];
        const cancelled = new AbortController();
        server.worker.driveSignatures = async (input) => {
            const signed = await call('driveSignatures', input);
            if (how === 'cancel') cancelled.abort();
            else client.close();
            return signed;
        };
        const wait = { making: () => {}, signal: cancelled.signal };
        const error = await client
            .copyTree(row, into, 'Trip 2', undefined, undefined, wait)
            .catch((reason: unknown) => reason);
        expect(isUnsent(error)).toBe(true);
        expect([...drive.asked('createFolders'), ...drive.asked('copy')]).toEqual([]);
    });
});

const rootOf = async (drive: Drive) => (await drive.client.listFolder(drive.top.id)).folder;

test('what is asked is the same of somebody this person knows and of somebody they don’t', async () => {
    const drive = await driveInVersionTwo();
    const { client, friend, top } = drive;
    const stranger = await person('Sven');
    drive.server.knows.push(stranger);
    /* Everything asked while the same things are done, and each twice, with each id by its place. */
    const said: string[] = [];
    for (const [name, who] of [
        ['a', friend],
        ['b', stranger],
    ] as const) {
        const folder = await drive.put('folder', name, top, who, 2);
        const file = await drive.put('file', name, folder, who, 2);
        const first = file.currentVersion!.id;
        await drive.save(file, who, 2);
        const row = () => drive.listed(file.id);
        const into = await rootOf(drive);
        const from = drive.server.log.length;
        for (let twice = 0; twice < 2; twice++) {
            await client.copyFile(await row(), into, 'copy');
            await client.copyTree(await drive.listed(folder.id), into, 'copies');
            await client.checkNow([await row()]);
            await client.restoreVersion(await row(), first);
            await client.rename(await row(), `new ${twice}`);
        }
        await client.rotate(await row());
        const places = new Map<string, number>();
        const asked = drive.server.log
            .slice(from)
            .filter(({ what }) => ['signatureHalves', 'writers'].includes(what));
        expect(asked.length).toBeGreaterThan(1);
        said.push(
            JSON.stringify(asked).replace(/[\w-]{30,}/g, (id) => {
                if (!places.has(id)) places.set(id, places.size);
                return `#${places.get(id)}`;
            }),
        );
    }
    expect(said[1]).toBe(said[0]);
});

describe('nor do more requests follow an answer that isn’t whole for somebody they don’t know', () => {
    /*
     * A folder of 129 more, so that all of it takes two rounds of requests, by one person each. Those in it are signed
     * wrongly, by each alike, which costs nothing to make and is no reason to stop.
     */
    async function trees() {
        const drive = await driveInVersionTwo();
        const stranger = await person('Sven');
        const both = [];
        for (const who of [drive.friend, stranger]) {
            const folder = await drive.put('folder', 'Trip', drive.top, who, 2);
            for (let at = 0; at < 129; at++) {
                const inside = await drive.put('folder', `day ${at}`, folder, who, 1);
                const metadataSignature = anotherOf(folder.metadataSignature);
                drive.rows.set(inside.id, { ...inside, metadataSignature });
            }
            both.push({ who, folder });
        }
        drive.server.knows.push(stranger);
        drive.server.any = true;
        return { drive, both };
    }
    let made: Awaited<ReturnType<typeof trees>>;
    beforeAll(async () => void (made = await trees()), 60_000);
    const fails = async () => {
        throw new TypeError('Failed to fetch');
    };
    type Server = Drive['server'];
    test.each<[string, Partial<Server> | null, boolean]>([
        ['leaves out one half', null, false],
        ['brings nobody', { writers: fails }, false],
        ['has nothing of a person', { knows: [] }, true],
    ])(
        'where the server %s',
        async (_name, does, strangersGoOn) => {
            const { drive, both } = made;
            const { client, server } = drive;
            const as = { halves: server.halves, writers: server.writers, knows: server.knows };
            const said: string[] = [];
            const went: number[][] = [];
            for (const { who, folder } of both) {
                vi.useRealTimers();
                const file = await drive.put('file', 'plan.txt', drive.top, who, 2);
                const first = file.currentVersion!;
                await drive.save(file, who, 2);
                // Nothing here is from before.
                client.close();
                await client.open(drive.owner.userId);
                server.without.clear();
                if (!does)
                    drive.leaveOut(
                        folder.metadataSignature,
                        file.metadataSignature,
                        first.signature,
                    );
                Object.assign(server, does ?? {});
                onTheClock();
                const from = server.log.length;
                const done: number[] = [];
                const act = async (work: () => Promise<unknown>) => {
                    vi.advanceTimersByTime(1);
                    const { error } = await byTheClock(work());
                    if (error)
                        expect((error as Error).message).toContain('couldn’t check who wrote this');
                    done.push(error ? 0 : 1);
                };
                const row = () => drive.listed(file.id);
                const into = await rootOf(drive);
                const twice = async (work: () => Promise<unknown>) => {
                    await act(work);
                    await act(work);
                };
                // What its copy asks first; making 130 folders each time says no more of what is asked.
                await twice(async () => client.checkAhead([await drive.listed(folder.id)]));
                await twice(async () => client.copyFile(await row(), into, 'copy'));
                await twice(async () => client.checkNow([await row()]));
                // From here on the file is another where it went on.
                await act(async () => client.rename(await row(), 'new.txt'));
                await twice(async () => client.restoreVersion(await row(), first.id));
                const places = new Map<string, number>();
                const asked = server.log
                    .slice(from)
                    .filter(({ what }) => ['signatureHalves', 'writers'].includes(what));
                Object.assign(server, as);
                said.push(
                    JSON.stringify(asked).replace(/[\w-]{30,}/g, (id) => {
                        if (!places.has(id)) places.set(id, places.size);
                        return `#${places.get(id)}`;
                    }),
                );
                went.push(done);
            }
            expect(said[0]).toContain('signatureHalves');
            expect(said[1]).toBe(said[0]);
            // The check alone is no act: what it says is for whoever asked.
            const refused = [0, 0, 0, 0, strangersGoOn ? 1 : 0, strangersGoOn ? 1 : 0, 0, 0, 0];
            expect(went).toEqual([refused, strangersGoOn ? refused.map(() => 1) : refused]);
        },
        120_000,
    );
});

describe('a listing', () => {
    test('asks for nothing and waits for nothing, and says nothing of what only looks unchecked for that', async () => {
        const drive = await driveInVersionTwo();
        const { put, top, friend, rows } = drive;
        const file = await put('file', 'a.txt', top, friend, 2);
        const crossed = await put('file', 'b.txt', top, friend, 2);
        const other = { metadataSignature: file.metadataSignature };
        rows.set(crossed.id, { ...crossed, ...other });
        drive.server.halves = () => new Promise(() => {});
        const row = await drive.listed(file.id);
        expect(read(row)).toEqual(['unchecked', 'unchecked']);
        expect(integrityIssues(row)).toEqual([]);
        const page = await drive.client.versionsPage(row);
        expect([...(await drive.client.checkVersions(page)).values()]).toMatchObject([
            { integrity: 'unchecked', waits: true },
        ]);
        // What no half could make good is said at once, and beside it nothing of the other record.
        const wrong = await drive.listed(crossed.id);
        expect(integrityIssues(wrong)).toMatchObject([
            { record: 'metadata', integrity: 'bad-signature' },
        ]);
        // With whom this person trusts out of reach it is as any that couldn't be checked.
        delete drive.trust[friend.userId];
        expect(integrityIssues(await drive.listed(file.id))).toHaveLength(2);
        expect(askedFor(drive)).toEqual(NOTHING);
    });

    test('checks the rest of a folder beside a row nobody can be named for', async () => {
        const drive = await driveInVersionTwo();
        const { put, top, friend, rows } = drive;
        const file = await put('file', 'a.txt', top, friend, 1);
        const odd = await put('file', 'b.txt', top, friend, 2);
        const signature = Buffer.from(odd.metadataSignature!, 'base64url');
        // In the form of a key change, which stands beside its own word only.
        signature.writeUInt8(4, 1);
        signature.writeUInt32BE(1, 8);
        const metadataSignature = signature.toString('base64url');
        rows.set(odd.id, { ...odd, metadataSigner: null, metadataSignature });
        expect(read(await drive.listed(file.id))).toEqual(['verified', 'verified']);
        expect((read(await drive.listed(odd.id)) as string[])[0]).toBe('unchecked');
    });

    test('says who wrote what an act found good, though the server gives nothing out any more', async () => {
        const drive = await driveInVersionTwo();
        const file = await drive.put('file', 'a.txt', drive.top, drive.friend, 2);
        await drive.client.checkToSign(await drive.listed(file.id));
        drive.leaveOut(file.metadataSignature, file.currentVersion!.signature);
        expect(read(await drive.listed(file.id))).toEqual(['verified', 'verified']);
        // What is written again waits for its half all the same: remembering it spares nobody a question.
        await unsure(drive.client.rename(await drive.listed(file.id), 'b.txt'));
        // Whose keys they are is judged anew: with the pin gone they are nobody's.
        delete drive.trust[drive.friend.userId];
        expect((read(await drive.listed(file.id)) as string[])[1]).toBe('unknown-signer');
    });
});

describe('one item somebody looks at', () => {
    test('is asked about, and says what came of it', async () => {
        const drive = await driveInVersionTwo();
        const { put, top, friend, owner, save, rows } = drive;
        const old = await put('file', 'old.txt', top, friend, 1);
        const [good, held] = [
            await put('file', 'good.txt', top, friend, 2),
            await put('file', 'held.txt', top, friend, 2),
        ];
        const found = async (...of: [DriveNode, Parameters<typeof lookAt>[2]?]) =>
            (await lookAt(drive, ...of)).integrity;
        expect(await found(await drive.listed(old.id))).toMatchObject({
            metadata: 'verified',
            version: 'verified',
        });
        expect(askedFor(drive)).toEqual(NOTHING);
        expect(await found(await drive.listed(good.id))).toEqual(
            expect.objectContaining({ metadata: 'verified', version: 'verified' }),
        );
        expect(askedFor(drive)).toEqual({ halves: 1, writers: 1 });
        // By keys nobody has of somebody asked about already: no half that comes would tell.
        const ninth = Buffer.from(good.metadataSignature!, 'base64url');
        ninth.writeUInt32BE(9, 4);
        rows.set(good.id, { ...good, metadataSignature: ninth.toString('base64url') });
        expect(integrityIssues(await drive.listed(good.id))).toMatchObject([
            { record: 'metadata', integrity: 'unchecked' },
        ]);
        // Left out: that is an answer, and said as any check that couldn't be made.
        drive.leaveOut(held.currentVersion!.signature);
        const row = await drive.listed(held.id);
        const without = await found(row);
        expect(without).toMatchObject({ metadata: 'verified', version: 'unchecked' });
        expect(integrityIssues({ ...row, integrity: without })).toHaveLength(1);
        // An earlier version in the place of the present one.
        const first = held.currentVersion!;
        await save(held, owner, 2);
        const later = await drive.listed(held.id);
        expect((await found(later)).version).toBe('verified');
        expect((await found(later, { ...first, keyEpoch: 1 })).version).toBe('unchecked');
    });

    test('says of each of its records alone whether an answer came, and none that failed is one', async () => {
        const drive = await driveInVersionTwo();
        const { put, top, friend } = drive;
        const file = await put('file', 'a.txt', top, friend, 2);
        drive.leaveOut(file.currentVersion!.signature);
        drive.server.writers = async () => {
            throw new TypeError('Failed to fetch');
        };
        const row = await drive.listed(file.id);
        const waits = { metadata: 'unanswered', version: null };
        const { integrity, ask, judge, whole } = await lookAt(drive, row);
        expect(integrity).toMatchObject({ metadata: 'unchecked', version: 'unchecked', waits });
        expect(whole()).toBe(false);
        // Asked about once more: what came before stays, and what comes now is added.
        drive.server.without.clear();
        drive.server.writers = async () => {};
        drive.leaveOut(file.metadataSignature);
        await ask(new AbortController().signal);
        const checks = { metadata: 'verified', version: 'verified' };
        expect(await judge()).toMatchObject({ checks, whole: true });
        expect(whole()).toBe(true);
    });

    test('of two checks says of each alone whether it was made, and one that wasn’t takes nothing away', async () => {
        const drive = await driveInVersionTwo();
        const row = await drive.listed(
            (await drive.put('file', 'a.txt', drive.top, drive.friend, 2)).id,
        );
        const { judge, whole } = await lookAt(drive, row);
        const { driveVerify } = drive.server.worker;
        drive.server.worker.driveVerify = async () => {
            throw new Error('The worker is gone');
        };
        const failed = { metadata: 'unchecked', version: 'unchecked' };
        expect(await judge()).toMatchObject({ checks: failed, whole: false });
        // All of it is here still: nothing is asked for again.
        expect(whole()).toBe(true);
        drive.server.worker.driveVerify = driveVerify;
        expect(await judge()).toMatchObject({ checks: { metadata: 'verified' }, whole: true });
    });

    test('that came while it was checked isn’t said to be in that check', async () => {
        const drive = await driveInVersionTwo();
        const { client, put, top, friend, server } = drive;
        const item = client.lookAt(
            await drive.listed((await put('file', 'a.txt', top, friend, 2)).id),
        );
        await item.judge();
        const { driveVerify } = server.worker;
        let go = () => {};
        server.worker.driveVerify = async (input: CryptoRequests['driveVerify']) => {
            server.worker.driveVerify = driveVerify;
            await new Promise<void>((resolve) => (go = resolve));
            return drive.call('driveVerify', input);
        };
        const judging = item.judge();
        await vi.waitFor(() => expect(server.worker.driveVerify).toBe(driveVerify));
        await item.ask(new AbortController().signal);
        go();
        expect(item.whole()).toBe(true);
        expect((await judging).whole).toBe(false);
        expect(await item.judge()).toMatchObject({ checks: { version: 'verified' }, whole: true });
    });

    test('is judged again by whom this person trusts since, and the server hears nothing of that', async () => {
        const drive = await driveInVersionTwo();
        const { put, top, friend, trust } = drive;
        const pinned = trust[friend.userId]!;
        delete trust[friend.userId];
        const row = await drive.listed((await put('file', 'a.txt', top, friend, 2)).id);
        const { integrity, judge, whole } = await lookAt(drive, row);
        expect(read({ ...row, integrity })).toEqual(['unknown-signer', 'unknown-signer']);
        const none = await drive.listed((await put('file', 'b.txt', top, friend, 2)).id);
        drive.server.halves = async () => {
            throw new TypeError('Failed to fetch');
        };
        onTheClock();
        const { value: unanswered } = await byTheClock(lookAt(drive, none));
        // However long after: also of what no answer came for, and of keys that another look had no answer about since.
        vi.setSystemTime(Date.now() + 3_600_000);
        drive.server.writers = drive.server.halves;
        await byTheClock(lookAt(drive, none));
        const asked = drive.server.log.length;
        trust[friend.userId] = pinned;
        const { value: now } = await byTheClock(judge());
        expect(now!.checks).toMatchObject({ metadata: 'verified', version: 'verified' });
        const { value: still } = await byTheClock(unanswered!.judge());
        const waits = { metadata: 'unanswered', version: 'unanswered' };
        expect(still).toMatchObject({ checks: { waits }, whole: false });
        expect(drive.server.log.slice(asked)).toEqual([]);
        // Whether there is more to ask hangs on what came, not on who is known: opened again it asks for nothing.
        expect(whole()).toBe(true);
        delete trust[friend.userId];
        await byTheClock(judge());
        expect(whole()).toBe(true);
        expect(unanswered!.whole()).toBe(false);
    });

    test('is checked with the halves that are here while the keys of who wrote it are still on their way', async () => {
        const drive = await driveInVersionTwo();
        const { client, put, top, owner } = drive;
        const row = await drive.listed((await put('file', 'a.txt', top, owner, 2)).id);
        const theirs = await drive.listed((await put('file', 'b.txt', top, drive.friend, 2)).id);
        // Whoever changed its keys is somebody the server says nothing about yet.
        const about = {
            ...row,
            metadataRekey: {
                signature: row.metadataSignature!,
                origin: {
                    envelope: theirs.metadataEnvelope,
                    keyEnvelope: theirs.keyEnvelope,
                    signature: theirs.metadataSignature,
                    signer: theirs.metadataSigner,
                },
            },
        } as unknown as DriveNode;
        let answer = () => {};
        drive.server.writers = () => new Promise<void>((resolve) => (answer = resolve));
        const item = client.lookAt(about);
        const asking = item.ask(new AbortController().signal);
        await vi.waitFor(() => expect(askedFor(drive)).toEqual({ halves: 1, writers: 1 }));
        await vi.waitFor(async () =>
            expect(await item.judge()).toMatchObject({
                checks: { version: 'verified' },
                whole: false,
            }),
        );
        expect(item.whole()).toBe(false);
        answer();
        await asking;
    });

    test('whose writer’s keys come while it is checked isn’t said to have been checked with them', async () => {
        const drive = await driveInVersionTwo();
        const { client, put, top, friend, server } = drive;
        const row = await drive.listed((await put('file', 'a.txt', top, friend, 2)).id);
        let [answer, go] = [() => {}, () => {}];
        server.writers = () => new Promise<void>((resolve) => (answer = resolve));
        const item = client.lookAt(row);
        const asking = item.ask(new AbortController().signal);
        await vi.waitFor(() => expect(askedFor(drive)).toEqual({ halves: 1, writers: 1 }));
        // The halves are here, and nothing is known of the person yet.
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { driveVerify } = server.worker;
        const held = new Promise<void>((resolve) => (go = resolve));
        server.worker.driveVerify = async (input: CryptoRequests['driveVerify']) => {
            server.worker.driveVerify = driveVerify;
            await held;
            return drive.call('driveVerify', input);
        };
        const judging = item.judge();
        await vi.waitFor(() => expect(server.worker.driveVerify).toBe(driveVerify));
        answer();
        await asking;
        go();
        expect([(await judging).whole, item.whole()]).toEqual([false, true]);
        expect(await item.judge()).toMatchObject({ checks: { version: 'verified' }, whole: true });
    });

    test('and any row says at which trust its check began, whoever is trusted by the time it is over', async () => {
        let now = 1;
        const drive = await driveInVersionTwo(() => ({ trustAt: () => now }));
        const { client, put, top, owner, server } = drive;
        const { id } = await put('file', 'a.txt', top, owner, 2);
        server.worker.driveVerify = async (input: CryptoRequests['driveVerify']) => {
            now++;
            return drive.call('driveVerify', input);
        };
        const row = await drive.listed(id);
        expect(row.integrity).toMatchObject({ trust: now - 1 });
        expect(await client.lookAt(row).judge()).toMatchObject({ checks: { trust: now - 1 } });
        const [checked] = [
            ...(await client.checkVersions(await client.versionsPage(row))).values(),
        ];
        expect(checked).toMatchObject({ trust: now - 1 });
        expect((await client.versions(row))[0]).toMatchObject({ trust: now - 1 });
    });

    test('that nobody looks at any more is no longer asked about', async () => {
        const drive = await driveInVersionTwo();
        const { put, top, friend } = drive;
        const row = await drive.listed((await put('file', 'a.txt', top, friend, 2)).id);
        const other = await drive.listed((await put('file', 'b.txt', top, friend, 2)).id);
        const closed = new AbortController();
        drive.server.halves = drive.server.writers = () =>
            new Promise((_, refuse) => {
                closed.signal.addEventListener('abort', () => refuse(new TypeError('Aborted')));
            });
        const looking = lookAt(drive, row, undefined, closed.signal);
        await vi.waitFor(() => expect(askedFor(drive)).toEqual({ halves: 1, writers: 1 }));
        // Somebody else looks, and waits for the same person's keys.
        drive.server.halves = async () => {};
        const beside = lookAt(drive, other);
        await vi.waitFor(() => expect(askedFor(drive)).toEqual({ halves: 2, writers: 1 }));
        drive.server.writers = async () => {};
        closed.abort();
        await looking;
        for (const what of ['signatureHalves', 'writers'])
            expect(drive.asked(what)[0]!.at(-1)).toBe(closed.signal);
        // What was called off is held against nobody.
        expect((await beside).integrity).toMatchObject({
            metadata: 'verified',
            version: 'verified',
        });
    });

    test('is waited for longer than whoever shows it waits, and a lock ends that', async () => {
        const drive = await driveInVersionTwo();
        const { client, put, top, friend, owner } = drive;
        const row = await drive.listed((await put('file', 'a.txt', top, friend, 2)).id);
        onTheClock();
        drive.server.halves = () => new Promise((resolve) => setTimeout(resolve, 30_000));
        const slow = await byTheClock(lookAt(drive, row));
        expect(slow.value!.integrity).toMatchObject({ metadata: 'verified', version: 'verified' });
        const other = await drive.listed((await put('file', 'b.txt', top, friend, 2)).id);
        drive.server.halves = () => new Promise(() => {});
        const { value } = await byTheClock(lookAt(drive, other));
        expect(value!.integrity).toMatchObject({
            metadata: 'unchecked',
            version: 'unchecked',
            waits: { metadata: 'unanswered', version: 'unanswered' },
        });
        vi.useRealTimers();
        let answer = () => {};
        drive.server.halves = () => new Promise<void>((resolve) => (answer = resolve));
        const looking = expect(lookAt(drive, other)).rejects.toThrow('locked');
        await vi.waitFor(() => expect(drive.asked('signatureHalves')).toHaveLength(3));
        client.close();
        await client.open(owner.userId);
        answer();
        await looking;
    });
});

describe('a record in version 2 that is written again', () => {
    test('waits for its half: with it the new one is this person’s, without it there is none', async () => {
        const drive = await driveInVersionTwo();
        const { client, friend, owner, top } = drive;
        const [good, held, own] = [
            await drive.put('file', 'good.txt', top, friend, 2),
            await drive.put('file', 'held.txt', top, friend, 2),
            await drive.put('file', 'own.txt', top, owner, 2),
        ];
        drive.leaveOut(held.metadataSignature);
        expect(read(await client.rename(await drive.listed(good.id), 'new.txt'))).toEqual([
            'verified',
            'verified',
        ]);
        await unsure(client.rename(await drive.listed(held.id), 'new.txt'));
        await unsure(client.copyFile(await drive.listed(held.id), await rootOf(drive), 'copy'));
        // Nobody is asked about for one's own.
        const { writers } = askedFor(drive);
        await client.rename(await drive.listed(own.id), 'mine.txt');
        expect(askedFor(drive).writers).toBe(writers);
        // By the records alone, never by whom this device knows.
        for (const asked of drive.asked('writers')) {
            expect(JSON.stringify(asked)).not.toContain(friend.userId);
            const [ws, { nodeIds, versionIds }] = asked as [string, Record<string, string[]>];
            expect(ws).toBe(drive.ws);
            expect([good.id, held.id, good.currentVersion!.id]).toContain(
                [...nodeIds!, ...versionIds!].join(),
            );
        }
        // What was left out is asked for anew at the next press, and may be there by then.
        drive.server.without.clear();
        expect(read(await client.rename(await drive.listed(held.id), 'new.txt'))).toEqual([
            'verified',
            'verified',
        ]);
    });

    test('is copied as its writer’s word has it, both halves of both records checked', async () => {
        const drive = await driveInVersionTwo();
        const { client, friend, top } = drive;
        const [good, held] = [
            await drive.put('file', 'good.txt', top, friend, 2),
            await drive.put('file', 'held.txt', top, friend, 2),
        ];
        const into = await rootOf(drive);
        const copy = await client.copyFile(await drive.listed(good.id), into, 'copy.txt');
        expect(read(copy)).toEqual(['verified', 'verified']);
        drive.leaveOut(held.currentVersion!.signature);
        await unsure(client.copyFile(await drive.listed(held.id), into, 'copy.txt'));
        expect(drive.asked('copy')).toHaveLength(1);
    });

    test('of one version alone is asked about when that one is put back', async () => {
        const drive = await driveInVersionTwo();
        const file = await drive.put('file', 'a.txt', drive.top, drive.friend, 2);
        const [first, second] = [
            file.currentVersion!,
            (await drive.save(file, drive.friend, 2)).currentVersion!,
        ];
        await drive.save(file, drive.owner, 2);
        drive.leaveOut(second.signature);
        await unsure(drive.client.restoreVersion(await drive.listed(file.id), second.id));
        const { node: back } = await drive.client.restoreVersion(
            await drive.listed(file.id),
            first.id,
        );
        expect((read(back) as string[])[1]).toBe('verified');
        expect(drive.asked('signatureHalves')).toEqual([
            [drive.ws, [halfId(second.signature)]],
            [drive.ws, [halfId(first.signature)]],
        ]);
    });
});

describe('the wait', () => {
    test('is ten seconds and no more where there is no answer, and a moment where the server can’t be reached', async () => {
        const drive = await driveInVersionTwo();
        const file = await drive.put('file', 'a.txt', drive.top, drive.friend, 2);
        const row = await drive.listed(file.id);
        onTheClock();
        drive.server.halves = drive.server.writers = () => new Promise(() => {});
        const late = await byTheClock(drive.client.rename(row, 'b.txt'));
        expect(String(late.error)).toContain(RECORD_UNSURE);
        expect(late.took).toBeGreaterThanOrEqual(10_000);
        expect(late.took).toBeLessThan(19_000);
        // The next press asks anew, whatever hangs still.
        drive.server.halves = drive.server.writers = async () => {
            throw new TypeError('Failed to fetch');
        };
        const refused = await byTheClock(drive.client.rename(row, 'b.txt'));
        expect(String(refused.error)).toContain(RECORD_UNSURE);
        expect(refused.took).toBeLessThan(2000);
        drive.server.halves = drive.server.writers = async () => {};
        vi.advanceTimersByTime(1);
        const { value } = await byTheClock(drive.client.rename(row, 'b.txt'));
        expect(read(value!)).toEqual(['verified', 'verified']);
    });

    test('is one for a whole folder, all of which is checked before anything of it is made', async () => {
        const drive = await driveInVersionTwo();
        const { client, put, top, friend, owner } = drive;
        const folder = await put('folder', 'Trip', top, friend, 2);
        const inner = await put('folder', 'Day one', folder, owner, 1);
        const files = [
            await put('file', 'a.txt', folder, friend, 2),
            await put('file', 'b.txt', folder, owner, 1),
            await put('file', 'c.txt', inner, friend, 2),
        ];
        const into = await rootOf(drive);
        const made = () => drive.asked('createFolders').length + drive.asked('copy').length;
        // The last one of all, in the folder within.
        drive.leaveOut(files[2]!.currentVersion!.signature);
        const row = await drive.listed(folder.id);
        await unsure(client.copyTree(row, into, 'Trip 2'));
        expect(made()).toBe(0);
        onTheClock();
        drive.server.halves = () => new Promise(() => {});
        const late = await byTheClock(client.copyTree(row, into, 'Trip 2'));
        expect(late.took).toBeLessThan(19_000);
        expect(made()).toBe(0);
        drive.server.halves = async () => {};
        drive.server.without.clear();
        const from = drive.asked('children').length;
        const { value } = await byTheClock(client.copyTree(row, into, 'Trip 2', () => {}));
        expect(value).toBe(5);
        // Looked through once for the check and the copy.
        expect(drive.asked('children').length - from).toBe(2);
        const copies = [...drive.rows.values()].filter(
            ({ metadataSigner, id }) => metadataSigner!.id === owner.userId && id !== inner.id,
        );
        for (const copy of copies.filter(({ id }) => id !== top.id && id !== files[1]!.id))
            expect((read(await drive.listed(copy.id)) as string[])[0]).toBe('verified');
    });

    test('is each batch’s own of a large selection while the server answers, and over with the first it doesn’t', async () => {
        const drive = await driveInVersionTwo();
        const file = await drive.put('file', 'a.txt', drive.top, drive.friend, 2);
        const row = await drive.listed(file.id);
        /* Hundreds of them, whose signatures only the server's answers are asked about here. */
        const some = (count: number) =>
            Array.from({ length: count }, () => ({
                ...row,
                id: randomUUID(),
                metadataSignature: anotherOf(row.metadataSignature),
                currentVersion: null,
            })) as DriveNode[];
        drive.server.any = true;
        drive.server.worker.driveVerify = ({ nodes }: CryptoRequests['driveVerify']) => ({
            nodes: nodes.map(({ id }) => ({ id, metadata: 'verified', versions: [] })),
        });
        const answer = () => new Promise<void>((resolve) => void setTimeout(resolve, 6000));
        onTheClock();
        drive.server.halves = answer;
        const slow = await byTheClock(drive.client.checkAhead(some(300)));
        expect(slow.error).toBeUndefined();
        expect(slow.took).toBeGreaterThanOrEqual(18_000);
        const before = drive.asked('signatureHalves').length;
        drive.server.halves = () =>
            drive.asked('signatureHalves').length > before + 2 ? new Promise(() => {}) : answer();
        const stopped = await byTheClock(drive.client.checkAhead(some(600)));
        expect(String(stopped.error)).toContain(RECORD_UNSURE);
        expect(stopped.took).toBeLessThan(17_000);
        // Two requests a batch, and none for the third.
        expect(drive.asked('signatureHalves').length - before).toBe(4);
    });

    describe('of a copy of more than it holds the halves of', () => {
        /* More than eight batches of 128, by one person. What the worker is handed is its own tests' matter. */
        async function many(who?: Awaited<ReturnType<typeof person>>) {
            const drive = await driveInVersionTwo();
            if (who) drive.server.knows.push(who);
            const file = await drive.put('file', 'a.txt', drive.top, who ?? drive.friend, 2);
            const row = await drive.listed(file.id);
            const into = await rootOf(drive);
            const verdict = who ? 'unknown-signer' : 'verified';
            const files = Array.from({ length: 1100 }, (_, at) => {
                const id = randomUUID();
                const currentVersion = {
                    ...file.currentVersion!,
                    id: randomUUID(),
                    signature: anotherOf(file.currentVersion!.signature),
                };
                const metadataSignature = anotherOf(file.metadataSignature);
                const over = { id, name: `${at}.txt`, metadataSignature, currentVersion };
                // In no listing: only what is copied looks at them.
                drive.rows.set(id, { ...file, ...over, parentId: 'elsewhere' });
                return { ...row, ...over } as DriveNode;
            });
            drive.server.any = true;
            drive.server.worker.driveVerify = ({ nodes }: CryptoRequests['driveVerify']) => ({
                nodes: nodes.map(({ id, versions }) => ({
                    id,
                    metadata: verdict,
                    versions: versions!.map((version) => ({ id: version.id, integrity: verdict })),
                })),
            });
            const handed: number[] = [];
            drive.server.worker.driveCopyFile = ({ halves }: CryptoRequests['driveCopyFile']) => {
                handed.push(halves?.records.length ?? 0);
                return { keyEnvelope: '', metadataEnvelope: '', metadataSignature: '' };
            };
            const from = drive.server.log.length;
            const requests = () => {
                const places = new Map<string, number>();
                const those = drive.server.log
                    .slice(from)
                    .filter(({ what }) => ['signatureHalves', 'writers', 'copy'].includes(what))
                    .map(({ what, asked }) => (what === 'copy' ? what : { what, asked }));
                return JSON.stringify(those).replace(/[\w-]{30,}/g, (id) => {
                    if (!places.has(id)) places.set(id, places.size);
                    return `#${places.get(id)}`;
                });
            };
            const copy = async () => {
                const ahead = await drive.client.checkAhead(files);
                // One in ninety: each batch comes up all the same.
                for (const each of files.filter((_, at) => at % 90 === 0))
                    await drive.client.copyTree(each, into, 'copy', undefined, ahead);
            };
            return { drive, copy, handed, requests };
        }
        const slowly = () => new Promise<void>((resolve) => void setTimeout(resolve, 3000));

        test('each batch has its own both times, and what is asked says nothing of whom this person knows', async () => {
            const said: string[] = [];
            for (const who of [undefined, await person('Sven')]) {
                vi.useRealTimers();
                const { drive, copy, handed, requests } = await many(who);
                onTheClock();
                drive.server.halves = slowly;
                const { error, took } = await byTheClock(copy());
                expect(error).toBeUndefined();
                expect(took).toBeGreaterThan(50_000);
                expect(handed).toEqual(Array.from({ length: 13 }, () => 2));
                expect(drive.asked('signatureHalves')).toHaveLength(2 * 35);
                said.push(requests());
            }
            expect(said[1]).toBe(said[0]);
        }, 120_000);

        test('it stops where the server falls silent, waits ten seconds once, and leaves what was made', async () => {
            const { drive, copy, handed } = await many();
            onTheClock();
            let from = Infinity;
            drive.server.halves = async () => {
                if (drive.asked('signatureHalves').length <= 35 + 4) return;
                from = Math.min(from, Date.now());
                await new Promise(() => {});
            };
            const { error } = await byTheClock(copy());
            expect(String(error)).toContain(RECORD_UNSURE);
            expect(Date.now() - from).toBeLessThan(19_000);
            expect(handed).toHaveLength(2);
            expect(drive.asked('copy')).toHaveLength(2);
        }, 120_000);
    });

    test('ends with a lock, and what comes afterwards is nobody’s', async () => {
        const drive = await driveInVersionTwo();
        const file = await drive.put('file', 'a.txt', drive.top, drive.friend, 2);
        const row = await drive.listed(file.id);
        let answer = () => {};
        drive.server.halves = () => new Promise<void>((resolve) => (answer = resolve));
        const renaming = drive.client.rename(row, 'b.txt').catch((error: unknown) => String(error));
        await vi.waitFor(() => expect(drive.asked('signatureHalves')).toHaveLength(1));
        drive.client.close();
        await drive.client.open(drive.owner.userId);
        answer();
        expect(await renaming).toMatch(/locked/);
        expect(drive.asked('rename')).toEqual([]);
    });

    test('and so does a copy that has begun: it doesn’t go on in the session after it', async () => {
        const { client, put, listed, asked, top, owner } = await driveInVersionTwo();
        const folder = await put('folder', 'Trip', top, owner, 1);
        for (const name of ['a.txt', 'b.txt', 'c.txt']) await put('file', name, folder, owner, 1);
        const into = (await client.listFolder(top.id)).folder;
        let opened: Promise<unknown> | undefined;
        const copying = client.copyTree(await listed(folder.id), into, 'Trip 2', (made) => {
            if (made !== 2) return;
            client.close();
            opened = client.open(owner.userId);
        });
        await expect(copying).rejects.toThrow('locked');
        await opened;
        expect(asked('copy')).toHaveLength(1);
    });

    test('what an act has in hand is refused in the session after it, and in no other drive’s', async () => {
        const [mine, theirs] = [await driveInVersionTwo(), await driveInVersionTwo()];
        const wait = newWait();
        const rows = [];
        for (const { put, top, friend, listed, client } of [mine, theirs]) {
            const row = await listed((await put('file', 'a.txt', top, friend, 2)).id);
            await client.checkAhead([row], wait);
            rows.push(row);
        }
        mine.client.close();
        await mine.client.open(mine.owner.userId);
        await expect(mine.client.checkToSign(rows[0]!, wait)).rejects.toThrow('locked');
        const { client } = theirs;
        expect(await client.checkToSign(rows[1]!, wait)).toMatchObject({ metadata: 'verified' });
        expect([mine, theirs].map((drive) => drive.asked('signatureHalves').length)).toEqual([
            1, 1,
        ]);
    });
});

describe('a key change', () => {
    test('takes every record along as it was signed, whatever its half says, and asks for none of theirs', async () => {
        const drive = await driveInVersionTwo();
        const { client, put, top, friend, server } = drive;
        /* Each with its own signature and its writer’s, as the server was handed it. */
        const walk = async (...rows: NodeView[]) => {
            await client.rotate(await drive.listed(rows[0]!.id));
            const sent = drive.sent.slice(-rows.length);
            expect(sent.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
            for (const { rotated } of sent)
                expect(rotated).toMatchObject({
                    metadataSignature: null,
                    metadataRekey: { signature: expect.any(String) },
                });
        };
        const [good, held, wrong] = [
            await put('file', 'good.txt', top, friend, 2),
            await put('file', 'held.txt', top, friend, 2),
            await put('file', 'wrong.txt', top, friend, 2),
        ];
        drive.leaveOut(held.metadataSignature);
        drive.rows.set(wrong.id, {
            ...drive.rows.get(wrong.id)!,
            metadataSignature: anotherOf(wrong.metadataSignature),
        });
        for (const each of [good, held, wrong]) await walk(each);
        // Nor is it held up by a server that doesn't say whose keys are whose: waited for once, in all its batches.
        const folder = await put('folder', 'Trip', top, friend, 2);
        const inside = [
            await put('file', 'a.txt', folder, friend, 2),
            await put('file', 'b.txt', folder, friend, 2),
        ];
        onTheClock();
        server.halves = server.writers = () => new Promise(() => {});
        const never = await byTheClock(walk(folder, ...inside));
        expect(never).not.toHaveProperty('error');
        expect(never.took).toBeLessThan(19_000);
        expect(askedFor(drive).halves).toBe(0);
    });

    test.each([
        ['one’s own drive', false],
        ['a family folder', true],
    ])('in %s asks for the halves of the lists its past keys were closed by', async (_, family) => {
        const drive = await driveInVersionTwo(() =>
            family
                ? {
                      rotationTrust: async () => ({ groupId: 'family', staged: null, writers: [] }),
                  }
                : {},
        );
        const { top, owner, rows } = drive;
        const file = await drive.put('file', 'a.txt', top, owner, 1);
        // Any two signatures that have a half: the worker is asked no further than what it is handed.
        const lists = [
            (await drive.put('folder', 'One', top, owner, 2)).metadataSignature!,
            (await drive.put('folder', 'Two', top, owner, 2)).metadataSignature!,
        ];
        const [now, before] = lists.map((signature) => ({
            entries: [{ keyEnvelope: null, closed: { signature } }, { closed: null }],
            open: [],
        }));
        const history = { ...now, unnamed: [], before: { ...before, keyEpoch: 1 } };
        rows.set(file.id, { ...rows.get(file.id)!, history } as never);
        const handed: string[][] = [];
        drive.server.worker.driveRotateNodes = (input: CryptoRequests['driveRotateNodes']) => {
            const { halves } = family ? input.group! : input;
            handed.push((halves?.records ?? []).map(({ id }) => id));
            throw new Error('Far enough.');
        };
        await expect(drive.client.rotate(await drive.listed(file.id))).rejects.toThrow(
            'Far enough.',
        );
        expect(handed).toHaveLength(1);
        expect(new Set(handed[0])).toEqual(new Set(lists.map((each) => halfId(each))));
    });

    test.each([
        ['with the keys the server has of whoever wrote its records', true],
        ['by the member list alone where those can’t be had', false],
    ])('in a family folder goes on %s', async (_, answers) => {
        const [list, known] = [[{ userId: 'here' }], [{ userId: 'here' }, { userId: 'gone' }]];
        const about: unknown[] = [];
        const drive = await driveInVersionTwo(() => ({
            signsVersion2: () => true,
            rotationTrust: async (_sure, records) => {
                if (records) about.push(...records);
                if (records && !answers) throw new Error(RECORD_UNSURE);
                return {
                    groupId: 'family',
                    staged: null,
                    writers: records ? known : list,
                } as never;
            },
        }));
        // In version 1, which says nothing of the keys it was signed with: of those who left, too, they are asked for.
        const file = await drive.put('file', 'a.txt', drive.top, drive.friend, 1);
        const handed: unknown[] = [];
        drive.server.worker.driveRotateNodes = (input: CryptoRequests['driveRotateNodes']) => {
            handed.push(input.group!.writers);
            throw new Error('Far enough.');
        };
        await expect(drive.client.rotate(await drive.listed(file.id))).rejects.toThrow(
            'Far enough.',
        );
        expect(handed).toEqual([answers ? known : list]);
        const by = [{ id: drive.friend.userId, longer: true }];
        expect(about).toEqual([
            { kind: 'node', id: file.id, people: by },
            { kind: 'version', id: file.currentVersion!.id, people: by },
        ]);
    });

    test('goes out where the drive is up to date, and nothing else does while it is signed', async () => {
        const drive = await driveInVersionTwo(() => ({ mirror: createMemoryMirror() }));
        const { client, gated, writeGate, put, top, owner, server, ws } = drive;
        const [file, other] = [
            await put('file', 'a.txt', top, owner, 2),
            await put('file', 'b.txt', top, owner, 2),
        ];
        await client.buildCatalogue(ws);
        await vi.waitFor(() => expect(client.settling()).toBe(false));
        let signed = 0;
        server.changing = async () => {
            if (signed++) return;
            const another = () => gated.rotateNodes(ws, other.id, []);
            const held = [
                gated.rename(ws, other.id, {} as never),
                // As a key change is sent: nothing but this keeps it back.
                writeGate.dispatch(undefined, another, { commits: true }),
            ].map((write) => expect(write).rejects.toThrow(KEY_CHANGE_PENDING));
            await Promise.all(held);
        };
        await client.rotate(await drive.listed(file.id));
        expect(signed).toBe(1);
        expect(drive.sent.map(({ id }) => id)).toEqual([file.id]);
        expect(drive.asked('rotateNodes')).toHaveLength(1);
        // What another device changed meanwhile keeps it back, and it is made again after that.
        signed = 0;
        server.changing = async () => {
            if (signed++) return;
            await put('file', 'late.txt', top, owner, 1);
            await client.listFolder(top.id);
        };
        await client.rotate(await drive.listed(other.id));
        expect(signed).toBe(2);
        expect(drive.sent.map(({ id }) => id)).toEqual([file.id, other.id]);
    });

    test('that goes on after a lock signs nothing as if it couldn’t be checked', async () => {
        const drive = await driveInVersionTwo();
        const { client, put, top, friend, owner } = drive;
        const folder = await put('folder', 'Trip', top, friend, 2);
        const file = await put('file', 'a.txt', folder, friend, 2);
        // The folder has its new key by then, and this is what is left.
        drive.server.work = async (id) => {
            if (id !== file.id) return;
            client.close();
            await client.open(owner.userId);
        };
        await expect(client.rotate(await drive.listed(folder.id))).rejects.toThrow('locked');
        expect(drive.sent.map(({ id }) => id)).toEqual([folder.id]);
    });
});

test('names that go back are signed by what their halves say, and a pass that puts them back waits once', async () => {
    const drive = await driveInVersionTwo();
    const { client, put, top, friend, owner } = drive;
    let judged = () => {};
    /* A pass over `names`: each doesn't open any more, and is put back from the row as it is. */
    const pass = async (names: string[], back = names.length, more = (_row: NodeView) => {}) => {
        const rows: NodeView[] = [];
        for (const name of names) rows.push(await put('file', name, top, friend, 2));
        rows.forEach(more);
        // The verdicts are the test's own, so the worker seals under the keys a listing opened, not one it kept.
        await client.listFolder(top.id);
        drive.server.worker.driveSealMetadata = (input: CryptoRequests['driveSealMetadata']) =>
            drive.call('driveSealMetadata', { ...input, kept: false });
        const item = (id: string) => ({ node: drive.rows.get(id)!, names: [], keys: [] });
        drive.server.kept = async () =>
            ({
                items: rows.map(({ id }) => item(id)),
                above: [item(top.id)],
                cut: false,
                steps: [],
                nextCursor: null,
            }) as never;
        drive.server.worker.driveJudgeKept = () => {
            judged();
            return {
                verdicts: rows.map(({ id }) => ({
                    id,
                    changeSeq: drive.rows.get(id)!.changeSeq,
                    do: 'repair',
                    key: null,
                    name: 1,
                    by: null,
                    newKeys: false,
                })),
                names: rows.map(({ id }, at) => ({
                    id,
                    metadata: { name: names[at], mime: null, size: 5, modified: null },
                })),
            };
        };
        const done = await client.settleKept(drive.ws, { changeKeys: async () => 'refused' });
        expect(done.restored).toBe(back);
        const said = [];
        for (const { id } of rows) said.push((read(await drive.listed(id)) as string[])[0]);
        return said;
    };
    expect(await pass(['a.txt', 'b.txt'])).toEqual(['verified', 'verified']);
    // What the worker says once the session is over puts nothing back.
    const { worker } = drive.server;
    judged = () => {
        worker.driveVerify = async (input: CryptoRequests['driveVerify']) => {
            // A listing's own check isn't what the name is signed by.
            if (!input.halves) return drive.call('driveVerify', input);
            delete worker.driveVerify;
            client.close();
            await client.open(owner.userId);
            return drive.call('driveVerify', input);
        };
    };
    await pass(['locked.txt'], 0);
    expect(drive.asked('rename')).toHaveLength(2);
    judged = () => {};
    // The writer's half is here and good, but not the one of who changed its keys since.
    const change = (await put('file', 'other.txt', top, owner, 2)).metadataSignature!;
    drive.leaveOut(change);
    drive.server.worker.driveVerify = async (input: CryptoRequests['driveVerify']) => {
        const bare = input.nodes.map((node) => ({ ...node, metadataRekey: null }));
        return drive.call('driveVerify', { ...input, nodes: bare });
    };
    const rekeyed = (row: NodeView) =>
        void drive.rows.set(row.id, {
            ...row,
            metadataRekey: {
                signature: change,
                origin: {
                    envelope: row.metadataEnvelope,
                    keyEnvelope: row.keyEnvelope,
                    signature: row.metadataSignature!,
                    signer: row.metadataSigner ?? null,
                },
            },
        });
    expect(await pass(['rekeyed.txt'], 1, rekeyed)).toEqual(['resealed']);
    delete drive.server.worker.driveVerify;
    onTheClock();
    drive.server.halves = () => new Promise(() => {});
    const never = await byTheClock(pass(['c.txt', 'd.txt', 'e.txt']));
    expect(never.value).toEqual(['resealed', 'resealed', 'resealed']);
    expect(never.took).toBeLessThan(19_000);
});

/* The family's own judges stand in for its member list: what they are handed is what this is about. */
describe('in a family folder', () => {
    async function familyFolder() {
        const handed: { halves: number; waits: boolean }[] = [];
        /* About whom each may do nothing without an answer. */
        const whole: (string[] | undefined)[] = [];
        const known: Record<string, unknown> = {};
        /* What the judges say of everything, in place of the worker's word. */
        const says: { now?: 'verified' } = {};
        const drive = await driveInVersionTwo(({ call, trust }) => ({
            verify: async (workspaceId, nodes, _sure, given) => {
                handed.push({ halves: given?.halves?.records.length ?? 0, waits: !!given?.wait });
                whole.push(given?.whole?.flatMap(({ people }) => people.map(({ id }) => id)));
                const { halves } = given ?? {};
                const input = { workspaceId, nodes, signers: trust, halves, ...known };
                const { nodes: checked } = await call('driveVerify', input as never);
                return checked.map((node) => ({
                    ...node,
                    metadata: says.now ?? node.metadata,
                    via: null,
                    versions: node.versions.map((v) => ({
                        ...v,
                        integrity: says.now ?? v.integrity,
                        via: null,
                    })),
                })) as never;
            },
            rotationTrust: async (_judging, records, wait) => {
                judged.push({
                    named: records?.map(({ id }) => id),
                    signers: records?.flatMap(({ people }) => people.map(({ id }) => id)),
                    left: wait?.left,
                });
                return {
                    groupId: 'family',
                    staged: null,
                    writers: [],
                    ...(silent.length ? { unanswered: silent } : {}),
                };
            },
        }));
        known.writers = [drive.servedKeys(drive.friend)];
        const judged: { named?: string[]; signers?: string[]; left?: number }[] = [];
        /* Of whom no answer came, as the family's judges say. */
        const silent: string[] = [];
        const [good, held] = [
            await drive.put('file', 'good.txt', drive.top, drive.friend, 2),
            await drive.put('file', 'held.txt', drive.top, drive.friend, 2),
        ];
        drive.leaveOut(held.metadataSignature);
        return { drive, handed, whole, judged, known, silent, says, good, held };
    }

    test('a listing hands its judges no halves, and an act the ones the server has', async () => {
        const { drive, handed, whole, good, held } = await familyFolder();
        const row = await drive.listed(good.id);
        for (const each of handed) expect(each).toEqual({ halves: 0, waits: false });
        handed.length = 0;
        expect(askedFor(drive)).toEqual(NOTHING);
        await drive.client.checkToSign(row);
        expect(handed).toEqual([{ halves: 2, waits: true }]);
        const { userId } = drive.friend;
        expect(whole.splice(0).at(-1)).toEqual([userId, userId]);
        // Of the version that goes back alone: the name isn't what it is about.
        await drive.client.restoreVersion(row, good.currentVersion!.id).catch(() => undefined);
        expect(whole.find((named) => named !== undefined)).toEqual([userId]);
        await unsure(drive.client.rename(await drive.listed(held.id), 'new.txt'));
        // The people are the family's own to ask about.
        expect(drive.asked('writers')).toEqual([]);
    });

    test('what is listed for an act waits for the people it names as long as the act, and asks no more yet', async () => {
        const { drive, handed } = await familyFolder();
        const folder = await drive.put('folder', 'Trip', drive.top, drive.friend, 1);
        await drive.put('file', 'plan.txt', folder, drive.friend, 2);
        const row = await drive.listed(folder.id);
        handed.length = 0;
        await drive.client.checkAhead([row]);
        // The folder and those above it, then what is in it, and only then what of it is to be signed again.
        expect(handed).toEqual([
            { halves: 0, waits: true },
            { halves: 0, waits: true },
            { halves: 2, waits: true },
        ]);
    });

    test('a copy’s judges are handed the halves with the family’s word, and its wait', async () => {
        const { drive, judged, known, silent, says, good, held } = await familyFolder();
        const given: number[] = [];
        drive.server.worker.driveCopyFile = ({
            group,
            ...input
        }: CryptoRequests['driveCopyFile']) => {
            given.push(group?.halves?.records.length ?? 0);
            return drive.call('driveCopyFile', {
                ...input,
                ...(group?.halves ? { halves: group.halves } : {}),
                ...known,
            });
        };
        const into = await rootOf(drive);
        const copy = await drive.client.copyFile(await drive.listed(good.id), into, 'copy.txt');
        expect(read(copy)).toEqual(['verified', 'verified']);
        expect(given).toEqual([2]);
        expect(judged).toEqual([
            expect.objectContaining({
                named: [good.id, good.currentVersion!.id],
                left: expect.any(Number),
            }),
        ]);
        await unsure(drive.client.copyFile(await drive.listed(held.id), into, 'copy.txt'));
        // Nor without an answer about somebody it names, whatever the judges would make of it.
        silent.push('somebody');
        await unsure(drive.client.copyFile(await drive.listed(good.id), into, 'copy.txt'));
        expect(given).toEqual([2]);
        expect(drive.asked('copy')).toHaveLength(1);
        // The row is read again where its key had changed: whoever that one names is asked about too.
        silent.length = judged.length = 0;
        says.now = 'verified';
        const row = await drive.listed(good.id);
        const again = await drive.put('file', 'again.txt', drive.top, drive.owner, 2);
        drive.server.worker.driveCopyFile = () => {
            const { contentKeyEnvelope } = again.currentVersion!;
            const currentVersion = { ...good.currentVersion!, contentKeyEnvelope };
            const now = { metadataSigner: again.metadataSigner, currentVersion };
            drive.rows.set(good.id, { ...drive.rows.get(good.id)!, ...now });
            silent.push(drive.owner.userId);
            throw new Error(KEY_UNOPENED);
        };
        await unsure(drive.client.copyFile(row, into, 'copy.txt'));
        expect(judged.map(({ signers }) => signers)).toEqual([
            [drive.friend.userId, drive.friend.userId],
            [drive.owner.userId, drive.friend.userId],
        ]);
        expect(drive.asked('copy')).toHaveLength(1);
    });

    test('what a key change replaced is judged with the halves of all of it, waited for once in a pass', async () => {
        const { drive, good } = await familyFolder();
        const before = (await drive.put('file', 'before.txt', drive.top, drive.friend, 2))
            .metadataSignature!;
        const page = (id: string) =>
            ({
                items: [
                    {
                        node: { ...good, id },
                        names: [],
                        keys: [],
                        versions: [{ ...good.currentVersion!, rekey: null }],
                        replaced: {
                            keys: [],
                            parts: [
                                {
                                    signer: good.metadataSigner,
                                    signature: before,
                                    rekey: null,
                                    replacedBy: [],
                                },
                            ],
                        },
                    },
                ],
                above: [],
                grants: [],
                cut: false,
                nextCursor: id,
            }) as unknown as ReplacedPage;
        const judged: number[] = [];
        drive.server.worker.driveReplacedReach = () => ({ reach: 'reach' });
        drive.server.worker.driveJudgeReplaced = ({
            group,
        }: CryptoRequests['driveJudgeReplaced']) => {
            judged.push(group.halves?.records.length ?? 0);
            return [];
        };
        const pass = { changeKeys: async () => 'rekeyed' as const };
        let pages = 0;
        drive.server.replaced = async () => {
            const next = page(`item-${++pages}`);
            return pages % 3 ? next : { ...next, nextCursor: null };
        };
        await drive.client.settleReplaced(drive.ws, pass);
        expect(judged).toEqual([3, 3, 3]);
        onTheClock();
        drive.server.halves = () => new Promise(() => {});
        judged.length = 0;
        const { took } = await byTheClock(drive.client.settleReplaced(drive.ws, pass));
        expect(judged).toEqual([0, 0, 0]);
        expect(took).toBeLessThan(19_000);
    });
});

test('a folder this device has is looked through here: nothing is listed to see what is signed in version 2', async () => {
    const drive = await driveInVersionTwo(() => ({ mirror: createMemoryMirror() }));
    const { client, put, top, friend, owner } = drive;
    const folder = await put('folder', 'Trip', top, owner, 1);
    const inner = await put('folder', 'Day one', folder, owner, 1);
    const file = await put('file', 'c.txt', inner, friend, 2);
    const row = await drive.listed(folder.id);
    await client.buildCatalogue(drive.ws);
    expect(client.catalogueState).toMatchObject({ phase: 'ready', error: null });
    await vi.waitFor(() => expect(client.settling()).toBe(false));
    const from = drive.asked('children').length;
    const ahead = await client.checkAhead([row]);
    expect(drive.asked('children').length).toBe(from);
    expect(ahead.wait.left).toBeGreaterThan(0);
    expect(drive.asked('signatureHalves')).toEqual([
        [
            drive.ws,
            expect.arrayContaining([
                halfId(file.metadataSignature),
                halfId(file.currentVersion!.signature),
            ]),
        ],
    ]);
    // What came in since isn’t what was checked, so it isn’t what is copied, and nothing is listed again.
    const late = await put('file', 'late.txt', folder, friend, 2);
    expect((await ahead.children(row)).map(({ id }) => id)).toEqual([inner.id]);
    expect(drive.asked('children').length).toBe(from);
    drive.rows.delete(late.id);
    // Something in the Trash there isn't copied, so it holds nothing up.
    const gone = await put('file', 'gone.txt', inner, friend, 2);
    drive.leaveOut(gone.metadataSignature);
    drive.rows.set(gone.id, { ...gone, trashedAt: gone.createdAt });
    await client.catchUp();
    expect(client.catalogued(gone.id)?.trashedAt).toBeTruthy();
    await client.checkAhead([row]);
});
