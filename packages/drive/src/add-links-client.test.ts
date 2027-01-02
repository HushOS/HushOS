import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMakersLinks, openAddPage, type ReadBackFile } from './add-links-client';
import {
    DriveApiError,
    type AddLinkView,
    type AddPageApi,
    type DriveApi,
    type PartUrls,
    type SendFileInput,
    type TakeInInput,
} from './api';
import type { Rpc } from './client';
import { SignedTooLongAgo } from './signed-writes';
import { markUnsent, WriteRefused } from './write-gate';

/*
 * A visitor's page as it talks to the server: what it sends before the address and password have
 * opened it, and how a visit longer than its ticket goes on. Then the maker's client, when an answer
 * is lost or the server has something else by now. What they seal is tested in @hushos/crypto
 * (session.add-links.test.ts).
 */

/* A client of somebody's own drive, where nothing is read back. */
const MINE = {
    rows: () => Promise.reject(new Error('Nothing is read back here.')),
    rowNow: () => Promise.reject(new Error('Nothing is read back here.')),
    account: () => 'maker',
    own: () => WS,
    seen: undefined,
};
const START = Date.parse('2026-12-23T10:00:00.000Z');
const MINUTE = 60_000;
beforeEach(() => void vi.useFakeTimers({ now: START }));
afterEach(() => void vi.useRealTimers());

const refused = (status: number, code: DriveApiError['code']) =>
    new DriveApiError(code, code, status);
const parts: PartUrls = { urls: [], chunkCount: 1 } as unknown as PartUrls;

/* A server that knows one link: tickets it gave, by their visit, each good for 30 minutes. */
function server() {
    const asked: string[] = [];
    const tickets = new Map<string, { visit: number; until: number }>();
    const began = new Set<string>();
    let visits = 0;
    const link = { password: 1 };
    const good = (ticket: string) => {
        const known = tickets.get(ticket);
        if (!known || known.until <= Date.now()) throw refused(403, 'forbidden');
        return known.visit;
    };
    const api = {
        open: async () => {
            asked.push('open');
            return {
                link: {
                    id: 'link',
                    workspaceId: 'ws',
                    hasPassword: true,
                    salt: '',
                    box: '',
                    title: '',
                },
            };
        },
        visit: async (_token: string, { ticket }: { ticket?: string }) => {
            asked.push('visit');
            if (link.password !== 1) throw new DriveApiError('Changed.', 'forbidden', 403);
            const visit = ticket ? tickets.get(ticket)!.visit : ++visits;
            const [name, until] = [`ticket-${tickets.size + 1}`, Date.now() + 30 * MINUTE];
            tickets.set(name, { visit, until });
            return { ticket: name, endsAt: new Date(until).toISOString() };
        },
        begin: async (_token: string, { ticket, id }: SendFileInput) => {
            const key = `${good(ticket)}:${id}`;
            asked.push('begin');
            if (began.has(key)) throw refused(409, 'conflict');
            began.add(key);
            return parts;
        },
        partUrls: async (_token: string, id: string, { ticket }: { ticket: string }) => {
            if (!began.has(`${good(ticket)}:${id}`)) throw refused(404, 'not-found');
            asked.push('parts');
            return parts;
        },
    } as unknown as AddPageApi;
    return { api, asked, link };
}
const opens = (async () => ({ title: 'Holiday photos', pass: 'pass' })) as unknown as Rpc;
const address = { token: 'token', secret: 'secret', password: 'a password' };
const file = (id: string) => ({ id }) as Omit<SendFileInput, 'ticket'>;

test('a password that opens nothing is never shown to the server', async () => {
    const { api, asked } = server();
    const wrong = (async () => {
        throw new Error('Wrong password.');
    }) as unknown as Rpc;
    await expect(openAddPage(wrong, api, address)).rejects.toThrow('Wrong password.');
    expect(asked).toEqual(['open']);
});

test('a visit longer than its ticket goes on as the same visit, asking once for all its files', async () => {
    const { api, asked } = server();
    const page = await openAddPage(opens, api, address);
    await page.begin(file('a'));
    vi.setSystemTime(START + 31 * MINUTE);
    asked.length = 0;
    await Promise.all([page.partUrls('a', 1, 1), page.begin(file('b')), page.begin(file('c'))]);
    expect(asked.filter((what) => what === 'visit')).toHaveLength(1);
    // Its first file is still its own two tickets later.
    vi.setSystemTime(START + 62 * MINUTE);
    await page.partUrls('a', 1, 1);
});

test('with the password changed since, the visit is over and says so', async () => {
    const { api, asked, link } = server();
    const page = await openAddPage(opens, api, address);
    vi.setSystemTime(START + 31 * MINUTE);
    link.password = 2;
    asked.length = 0;
    await expect(page.begin(file('a'))).rejects.toThrow('Changed.');
    expect(asked).toEqual(['visit']);
});

const FOLDER = { id: 'folder', workspaceId: '22222222-2222-4222-8222-222222222222', keyEpoch: 1 };
const { workspaceId: WS } = FOLDER;
const photo = {} as Parameters<ReturnType<typeof createMakersLinks>['takeIn']>[1][0]['photo'];

/*
 * A maker's client beside a server that has these drops waiting and takes each in once, as
 * @hushos/db's take-in.ts does: the same request again is the same file.
 */
