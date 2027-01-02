import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMakersLinks, openAddPage } from './add-links-client';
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
import { markUnsent } from './write-gate';

/*
 * A visitor's page as it talks to the server: what it sends before the address and password have
 * opened it, and how a visit longer than its ticket goes on. Then the maker's client, when an answer
 * is lost or the server has something else by now. What they seal is tested in @hushos/crypto
 * (session.add-links.test.ts).
 */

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
        takeIn: async (_ws: string, asked: TakeInInput[]) => {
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
