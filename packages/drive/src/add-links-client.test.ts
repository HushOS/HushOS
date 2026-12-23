import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openAddPage } from './add-links-client';
import { DriveApiError, type AddPageApi, type PartUrls, type SendFileInput } from './api';
import type { Rpc } from './client';

/*
 * A visitor's page as it talks to the server: what it sends before the address and password have
 * opened it, and how a visit longer than its ticket, or a lost answer, goes on. What it seals is
 * tested in @hushos/crypto (session.add-links.test.ts).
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
    const lose = { begin: false };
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
            const visit = ticket ? tickets.get(ticket)!.visit : ++visits;
            const [name, until] = [`ticket-${tickets.size + 1}`, Date.now() + 30 * MINUTE];
            tickets.set(name, { visit, until });
            return { ticket: name, endsAt: new Date(until).toISOString() };
        },
        begin: async (_token: string, { ticket, id }: SendFileInput) => {
            const key = `${good(ticket)}:${id}`;
            asked.push('begin');
            if (began.has(key) || id === 'taken') throw refused(409, 'conflict');
            began.add(key);
            if (lose.begin) {
                lose.begin = false;
                throw new TypeError('network');
            }
            return parts;
        },
        partUrls: async (_token: string, id: string, { ticket }: { ticket: string }) => {
            if (!began.has(`${good(ticket)}:${id}`)) throw refused(404, 'not-found');
            asked.push('parts');
            return parts;
        },
    } as unknown as AddPageApi;
    return { api, asked, lose };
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
    vi.setSystemTime(START + 29.5 * MINUTE);
    asked.length = 0;
    await Promise.all([page.partUrls('a', 1, 1), page.begin(file('b')), page.begin(file('c'))]);
    expect(asked.filter((what) => what === 'visit')).toHaveLength(1);
    // Its first file is still its own two tickets later.
    vi.setSystemTime(START + 59.5 * MINUTE);
    await page.partUrls('a', 1, 1);
});

test('a begin whose answer was lost goes on when asked again, and an id that isn’t its own does not', async () => {
    const { api, lose } = server();
    const page = await openAddPage(opens, api, address);
    lose.begin = true;
    await expect(page.begin(file('a'))).rejects.toThrow('network');
    expect(await page.begin(file('a'))).toBe(parts);
    await expect(page.begin(file('taken'))).rejects.toMatchObject({ code: 'conflict' });
});