function maker(waits: string[]) {
    const waiting = new Set(waits);
    const files = new Map<string, string>();
    const filed = new Map<string, string>();
    const sealed: string[] = [];
    const next: ((ask: () => { results: unknown[] }) => { results: unknown[] })[] = [];
    /* What a file's sealing waits for, by its name; and the drops each request named. */
    const slow = new Map<string, () => Promise<void>>();
    const sent: string[][] = [];
    const folders: string[] = [];
    const take = ({ id, node }: TakeInInput) => {
        if (waiting.delete(id)) files.set(node.id, id);
        return files.get(node.id) === id
            ? { id, status: 'taken', node: { id: node.id } }
            : { id, status: 'gone' };
    };
    /* What the worker was told waits no more. */
    const forgotten: string[] = [];
    type TakeIn = { name: string; objectId: string; node: { parentId: string } };
    const rpc = (async (operation: string, input: TakeIn & { objectIds: string[] }) => {
        if (operation === 'driveSentForget') forgotten.push(...input.objectIds);
        if (operation === 'driveSentTakeIn') {
            sealed.push(input.name);
            folders.push(input.node.parentId);
            await slow.get(input.name)?.();
            // The same whenever it is asked, as the worker makes them of the link and the object.
            const idOf = (kind: string) => ({ id: `${kind}-${input.objectId}`, seed: '' });
            return {
                node: idOf('node'),
                version: idOf('version'),
                metadataSignature: `name of ${input.name}`,
            };
        }
        return {};
    }) as unknown as Rpc;
    const api = {
        takeIn: async (_ws: string, _readBack: boolean, asked: TakeInInput[]) => {
            sent.push(asked.map(({ id }) => id));
            const how = next.shift() ?? ((ask) => ask());
            return how(() => ({ results: asked.map(take) }));
        },
    } as unknown as DriveApi;
    const links = createMakersLinks({
        worker: rpc,
        rpc,
        api,
        send: async (_ws, send, check) => {
            check?.();
            return send(api);
        },
        keyholder: async () => 'maker',
        epochs: async () => 10,
        ready: async () => {},
        filed: async () => filed,
        ...MINE,
    });
    const drop = (id: string, name = `${id}.jpg`) => ({
        file: { id, linkId: 'link', objectId: `object-${id}` },
        name,
        photo,
    });
    const takeIn = (id: string, name?: string, beforeSend?: () => void, folder = FOLDER) =>
        links.takeIn(folder, [drop(id, name)], '', beforeSend);
    const takeBoth = () => links.takeIn(FOLDER, [drop('a'), drop('b')], '');
    return { takeIn, takeBoth, files, filed, sealed, forgotten, folders, next, slow, sent };
}

test.each([
    new TypeError('network'),
    refused(0, 'unavailable'),
    refused(408, 'unavailable'),
    refused(503, 'unavailable'),
])(
    'a file whose answer was lost goes again as it was, and is one file that says so',
    async (lost) => {
        const { takeIn, files, sealed, next } = maker(['a']);
        next.push((ask) => {
            ask();
            throw lost;
        });
        await expect(takeIn('a')).rejects.toBe(lost);
        // Refused all together since, which says nothing of the first time.
        next.push(() => {
            throw refused(429, 'conflict');
        });
        await expect(takeIn('a')).rejects.toMatchObject({ status: 429 });
        const [said] = await takeIn('a', 'a (1).jpg');
        expect(said).toMatchObject({ status: 'taken', node: { id: [...files.keys()][0] } });
        expect(files.size).toBe(1);
        expect(sealed).toEqual(['a.jpg']);
    },
);

test('one without an answer beside one that is in goes again as it was, and waits until then', async () => {
    const { takeIn, takeBoth, files, sealed, forgotten, next } = maker(['a', 'b']);
    next.push((ask) => {
        const [a] = ask().results;
        return { results: [a, { id: 'b', status: 'unanswered', error: new TypeError('network') }] };
    });
    expect(await takeBoth()).toMatchObject([
        { id: 'a', status: 'taken' },
        { id: 'b', status: 'unanswered' },
    ]);
    expect(forgotten).toEqual(['object-a']);
    expect(await takeIn('b', 'b (1).jpg')).toMatchObject([{ status: 'taken' }]);
    expect([sealed, files.size]).toEqual([['a.jpg', 'b.jpg'], 2]);
});

test('one whose answer was lost goes to the folder chosen since, and once it is in the first it stays there', async () => {
    const { takeIn, files, filed, folders, next } = maker(['a', 'b']);
    const lose = () => {
        throw new TypeError('network');
    };
    const taxes = { ...FOLDER, id: 'taxes' };
    next.push(lose, lose);
    await expect(takeIn('a')).rejects.toThrow('network');
    await expect(takeIn('a')).rejects.toThrow('network');
    expect(await takeIn('a', 'a.jpg', undefined, taxes)).toMatchObject([{ status: 'taken' }]);
    expect(folders).toEqual(['folder', 'taxes']);
    // The first request of this one arrived.
    next.push((ask) => {
        filed.set('object-b', 'made');
        ask();
        throw new TypeError('network');
    });
    await expect(takeIn('b')).rejects.toThrow('network');
    expect(await takeIn('b', 'b.jpg', undefined, taxes)).toMatchObject([
        { status: 'here', nodeId: 'made' },
    ]);
    expect(files.size).toBe(2);
});

test('one that was refused, alone or with all of them, is sealed anew for what is asked then', async () => {
    const { takeIn, sealed, next } = maker(['a']);
    next.push(() => ({ results: [{ id: 'a', status: 'refused', code: 'stale', message: '' }] }));
    expect(await takeIn('a')).toMatchObject([{ status: 'refused' }]);
    next.push(() => {
        throw refused(429, 'conflict');
    });
    await expect(takeIn('a', 'b.jpg')).rejects.toMatchObject({ status: 429 });
    expect(await takeIn('a', 'c.jpg')).toMatchObject([{ status: 'taken' }]);
    expect(sealed).toEqual(['a.jpg', 'b.jpg', 'c.jpg']);
});

test('stopped as its request leaves, nothing is sent and it is sealed anew for what is asked then', async () => {
    const { takeIn, sealed, sent } = maker(['a']);
    const stop = () => {
        throw new Error('This changed meanwhile.');
    };
    await expect(takeIn('a', 'a.jpg', stop)).rejects.toThrow('This changed meanwhile.');
    expect(sent).toEqual([]);
    expect(await takeIn('a', 'b.jpg')).toMatchObject([{ status: 'taken' }]);
    expect(sealed).toEqual(['a.jpg', 'b.jpg']);
});

