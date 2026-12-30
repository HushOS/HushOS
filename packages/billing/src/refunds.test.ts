import { PolarClientError } from '@polar-sh/sdk';
import type * as PolarSdk from '@polar-sh/sdk/2026-10';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * What HushOS keeps of refunds and disputes at Polar. Commissions are paid by it, so a list that broke
 * off, was refused or is too long may never read as "nothing went back".
 */
const SECRET = Buffer.from('0123456789abcdef0123456789abcdef');
process.env.APP_ORIGIN = 'http://localhost:5173';
process.env.BILLING_PROVIDER = 'polar';
process.env.POLAR_ENVIRONMENT = 'sandbox';
process.env.POLAR_ACCESS_TOKEN = 'polar_oat_test';
process.env.POLAR_WEBHOOK_SECRET = `whsec_${SECRET.toString('base64')}`;

type Refund = {
    id: string;
    order_id: string | null;
    amount: number;
    currency: string;
    status: string;
};
type Dispute = { order_id: string; status: string };
const polar = {
    refunds: [] as Refund[],
    disputes: [] as Dispute[],
    /* What Polar answers instead of this page of that list. */
    breaks: null as null | { list: 'refunds' | 'disputes'; page: number; error: Error },
    asked: [] as unknown[],
    /* What an order came to, by its id. */
    orders: {} as Record<string, { currency: string; net_amount: number }>,
};
vi.mock('@polar-sh/sdk/2026-10', async (importOriginal) => {
    const real = await importOriginal<typeof PolarSdk>();
    const listOf = (name: 'refunds' | 'disputes') => ({
        async list(query: { order_id?: string; page: number; limit: number }) {
            polar.asked.push({ name, ...query });
            if (polar.breaks?.list === name && polar.breaks.page === query.page)
                throw polar.breaks.error;
            const all = (polar[name] as { order_id: string | null }[]).filter(
                (one) => !query.order_id || one.order_id === query.order_id,
            );
            return {
                items: all.slice((query.page - 1) * query.limit, query.page * query.limit),
                pagination: { max_page: Math.ceil(all.length / query.limit) },
            };
        },
    });
    return {
        ...real,
        createPolar: () => ({
            refunds: listOf('refunds'),
            disputes: listOf('disputes'),
            orders: {
                async get(id: string) {
                    if (!polar.orders[id]) throw new Error('No answer.');
                    return polar.orders[id];
                },
            },
        }),
    };
});

const { closeDatabase, resetDatabase } = await import('../../db/test/helpers');
const { db, orderRefundsRepository } = await import('@hushos/db');
const { log } = await import('@hushos/logging');
const { readRefunds } = await import('./refunds');
const { handleWebhook } = await import('./server');

const said = vi.spyOn(log, 'error').mockImplementation(() => undefined);
beforeEach(async () => {
    await resetDatabase();
    Object.assign(polar, { refunds: [], disputes: [], breaks: null, asked: [], orders: {} });
    said.mockClear();
});
afterAll(closeDatabase);

let made = 0;
const refund = (order: string | null, amount: number, more: Partial<Refund> = {}) => {
    made += 1;
    polar.refunds.push({
        id: `refund_${made}`,
        order_id: order,
        amount,
        currency: 'usd',
        status: 'succeeded',
        ...more,
    });
};
const kept = async () => {
    const { rows } = await db.$client.query(
        'select order_id, refunded, dispute from affiliate_order_refunds order by order_id',
    );
    return Object.fromEntries(rows.map((row) => [row.order_id, row.dispute ?? row.refunded]));
};
const words = () =>
    said.mock.calls.map(([line]) => (line as unknown as { message: string }).message);

