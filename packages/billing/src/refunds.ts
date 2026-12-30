import { billingRepository, orderRefundsRepository } from '@hushos/db';
import { log, sanitizeFailure } from '@hushos/logging';
import type { models } from '@polar-sh/sdk/2026-10';
import { billingEnabled, polar, statusOf, withPolarDeadline } from './provider';

/*
 * Reads from Polar what went back of orders, for the commissions on them (`affiliate_order_refunds`,
 * affiliate-due.ts in packages/db). Polar's refund events only say which order to read again, and come
 * twice, late, out of order or never; the daily reading of every refund and every dispute is enough by
 * itself. Both keep the whole of what Polar lists of an order, or nothing: a list that broke off, was
 * refused or is too long says nothing about any order, since the rest of an order's refunds may be in
 * the part that is missing.
 */

const PAGE = 100;
/* 50,000 refunds. More than that, or this long, and the reading is given up, and said. */
const LIMITS = { pages: 500, ms: 10 * 60_000 };
/* Between two pages: checkouts share Polar's 500 requests a minute with this. */
const PAUSE_MS = 250;
/* A delivery is answered within 10 seconds, or Polar takes it as failed. */
const DELIVERY_MS = 4_000;

class TooLongError extends Error {
    constructor() {
        super('Polar’s list is longer than one reading takes.');
        this.name = 'TooLongError';
    }
}

type Page<T> = { items: T[]; pagination: { max_page: number } };