test('a file another device was first with has no name from here, where its own has', async () => {
    const { takeIn, next } = maker(['a', 'b']);
    expect(await takeIn('a')).toMatchObject([{ status: 'taken', name: 'a.jpg' }]);
    next.push(() => ({
        results: [
            { id: 'b', status: 'taken', node: { id: 'node-object-b', keyEnvelope: 'theirs' } },
        ],
    }));
    const [said] = await takeIn('b');
    expect(said).toMatchObject({ status: 'taken' });
    expect(said).not.toHaveProperty('name');
});

test('one that is too old to go again as it was is made anew, and the one beside it goes as it was', async () => {
    const { takeBoth, files, sealed, sent, next } = maker(['a', 'b']);
    next.push((ask) => {
        // Both are in, and nobody hears of it.
        ask();
        throw new TypeError('network');
    });
    await expect(takeBoth()).rejects.toThrow('network');
    next.push(() => {
        throw markUnsent(new SignedTooLongAgo(['name of b.jpg']));
    });
    expect(await takeBoth()).toMatchObject([
        { id: 'a', status: 'taken', node: { id: 'node-object-a' } },
        { id: 'b', status: 'taken', node: { id: 'node-object-b' } },
    ]);
    expect(sealed).toEqual(['a.jpg', 'b.jpg', 'b.jpg']);
    expect([sent.length, files.size]).toEqual([3, 2]);
});

test('two batches at once ask for a file in one way, and one that is refused spoils no other', async () => {
    const { takeIn, takeBoth, files, sealed, next, slow, sent } = maker(['a', 'b']);
    let release = () => {};
    const stopped = new Promise<void>((resolve) => (release = resolve));
    slow.set('b.jpg', () => stopped);
    next.push(() => ({ results: [{ id: 'a', status: 'refused', code: 'stale', message: '' }] }));
    const [alone, both] = [takeIn('a'), takeBoth()];
    expect(await alone).toMatchObject([{ status: 'refused' }]);
    release();
    expect(await both).toMatchObject([
        { id: 'a', status: 'taken' },
        { id: 'b', status: 'taken' },
    ]);
    expect([sent, sealed, files.size]).toEqual([[['a'], ['a', 'b']], ['a.jpg', 'b.jpg'], 2]);
});

test('what couldn’t be sealed is sealed anew at the next try', async () => {
    const { takeIn, slow, sealed } = maker(['a']);
    slow.set('a.jpg', () => Promise.reject(new Error('worker')));
    await expect(takeIn('a')).rejects.toThrow('worker');
    slow.clear();
    expect(await takeIn('a')).toMatchObject([{ status: 'taken' }]);
    expect(sealed).toEqual(['a.jpg', 'a.jpg']);
});

test('one that can’t be sealed is said apart, and the one beside it goes in', async () => {
    const { takeIn, takeBoth, slow, sent, files } = maker(['a', 'b']);
    slow.set('a.jpg', () => Promise.reject(new Error('This name can’t be used.')));
    expect(await takeBoth()).toMatchObject([
        { id: 'a', status: 'unsealed' },
        { id: 'b', status: 'taken' },
    ]);
    expect([sent, files.size]).toEqual([[['b']], 1]);
    slow.clear();
    expect(await takeIn('a')).toMatchObject([{ status: 'taken' }]);
});

test('a file proven once isn’t read again, until the worker holds another record of it', async () => {
    const read: number[] = [];
    let proven = false;
    const rpc = (async (operation: string, input: { index?: number }) => {
        if (operation === 'driveSentRead') return { chunkCount: 3, proven };
        if (operation === 'driveDownloadChunk') read.push(input.index!);
        return { ok: true };
    }) as unknown as Rpc;
    const links = createMakersLinks({ worker: rpc, rpc } as never);
    const waiting = { objectId: 'object-a', url: 'https://store' } as never;
    expect(await links.proveWaiting(waiting)).toBe(true);
    proven = true;
    expect(await links.proveWaiting(waiting)).toBe(true);
    proven = false;
    expect(await links.proveWaiting(waiting)).toBe(true);
    expect(read).toEqual([2, 2]);
});

test('one the drive already has is not taken in again, whatever the server lists', async () => {
    const { takeIn, files, filed, sealed } = maker(['a']);
    filed.set('object-a', 'moved');
    expect(await takeIn('a')).toEqual([{ id: 'a', status: 'here', nodeId: 'moved' }]);
    expect([files.size, sealed]).toEqual([0, []]);
});

describe('a new password', () => {
    const view = (title: string, generation = 1) =>
        ({
            id: 'link',
            nodeId: FOLDER.id,
            maker: { title, generation, record: '' },
        }) as AddLinkView;
    /* The link as the server has it, and what it took of what was asked. */
    async function changed(now: AddLinkView, change: { password: string; title?: string }) {
        const taken: { title: string; generation: number }[] = [];
        const rpc = (async (_: string, input: { title?: string; sealedTitle: string }) => ({
            seal: { title: input.title ?? input.sealedTitle },
        })) as unknown as Rpc;
        const api = {
            addLinks: async () => ({ links: [now], undo: [] }),
            updateAddLink: async (...[, , input]: Parameters<DriveApi['updateAddLink']>) => {
                const { generation, titleWas, seal } = input;
                const { maker } = now;
                if (generation !== maker!.generation) throw refused(409, 'stale');
                if (titleWas !== undefined && titleWas !== maker!.title)
                    throw refused(409, 'stale');
                taken.push({ title: seal!.title, generation });
                return { link: now };
            },
        } as unknown as DriveApi;
        const links = createMakersLinks({
            worker: rpc,
            rpc,
            api,
            send: (_ws, send) => send(api),
            keyholder: async () => 'maker',
            epochs: async () => 1,
            ready: async () => {},
            filed: async () => new Map(),
            ...MINE,
        });
        const result = links.updateAddLink(WS, view('Old'), change);
        await result.catch(() => {});
        return { result, taken };
    }

    test('keeps the title another device gave the link meanwhile, or takes the one typed with it', async () => {
        const { taken } = await changed(view('New'), { password: 'a password' });
        expect(taken).toEqual([{ title: 'New', generation: 1 }]);
        const typed = await changed(view('New'), { password: 'a password', title: 'Mine' });
        expect(typed.taken).toEqual([{ title: 'Mine', generation: 1 }]);
    });

    test('never replaces another new one unasked', async () => {
        const { result, taken } = await changed(view('New', 2), { password: 'a password' });
        await expect(result).rejects.toMatchObject({ code: 'stale' });
        expect(taken).toEqual([]);
    });
});