describe('the daily reading', () => {
    test('adds up what succeeded of each order over every page', async () => {
        refund('two', 300);
        for (let i = 0; i < 100; i++) refund('other', 1);
        // On the second page.
        refund('two', 200);
        refund('two', 50, { status: 'pending' });
        refund('failed', 400, { status: 'failed' });
        expect(await readRefunds()).toEqual({ refunds: 3, disputes: 0 });
        expect(await kept()).toEqual({ two: { usd: 500 }, other: { usd: 100 }, failed: {} });
        // No status is asked for: one that changes would move the others between pages.
        expect(polar.asked[0]).toEqual({
            name: 'refunds',
            page: 1,
            limit: 100,
            sorting: ['created_at'],
        });
    });

    test('that broke off, or is longer than it may be, leaves every order as it was', async () => {
        for (let i = 0; i < 150; i++) refund('order', 1);
        await readRefunds();
        polar.disputes = [{ order_id: 'disputed', status: 'needs_response' }];
        polar.breaks = { list: 'refunds', page: 2, error: new Error('The request timed out.') };
        await expect(readRefunds()).rejects.toThrow('timed out');
        // The disputes had their turn.
        expect(await kept()).toEqual({ order: { usd: 150 }, disputed: 'open' });
        polar.breaks = null;
        said.mockClear();
        const result = await readRefunds(undefined, { pages: 1, ms: 60_000 });
        expect(result).toEqual({ refunds: 'too-long', disputes: 1 });
        expect(await kept()).toMatchObject({ order: { usd: 150 } });
        expect(words()).toEqual([expect.stringContaining('more than one daily reading takes')]);
    });

    test('without the right to one list keeps the other, and names the missing right', async () => {
        refund('order', 300);
        const missing = new PolarClientError(403, { error: 'insufficient_scope' });
        polar.breaks = { list: 'disputes', page: 1, error: missing };
        expect(await readRefunds()).toEqual({ refunds: 1, disputes: 'refused' });
        expect(await kept()).toEqual({ order: { usd: 300 } });
        expect(words()).toEqual([expect.stringContaining('disputes:read')]);
    });

    test('leaves an order as it was whose refunds can’t all be read, and says so each day', async () => {
        refund('order', 300);
        refund('good', 300);
        await readRefunds();
        // One that nobody can add up, among others, and one of no order at all.
        refund('order', 0.5);
        refund('order', 100);
        refund(null, 300);
        refund('good', 100);
        for (let day = 1; day <= 2; day++) {
            expect(await readRefunds()).toMatchObject({ refunds: 1 });
            expect(await kept()).toEqual({ order: { usd: 300 }, good: { usd: 400 } });
            expect(words()).toHaveLength(day);
        }
    });

    test('counts a refund once that comes on two pages', async () => {
        refund('order', 300);
        for (let i = 0; i < 99; i++) refund('other', 1);
        // One made while the first page was read has moved the last of it onto the second.
        polar.refunds.push(polar.refunds[0]!);
        await readRefunds();
        expect(await kept()).toMatchObject({ order: { usd: 300 } });
    });

    test('keeps how a dispute stands: the worst of an order’s, and nothing of a won one', async () => {
        await orderRefundsRepository.noteDisputes(
            new Map([
                ['won', 'open'],
                ['new-status', 'open'],
            ]),
            '0' as never,
        );
        polar.disputes = [
            { order_id: 'won', status: 'won' },
            { order_id: 'warned', status: 'early_warning' },
            { order_id: 'again', status: 'won' },
            { order_id: 'again', status: 'under_review' },
            { order_id: 'lost', status: 'lost' },
            { order_id: 'lost', status: 'needs_response' },
            { order_id: 'new-status', status: 'escalated' },
        ];
        await readRefunds();
        expect(await kept()).toEqual({
            won: {},
            warned: {},
            again: 'open',
            lost: 'lost',
            'new-status': 'open',
        });
    });
});

test('an order paid by hand is told of once when it is refunded whole, by what Polar says it came to', async () => {
    await db.$client.query(
        `insert into affiliate_withdrawn_orders (order_id, reason)
         select unnest($1::text[]), 'by-hand'`,
        [['a_unread', 'half', 'lost', 'whole', 'untouched']],
    );
    refund('a_unread', 1000);
    refund('half', 500);
    refund('whole', 1000);
    refund('of-nobody', 1000);
    polar.disputes = [{ order_id: 'lost', status: 'lost' }];
    for (const order of ['half', 'whole'])
        polar.orders[order] = { currency: 'usd', net_amount: 1000 };
    for (let day = 0; day < 2; day++) await expect(readRefunds()).rejects.toThrow('No answer');
    const told = said.mock.calls.map(
        ([line]) => (line as unknown as { billing: { order: string } }).billing.order,
    );
    expect(told).toEqual(['lost', 'whole']);
});

async function delivered(type: string, data: object) {
    const payload = JSON.stringify({ type, timestamp: new Date().toISOString(), data });
    const id = `msg_${(made += 1)}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey(
        'raw',
        SECRET,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const bytes = new TextEncoder().encode(`${id}.${timestamp}.${payload}`);
    const signature = Buffer.from(await crypto.subtle.sign('HMAC', key, bytes)).toString('base64');
    const response = await handleWebhook(
        new Request('http://localhost/api/billing/webhook', {
            method: 'POST',
            headers: {
                'webhook-id': id,
                'webhook-timestamp': timestamp,
                'webhook-signature': `v1,${signature}`,
            },
            body: payload,
        }),
    );
    return response.status;
}

describe('a delivery', () => {
    test('has its order read again: what Polar lists counts, not what the delivery says', async () => {
        refund('order', 300);
        refund('order', 200, { status: 'failed' });
        refund('other', 900);
        expect(await delivered('order.refunded', { id: 'order', refunded_amount: 500 })).toBe(200);
        expect(await kept()).toEqual({ order: { usd: 300 } });
        polar.refunds[0]!.status = 'failed';
        const update = { id: 'refund', order_id: 'order', status: 'failed' };
        expect(await delivered('refund.updated', update)).toBe(200);
        expect(await kept()).toEqual({ order: {} });
    });

    test('is taken when Polar doesn’t answer, and nothing changes', async () => {
        refund('order', 300);
        await delivered('order.refunded', { id: 'order' });
        polar.breaks = { list: 'refunds', page: 1, error: new Error('The request timed out.') };
        expect(await delivered('order.refunded', { id: 'order' })).toBe(200);
        // Polar's list can be behind its own delivery.
        polar.breaks = null;
        polar.refunds = [];
        expect(await delivered('order.refunded', { id: 'order' })).toBe(200);
        expect(await kept()).toEqual({ order: { usd: 300 } });
    });
});