/* Every page, or an error. */
async function everyPage<T>(
    list: (page: number) => Promise<Page<T>>,
    { signal, limits = LIMITS }: { signal?: AbortSignal; limits?: typeof LIMITS } = {},
) {
    const until = Date.now() + limits.ms;
    const items: T[] = [];
    for (let page = 1; ; page++) {
        signal?.throwIfAborted();
        const answer = await list(page);
        items.push(...answer.items);
        if (page >= answer.pagination.max_page) return items;
        if (page >= limits.pages || Date.now() > until) throw new TooLongError();
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
}

/* Of each order what succeeded, by currency; an empty sum where none has, or none any more. */
function refundedByOrder(refunds: models.Refund[]) {
    const orders = new Map<string, Record<string, number>>();
    const unreadable: string[] = [];
    for (const { id, order_id: order, currency, amount, status } of refunds) {
        if (!order || !currency || !Number.isSafeInteger(amount) || amount < 0) {
            unreadable.push(id);
            continue;
        }
        const sums = orders.get(order) ?? {};
        if (status === 'succeeded') sums[currency] = (sums[currency] ?? 0) + amount;
        orders.set(order, sums);
    }
    return { orders, unreadable };
}

async function keepRefunds(refunds: models.Refund[], read: billingRepository.ReadingStamp) {
    const { orders, unreadable } = refundedByOrder(refunds);
    await orderRefundsRepository.noteRefunds(orders, read);
    return { orders: orders.size, unreadable };
}

/* Refunds that nothing can be taken off for: said at every daily reading for as long as they are there. */
async function sayLeftOut(unreadable: string[]) {
    if (unreadable.length)
        log.error({
            message: 'Refunds without an order or a whole amount were left out of commissions',
            billing: { refunds: unreadable.slice(0, 20), count: unreadable.length },
        });
    const strange = await orderRefundsRepository.ordersRefundedInAnotherCurrency();
    if (strange.length)
        log.error({
            message:
                'Orders were refunded in another currency than they were paid in: nothing was taken off their commissions',
            billing: { orders: strange.slice(0, 20), count: strange.length },
        });
}

/*
 * A refund event: its order's refunds are read again. When Polar doesn't answer, the delivery is
 * taken all the same, and the daily reading finds what it said: ten deliveries refused in a row, and
 * Polar would send none of any kind.
 */
export async function noteRefundEvent(event: { type: string; data: unknown }) {
    const data = event.data as { id?: unknown; order_id?: unknown };
    const order = event.type.startsWith('refund.') ? data.order_id : data.id;
    if (typeof order !== 'string' || !order) return;
    // Before the first call: what a later reading found is never replaced by this one.
    const read = await billingRepository.readingStamp();
    let refunds: models.Refund[];
    try {
        refunds = await withPolarDeadline(DELIVERY_MS, () =>
            everyPage((page) => polar().refunds.list({ order_id: order, page, limit: PAGE }), {
                limits: { pages: 10, ms: DELIVERY_MS },
            }),
        );
    } catch (error) {
        log.warn({
            message: 'An order’s refunds couldn’t be read; the daily reading does it',
            billing: { order },
            failure: sanitizeFailure(error),
        });
        return;
    }
    await keepRefunds(
        refunds.filter((refund) => refund.order_id === order),
        read,
    );
}

const OPEN = new Set(['needs_response', 'under_review']);
/* Prevented is a refund, and an early warning is no dispute yet. */
const TAKES_NOTHING = new Set(['won', 'prevented', 'early_warning']);

/* Of each order the worst of its disputes; one with a status HushOS doesn't know stays as it is. */
function disputesByOrder(disputes: models.Dispute[]) {
    const orders = new Map<string, 'open' | 'lost' | null>();
    const unknown = new Set<string>();
    for (const { order_id: order, status } of disputes) {
        if (status === 'lost') orders.set(order, 'lost');
        else if (OPEN.has(status)) orders.set(order, orders.get(order) ?? 'open');
        else if (!TAKES_NOTHING.has(status)) unknown.add(order);
        else if (!orders.has(order)) orders.set(order, null);
    }
    for (const order of unknown) if (orders.get(order) !== 'lost') orders.delete(order);
    return { orders, unknown: [...unknown] };
}

async function keepDisputes(disputes: models.Dispute[], read: billingRepository.ReadingStamp) {
    const { orders, unknown } = disputesByOrder(disputes);
    if (unknown.length)
        log.error({
            message:
                'Disputes have a status HushOS doesn’t know: their commissions stay as they are',
            billing: { orders: unknown.slice(0, 20), count: unknown.length },
        });
    await orderRefundsRepository.noteDisputes(orders, read);
    return orders.size;
}

/*
 * The daily reading: every refund and every dispute there is, the oldest first and whatever their
 * status, so that one made or changed meanwhile moves no other onto a page already read. The two are
 * apart: a token that may read only one of them still reads that. `refused` and `too-long` are said in
 * the log and not tried again before the next day; anything else is thrown, once both had their turn.
 */
export async function readRefunds(
    signal?: AbortSignal,
    limits = LIMITS,
): Promise<{ refunds: Reading; disputes: Reading }> {
    if (!billingEnabled()) return { refunds: 0, disputes: 0 };
    const query = (page: number) => ({ page, limit: PAGE, sorting: ['created_at' as const] });
    const failures: unknown[] = [];
    async function reading<T>(
        of: 'refunds' | 'disputes',
        list: (page: number) => Promise<Page<T>>,
        keep: (all: T[], read: billingRepository.ReadingStamp) => Promise<number>,
    ): Promise<Reading> {
        try {
            const read = await billingRepository.readingStamp();
            return await keep(await everyPage(list, { signal, limits }), read);
        } catch (error) {
            const refused = statusOf(error) === 403;
            if (!refused && !(error instanceof TooLongError)) {
                failures.push(error);
                return 'failed';
            }
            log.error({
                message: refused
                    ? `Commissions don’t follow ${of} at Polar: the access token needs the ${of}:read scope`
                    : `Commissions don’t follow ${of} at Polar any more: there are more than one daily reading takes`,
            });
            return refused ? 'refused' : 'too-long';
        }
    }
    const refunds = await reading(
        'refunds',
        (page) => polar().refunds.list(query(page)),
        async (all, read) => {
            const { orders, unreadable } = await keepRefunds(all, read);
            await sayLeftOut(unreadable);
            return orders;
        },
    );
    const disputes = await reading(
        'disputes',
        (page) => polar().disputes.list(query(page)),
        keepDisputes,
    );
    if (failures.length) throw failures[0];
    return { refunds, disputes };
}
/* How many orders it kept something of, or why none. */
export type Reading = number | 'refused' | 'too-long' | 'failed';