/*
 * A family's folder: what anybody's link brought, with what was sent kept until a device has read the file back. The
 * server holds the rows; the worker says of each what it is told to here.
 */
describe('in a family’s folder', () => {
    const AREA = 'area';
    const taken = (id: string, over: Partial<ReadBackFile> = {}): ReadBackFile => ({
        file: { id, linkId: 'link', objectId: `object-${id}` },
        nodeId: `node-${id}`,
        versionId: `version-${id}`,
        takenSeq: 7,
        ...over,
    });
    function member() {
        const device = {
            is: {} as Record<string, string>,
            rows: new Map<string, { changeSeq: number; metadataVersion: number }>(),
            fresh: async () => {},
            checked: [] as { id: string; name?: string }[],
            closed: [] as string[][],
            close: async () => {},
            forgotten: [] as string[],
            seen: 0,
            list: async (): Promise<unknown> => ({
                document: {
                    kind: 'add-links',
                    version: 4,
                    envelope: 'sealed',
                    envelopeSuite: 1,
                    workspaceKeyVersion: 2,
                },
            }),
            opened: [] as { links: object[]; families: object[] }[],
            open: (_file: object): object => ({ name: 'a.jpg', size: 1 }),
            settingsKey: 0,
            /* Opening the settings key. */
            unlock: async () => {},
            page: { links: [] as object[], files: [] as object[], after: null },
            asked: [] as unknown[][],
            /* The rows as the server would answer for them, where that is asked apart. */
            server: new Map<string, { changeSeq: number; keyEnvelope: string }>(),
            /* What the worker says of a row, by its key envelope, before it says it by object. */
            opens: {} as Record<string, string>,
            sealed: [] as string[],
            taken: [] as (TakeInInput & { readBack?: boolean })[],
            take: (input: TakeInInput): unknown => ({ id: input.id, status: 'gone' }),
            /* In what order the list and the links were asked for and changed. */
            did: [] as string[],
            made: { links: [] as object[], ended: [] as object[] },
            read: { state: 'here', links: [] as { linkId: string; nodeId: string }[] },
            writes: [] as { over: string[]; own?: { links: object[] } }[],
            put: [] as object[],
            /* What the list is once it was written. */
            written: () => void (device.read.links = []),
            stale: 0,
            lost: [] as [string, number][],
            /* What a new link is asked for with, and what becomes of its answer. */
            makes: [] as { linkId: string; replaces?: object }[],
            answer: () => {},
        };
        /* Another device was first: what this one made of the older list is refused, and the next list is newer. */
        const first = () => {
            if (!device.stale) return;
            device.stale--;
            throw new DriveApiError('Changed.', 'stale', 409);
        };
        const rpc = (async (operation: string, input: never) => {
            const { objectId, name, objectIds, links, families, files, row } = input as {
                objectId: string;
                name?: string;
                objectIds: string[];
                links: object[];
                families: object[];
                files: object[];
                row: { version: number };
            };
            if (operation === 'driveSentCheck') {
                device.checked.push({ id: objectId, ...(name === undefined ? {} : { name }) });
                const { keyEnvelope } = (input as { node: { keyEnvelope?: string } }).node;
                return { is: device.opens[keyEnvelope ?? ''] ?? device.is[objectId] ?? 'same' };
            }
            if (operation === 'driveSentTakeIn') {
                device.sealed.push(name!);
                const idOf = (kind: string) => ({ id: `${kind}-${objectId.slice(7)}`, seed: '' });
                return { node: idOf('node'), version: idOf('version'), keyEnvelope: 'anew' };
            }
            if (operation === 'driveAddLinksWrite') {
                const { over, own } = input as unknown as (typeof device.writes)[number];
                device.writes.push({ over, own });
                const changes = over.length || (own?.links.length && !device.put.length);
                return {
                    write: changes
                        ? { over: row.version, envelope: 'next', workspaceKeyVersion: 2 }
                        : null,
                };
            }
            if (operation === 'driveAddLinkMake') {
                const { links: list } = input as unknown as {
                    links?: { row: { version: number } | null; over: string[] };
                };
                device.did.push(`make over ${list?.over.join() ?? 'nothing'}`);
                const over = list?.row?.version ?? 0;
                return {
                    token: 'token',
                    secret: 'secret',
                    ...(list ? { links: { over, envelope: 'next', workspaceKeyVersion: 2 } } : {}),
                };
            }
            if (operation === 'driveAddLinkTitles' || operation === 'driveAddLinkTitlesByList') {
                const by = operation === 'driveAddLinkTitles' ? 'record' : 'list';
                const asked = links as { title: string }[];
                return { titles: asked.map(({ title }) => `${by}: ${title}`) };
            }
            if (operation === 'driveAddLinkSecret') return { token: 'own', secret: 'record' };
            if (operation === 'driveAddLinkAddress') return { token: 'any', secret: 'list' };
            if (operation === 'driveSentForget') device.forgotten.push(...objectIds);
            if (operation === 'driveAddLinksRead')
                return { ...device.read, seen: row?.version ?? 0 };
            if (operation === 'driveSentOpen') {
                device.opened.push({ links, families });
                return { files: files.map(device.open) };
            }
            return {};
        }) as unknown as Rpc;
        const api = {
            closeTaken: async (_ws: string, files: { id: string }[]) => {
                device.closed.push(files.map(({ id }) => id));
                await device.close();
                return { closed: files.length };
            },
            waitingFiles: async (...asked: unknown[]) => {
                device.asked.push(asked);
                return device.page;
            },
            document: () => {
                device.did.push('list');
                return device.list();
            },
            driveAddLinks: async () => {
                device.did.push('links');
                return device.made;
            },
            putDocument: async (_ws: string, _kind: string, input: object) => {
                first();
                device.put.push(input);
                device.written();
            },
            createAddLink: async (
                _ws: string,
                _node: string,
                input: { linkId: string; replaces?: object; document?: object },
            ) => {
                first();
                device.put.push(input.document ?? {});
                device.makes.push({ linkId: input.linkId, replaces: input.replaces });
                device.answer();
                return { link: { id: 'new' } };
            },
            loseAddLink: async (_ws: string, linkId: string, version: number) => {
                first();
                device.lost.push([linkId, version]);
            },
            takeIn: async (_ws: string, readBack: boolean, files: TakeInInput[]) => {
                device.taken.push(...files.map((one) => ({ ...one, readBack })));
                return { results: await Promise.all(files.map(device.take)) };
            },
        } as unknown as DriveApi;
        const links = createMakersLinks({
            worker: rpc,
            rpc,
            api,
            send: async (_ws, send, check) => {
                check?.();
                return send(api);
            },
            keyholder: async () => {
                device.settingsKey++;
                await device.unlock();
                return 'bob';
            },
            epochs: async () => 10,
            ready: async () => {},
            filed: async () => new Map(),
            rows: async () => {
                await device.fresh();
                return async (nodeId) => {
                    const row = device.rows.get(nodeId);
                    return row ? ({ changeSeq: row.changeSeq, row } as never) : null;
                };
            },
            rowNow: async (_ws, nodeId, changeSeq) => {
                const row = device.server.get(nodeId);
                return row?.changeSeq === changeSeq
                    ? { parentId: 'folder', row: { metadataVersion: 1, ...row } as never }
                    : null;
            },
            account: () => 'bob',
            own: () => 'mine',
            seen: {
                read: () => device.seen,
                raise: (_ws, version) => void (device.seen = Math.max(device.seen, version)),
            },
        });
        return { device, links };
    }

    test('what was sent goes only for the file that opens as the same', async () => {
        const { device, links } = member();
        for (const id of ['same', 'other', 'shut', 'unsure', 'older'])
            device.rows.set(`node-${id}`, { changeSeq: 7, metadataVersion: 1 });
        device.rows.set('node-older', { changeSeq: 6, metadataVersion: 1 });
        device.is = {
            'object-other': 'other',
            'object-shut': 'shut',
            'object-unsure': 'unknown',
        };
        const files = ['same', 'other', 'shut', 'unsure', 'older', 'nowhere'].map((id) =>
            taken(id),
        );
        expect(await links.readBack(AREA, files)).toEqual([
            'same',
            'wrong',
            'wrong',
            'unknown',
            'unknown',
            'unknown',
        ]);
        expect(device.closed).toEqual([['same']]);
        // One from before it was sealed as named is asked nothing: it would speak of another sealing.
        expect(device.checked.map(({ id }) => id)).not.toContain('object-older');
    });

    test('without the server’s news nothing is read back and nothing goes', async () => {
        const { device, links } = member();
        device.rows.set('node-a', { changeSeq: 7, metadataVersion: 1 });
        device.fresh = () => Promise.reject(new TypeError('network'));
        await expect(links.readBack(AREA, [taken('a')])).rejects.toThrow('network');
        expect([device.checked, device.closed]).toEqual([[], []]);
        // Nor is its key kept in the worker for a next time.
        expect(device.forgotten).toEqual(['object-a']);
    });

    test('a lock as it would be let go of sends nothing', async () => {
        const { device, links } = member();
        device.rows.set('node-a', { changeSeq: 7, metadataVersion: 1 });
        const over = () => {
            throw new Error('This changed meanwhile.');
        };
        await expect(links.readBack(AREA, [taken('a')], over)).rejects.toThrow('meanwhile');
        expect(device.closed).toEqual([]);
    });

    test('a file somebody renamed since is held to what was sent, not to the name it had', async () => {
        const { device, links } = member();
        device.rows.set('node-a', { changeSeq: 7, metadataVersion: 1 });
        device.rows.set('node-b', { changeSeq: 9, metadataVersion: 2 });
        const files = [taken('a', { name: 'a (1).jpg' }), taken('b', { name: 'b.jpg' })];
        await links.readBack(AREA, files);
        expect(device.checked).toEqual([{ id: 'object-a', name: 'a (1).jpg' }, { id: 'object-b' }]);
    });

    test('a member opens everybody’s by the folder’s list, and only where that folder stands open', async () => {
        const { device, links } = member();
        const link = (id: string, workspaceId: string) => ({ id, workspaceId, nodeId: 'folder' });
        const file = (linkId: string) => ({ id: linkId, linkId, objectId: `object-${linkId}` });
        device.page.links = [link('ana', AREA), link('sam', 'shut')];
        device.page.files = [file('ana'), file('sam')];
        const page = await links.waitingFiles(undefined, (workspaceId) => workspaceId === AREA);
        expect(device.asked).toEqual([[undefined, true]]);
        expect(page.files.map(({ file: { id } }) => id)).toEqual(['ana']);
        expect(page.links.map(({ id }) => id)).toEqual(['ana']);
        expect(device.opened[0]!.families).toEqual([
            {
                workspaceId: AREA,
                row: { version: 4, workspaceKeyVersion: 2, envelope: 'sealed' },
                seen: 0,
            },
        ]);
        // No link of their own is among them, so an account that never made one needs no settings key.
        expect(device.settingsKey).toBe(0);
        // The next time it holds the server to the list it has read.
        await links.waitingFiles(undefined, (workspaceId) => workspaceId === AREA);
        expect(device.opened[1]!.families).toMatchObject([{ seen: 4 }]);
    });

    test('a folder whose list gives no answer holds up no other', async () => {
        const { device, links } = member();
        device.page.links = [
            { id: 'own', workspaceId: 'mine', nodeId: 'inbox', generation: 1, record: 'record' },
            { id: 'ana', workspaceId: AREA, nodeId: 'folder' },
        ];
        device.page.files = [
            { id: '1', linkId: 'own', objectId: 'object-1' },
            { id: '2', linkId: 'ana', objectId: 'object-2' },
        ];
        for (const list of [
            () => Promise.reject(new TypeError('network')),
            // An answer that doesn't say which key it is under says nothing of the list.
            async () => ({ document: { version: 4, envelope: 'sealed', envelopeSuite: 1 } }),
        ]) {
            device.list = list;
            const { files } = await links.waitingFiles(undefined, () => true);
            expect(files.map(({ file: { id } }) => id)).toEqual(['1']);
        }
    });

    test('without the settings key the family’s files open all the same, and one’s own wait', async () => {
        const { device, links } = member();
        device.page.links = [
            { id: 'own', workspaceId: 'mine', nodeId: 'inbox', generation: 1, record: 'record' },
            { id: 'ana', workspaceId: AREA, nodeId: 'folder' },
        ];
        device.page.files = [
            { id: '1', linkId: 'own', objectId: 'object-1' },
            { id: '2', linkId: 'ana', objectId: 'object-2' },
        ];
        device.unlock = () => Promise.reject(new TypeError('network'));
        device.open = (file) =>
            (file as { linkId: string }).linkId === 'own'
                ? { error: 'wait' }
                : { name: 'a.jpg', size: 1 };
        const { files } = await links.waitingFiles(undefined, () => true);
        expect(files.map(({ file: { id }, error }) => [id, error])).toEqual([
            ['1', 'wait'],
            ['2', undefined],
        ]);
    });

    test('files for a folder whose list a later version wrote wait for that version', async () => {
        const { device, links } = member();
        device.page.links = [{ id: 'ana', workspaceId: AREA, nodeId: 'folder' }];
        device.page.files = [{ id: '2', linkId: 'ana', objectId: 'object-2' }];
        device.list = async () => ({ document: { version: 5, envelope: 'x', envelopeSuite: 2 } });
        const { files } = await links.waitingFiles(undefined, () => true);
        // The stub opens everything it is given; what counts is that no list of ours was made of it.
        expect(device.opened[0]!.families).toEqual([]);
        expect(files).toHaveLength(1);
        expect(device.seen).toBe(0);
    });

    const place = async () => ({
        folder: { id: 'folder', workspaceId: AREA, keyEpoch: 1 },
        audience: 'audience' as never,
        name: 'a.jpg',
        photo,
    });
    /* A file whose row, here and on the server, opens for nobody. */
    function broken() {
        const { device, links } = member();
        const row = { changeSeq: 7, metadataVersion: 1, keyEnvelope: 'broken' };
        device.rows.set('node-a', row);
        device.server.set('node-a', row);
        device.opens = { broken: 'shut', anew: 'same' };
        device.take = ({ id }) => {
            const next = { changeSeq: 12, metadataVersion: 1, keyEnvelope: 'anew' };
            device.rows.set('node-a', next);
            return {
                id,
                status: 'taken',
                takenSeq: 12,
                node: { id: 'node-a', keyEnvelope: 'anew' },
            };
        };
        return { device, links };
    }

    test('a file that opens for nobody is made again in its place, and what was sent goes once that opens', async () => {
        const { device, links } = broken();
        expect(await links.readBack(AREA, [taken('a')], undefined, place)).toEqual(['same']);
        expect(device.taken).toMatchObject([
            {
                id: 'a',
                mends: 'broken',
                readBack: true,
                node: { parentId: 'folder', keyEpoch: 10 },
            },
        ]);
        expect(device.closed).toEqual([['a']]);
    });

    test('one made again that still doesn’t open stays, and isn’t made again and again', async () => {
        const { device, links } = broken();
        device.opens.anew = 'shut';
        expect(await links.readBack(AREA, [taken('a')], undefined, place)).toEqual(['wrong']);
        device.server.set('node-a', { changeSeq: 12, keyEnvelope: 'anew' });
        device.checked = [];
        await links.readBack(AREA, [taken('a', { takenSeq: 12 })], undefined, place);
        expect([device.taken.length, device.closed]).toEqual([1, []]);
        // And costs one look each time it is listed.
        expect(device.checked).toHaveLength(1);
    });

    test.each([
        [
            'is refused',
            ({ id }: TakeInInput): unknown => ({ id, status: 'refused', code: 'audience' }),
            1,
        ],
        [
            'is refused with the whole request',
            () => {
                throw new DriveApiError('Its keys are changing.', 'rotating', 409);
            },
            1,
        ],
        ['never leaves', () => Promise.reject(new WriteRefused()), 1],
        // It may have landed: once more could undo what another device made of it since.
        ['gets no answer', () => Promise.reject(new TypeError('network')), 0],
    ])(
        'making one again that %s is tried again only where nothing was made',
        async (_, answer, again) => {
            const { device, links } = broken();
            const landing = device.take;
            device.take = answer as typeof device.take;
            await links.readBack(AREA, [taken('a')], undefined, place).catch(() => {});
            expect([device.taken.length, device.closed]).toEqual([1, []]);
            device.take = landing;
            await links.readBack(AREA, [taken('a')], undefined, place);
            expect(device.taken).toHaveLength(1 + again);
            expect(device.closed).toEqual(again ? [['a']] : []);
        },
    );

    test.each([
        [
            'this device’s own copy of it is what is broken',
            (device: ReturnType<typeof broken>['device']) =>
                device.server.set('node-a', { changeSeq: 7, keyEnvelope: 'anew' }),
        ],
        [
            'somebody has changed it since',
            (device: ReturnType<typeof broken>['device']) =>
                device.server.set('node-a', { changeSeq: 9, keyEnvelope: 'broken' }),
        ],
        [
            'its folder’s key isn’t here',
            (device: ReturnType<typeof broken>['device']) => (device.opens.broken = 'unknown'),
        ],
    ])('nothing is made again where %s', async (_, arrange) => {
        const { device, links } = broken();
        arrange(device);
        await links.readBack(AREA, [taken('a')], undefined, place);
        expect([device.taken, device.closed]).toEqual([[], []]);
    });

    test('nor where the folder can’t take it, and that holds up none of the others', async () => {
        const { device, links } = broken();
        device.rows.set('node-b', { changeSeq: 7, metadataVersion: 1 });
        const files = [taken('a'), taken('b')];
        expect(await links.readBack(AREA, files, undefined, async () => null)).toEqual([
            'wrong',
            'same',
        ]);
        expect([device.taken, device.closed]).toEqual([[], [['b']]]);
    });

    test('one that can’t be let go of once it is made again holds up none of the others, and that is said', async () => {
        const { device, links } = broken();
        const row = { changeSeq: 7, metadataVersion: 1, keyEnvelope: 'broken' };
        device.rows.set('node-b', row);
        device.server.set('node-b', row);
        device.take = ({ id }) => {
            const keyEnvelope = 'anew';
            device.rows.set(`node-${id}`, {
                changeSeq: 12,
                metadataVersion: 1,
                keyEnvelope,
            } as never);
            return { id, status: 'taken', takenSeq: 12, node: { id: `node-${id}`, keyEnvelope } };
        };
        device.close = async () => {
            if (device.closed.length === 1) throw new TypeError('network');
        };
        const files = [taken('a'), taken('b')];
        await expect(links.readBack(AREA, files, undefined, place)).rejects.toThrow('network');
        expect(device.taken.map(({ id }) => id)).toEqual(['a', 'b']);
        expect(device.closed).toEqual([['a'], ['b']]);
        // Listed again, it opens as what was sent, and goes without being made once more.
        const next = taken('a', { takenSeq: 12 });
        expect(await links.readBack(AREA, [next], undefined, place)).toEqual(['same']);
        expect([device.taken.length, device.closed.at(-1)]).toEqual([2, ['a']]);
    });

    const listed = (...ids: string[]) => ids.map((linkId) => ({ linkId, nodeId: 'folder' }));
    const made = (id: string, over: object = {}) => ({ id, nodeId: 'folder', ...over });
    const choices = { title: '', password: null, spaceLimit: null, expiresAt: '' };
    const folder = { id: 'folder', workspaceId: AREA } as Parameters<
        ReturnType<typeof createMakersLinks>['createAddLink']
    >[0];

    test('a link there goes with the folder’s list, without those that need it no more', async () => {
        const { device, links } = member();
        device.read.links = listed('live', 'owed', 'over');
        device.made = { links: [made('live')], ended: [made('owed')] };
        await links.createAddLink(folder, choices);
        // The links after the list: one made in between would look as if it were over.
        expect(device.did).toEqual(['list', 'links', 'make over over']);
        expect(device.put).toEqual([{ over: 4, envelope: 'next', workspaceKeyVersion: 2 }]);
        // From then on an older list is refused here.
        expect(device.seen).toBe(5);
    });

    test('with another device first, the link is made again on the newer list', async () => {
        const { device, links } = member();
        device.stale = 2;
        await links.createAddLink(folder, choices);
        expect(device.did.filter((what) => what === 'list')).toHaveLength(3);
        // And not for ever.
        device.stale = 9;
        await expect(links.createAddLink(folder, choices)).rejects.toThrow('Changed.');
    });

    test.each([
        ['made all the same', true],
        ['not made', false],
    ])('a new address without an answer is looked for first: %s', async (_, landed) => {
        const { device, links } = member();
        device.answer = () => {
            const [{ linkId }] = device.makes as [{ linkId: string }];
            if (landed) device.made.links = [made(linkId)];
            throw new TypeError('network');
        };
        const shown = { id: 'old', spaceLimit: '5', expiresAt: '2027-02-01' };
        const choice = { after: 'removed', since: '2027-01-02' };
        const manage = { generation: 3, salt: 's', title: 'sealed' };
        const old = made('old', { ...shown, choice, manage }) as AddLinkView;
        const renewed = links.renewAddLink(AREA, old, { title: '', password: null });
        if (landed) expect(await renewed).toMatchObject({ link: { id: device.makes[0]!.linkId } });
        else await expect(renewed).rejects.toThrow('network');
        // Asked for once: another would leave two.
        const replaces = { ...shown, generation: 3, title: 'sealed', since: '2027-01-02' };
        expect(device.makes).toMatchObject([{ replaces }]);
    });

    test('a manager sees the titles the folder’s list opens, and a maker those of their own', async () => {
        const { device, links } = member();
        const sealed = (title: string) => ({ generation: 1, salt: 's', title });
        const theirs = (id: string, over: object = {}) =>
            made(id, { maker: null, manage: sealed(id), ...over });
        const all = [
            made('mine', { maker: { ...sealed('mine'), record: '' } }),
            theirs('ana'),
            theirs('locked', { hasPassword: true }),
            // Another member's, to somebody who doesn't manage the family.
            made('other', { maker: null }),
            // One's own that a manager gave another password, and then none.
            made('again', { maker: { ...sealed('again'), record: '', recordGeneration: 1 } }),
        ].map((link) => ({ workspaceId: AREA, link: link as AddLinkView }));
        expect(await links.addLinkTitles(all)).toEqual([
            'record: mine',
            'list: ana',
            null,
            null,
            'list: again',
        ]);
        // A list that gives no answer takes only its own links' titles.
        device.list = () => Promise.reject(new TypeError('network'));
        expect(await links.addLinkTitles(all.slice(0, 2))).toEqual(['record: mine', null]);
    });

    test('in My files there is no list', async () => {
        const { device, links } = member();
        await links.createAddLink({ ...folder, workspaceId: 'mine' }, choices);
        expect([device.did, device.put]).toEqual([['make over nothing'], [{}]]);
    });

    test('a list of a later version is neither changed nor taken for an empty one', async () => {
        const { device, links } = member();
        device.list = async () => ({ document: { version: 5, envelope: 'x', envelopeSuite: 2 } });
        device.made.links = [made('ana', { madeById: 'ana', maker: null })];
        await expect(links.createAddLink(folder, choices)).rejects.toThrow('Update HushOS');
        await links.tidyAddLinks(AREA, { gone: async () => () => true });
        expect([device.writes, device.put, device.lost]).toEqual([[], [], []]);
    });

    test('one’s own links come back onto the list, by the password their record is of', async () => {
        const { device, links } = member();
        device.read.links = listed('over');
        const maker = { generation: 3, record: 'record', title: '' };
        device.made.links = [
            made('one', { maker }),
            made('two', { maker: { ...maker, recordGeneration: 2 } }),
            made('ana', { maker: null, madeById: 'ana' }),
        ];
        await links.tidyAddLinks(AREA, {});
        expect(device.writes[0]).toMatchObject({
            over: ['over'],
            own: {
                links: [
                    { linkId: 'one', generation: 3 },
                    { linkId: 'two', generation: 2 },
                ],
            },
        });
        expect(device.put).toEqual([{ version: 4, envelope: 'next', keyVersion: 2 }]);
    });

    test.each(['links', 'ended'])(
        'an answer without its %s takes nothing off the list',
        async (part) => {
            const { device, links } = member();
            device.read.links = listed('live', 'owed');
            const whole = { links: [made('live', { maker: null })], ended: [made('owed')] };
            device.made = { ...whole, [part]: undefined } as never;
            await expect(links.tidyAddLinks(AREA, {})).rejects.toThrow();
            await expect(links.createAddLink(folder, choices)).rejects.toThrow();
            expect([device.writes, device.put]).toEqual([[], []]);
        },
    );

    const missing = { maker: null, madeById: 'ana' };
    test('a link nobody can open is shut by a manager’s device once whoever made it has gone', async () => {
        const { device, links } = member();
        device.read.links = listed('there');
        device.made.links = [
            made('there', missing),
            made('missing', missing),
            made('sams', { maker: null, madeById: 'sam' }),
            made('shut', { ...missing, choice: { after: 'lost', since: '' } }),
        ];
        // Somebody who doesn't manage the family shuts none.
        await links.tidyAddLinks(AREA, {});
        expect(device.lost).toEqual([]);
        await links.tidyAddLinks(AREA, { gone: async () => (userId) => userId === 'ana' });
        // At the version it read, so that one with the link on it since refuses this.
        expect(device.lost).toEqual([['missing', 4]]);
    });

    test('what a write of the list leaves to do is done in the same go, by the list as it is then', async () => {
        const { device, links } = member();
        device.read.links = listed('there', 'over');
        device.made.links = [made('there', missing), made('missing', missing)];
        device.written = () => {
            device.read.links = listed('there');
            device.list = async () => ({
                document: {
                    kind: 'add-links',
                    version: 5,
                    envelope: 'next',
                    envelopeSuite: 1,
                    workspaceKeyVersion: 2,
                },
            });
        };
        await links.tidyAddLinks(AREA, { gone: async () => () => true });
        expect(device.put).toHaveLength(1);
        expect(device.lost).toEqual([['missing', 5]]);
    });

    test('a list that is never done being written isn’t written for ever', async () => {
        const { device, links } = member();
        device.written = () => {};
        device.read.links = listed('over');
        await links.tidyAddLinks(AREA, { gone: async () => () => true });
        expect(device.put).toHaveLength(3);
    });

    test.each([
        ['that opens for nobody', 'unreadable'],
        ['that isn’t there', 'none'],
    ])('by a list %s no link is shut', async (_, state) => {
        const { device, links } = member();
        device.read.state = state;
        device.made.links = [made('missing', missing)];
        await links.tidyAddLinks(AREA, { gone: async () => () => true });
        expect(device.lost).toEqual([]);
    });

    test('nor while the family’s member list gives no answer', async () => {
        const { device, links } = member();
        device.made.links = [made('missing', missing)];
        const gone = () => Promise.reject(new TypeError('network'));
        await expect(links.tidyAddLinks(AREA, { gone })).rejects.toThrow('network');
        expect(device.lost).toEqual([]);
    });

    test('the address of another’s link, and of one’s own under a manager’s password, is the list’s', async () => {
        const { links } = member();
        const maker = { generation: 1, record: 'record', title: '' };
        const urlOf = (ws: string, over: object) =>
            links.addLinkUrl(ws, made('link', over) as unknown as AddLinkView, 'https://hush.test');
        expect(await urlOf(AREA, { maker: null })).toContain('/any');
        expect(await urlOf(AREA, { maker: { ...maker, recordGeneration: 1 } })).toContain('/any');
        expect(await urlOf(AREA, { maker })).toContain('/own');
        expect(await urlOf('mine', { maker })).toContain('/own');
    });
});
