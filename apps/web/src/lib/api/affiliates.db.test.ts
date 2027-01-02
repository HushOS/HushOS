import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { authRepository, db, growthRepository } from '@hushos/db';
import { affiliateEarnings, affiliates } from '@hushos/db/schema';
import { registered, sha256 } from '../../../../../packages/db/test/accounts';
import {
    closeDatabase,
    resetDatabase,
    setTestAdmin,
} from '../../../../../packages/db/test/helpers';
import { loadApi } from '@/test/api-app';

/*
 * A payout through the real API, on real rows: what the operator's list says is what marking it
 * takes, once, and the record says who was signed in.
 */

const DAY = 24 * 60 * 60 * 1000;
let api: Awaited<ReturnType<typeof loadApi>>;
let cookie: string;

beforeAll(async () => {
    await resetDatabase();
    const { user } = await registered();
    await setTestAdmin(user.id);
    await db.$client.query(`update users set name = 'Olga Berg' where id = $1`, [user.id]);
    const token = randomBytes(32).toString('base64url');
    await authRepository.createSession({
        userId: user.id,
        credentialVersion: 1,
        tokenHash: sha256(token),
        previousTokenHash: null,
        expiresAt: new Date(Date.now() + DAY),
    });
    cookie = `hushos-session=${token}`;
    api = await loadApi();
});
afterAll(closeDatabase);

async function ask(method: string, path: string, body?: unknown) {
    const response = await api.handle(
        new Request(`${process.env.APP_ORIGIN}/api/billing/affiliates${path}`, {
            method,
            headers: {
                cookie,
                origin: process.env.APP_ORIGIN!,
                ...(body ? { 'content-type': 'application/json' } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
        }),
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
}

test('what the list says is ready is marked as paid once, and the record names who did it', async () => {
    const [nia] = await db
        .insert(affiliates)
        .values({
            name: 'Nia',
            slug: 'nia',
            code: 'NIA',
            percentOff: 20,
            duration: 'forever',
            commissionBps: 2000,
        })
        .returning();
    await growthRepository.recordEarning({
        affiliateId: nia!.id,
        orderId: 'order_1',
        userId: null,
        currency: 'usd',
        netAmount: 10_000,
    });
    await db.update(affiliateEarnings).set({ orderPaidAt: new Date(Date.now() - 31 * DAY) });
    const list = await ask('GET', '');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const [{ readyDigest: digest, stats }] = list.body.affiliates;
    const shown = { asOf: list.body.asOf, ready: { usd: stats.earnings.usd.ready }, digest };
    const paid = () => ask('POST', `/${nia!.id}/paid`, shown);
    expect(await paid()).toEqual({ status: 200, body: { paid: { usd: 2000 } } });
    expect((await paid()).status).toBe(409);
    expect((await ask('GET', '/changes')).body).toMatchObject({
        total: 1,
        changes: [{ what: 'paid', by: { role: 'operator', name: 'Olga Berg' } }],
    });
    // Refunded since: it is on their page below zero, with the order it is from, and can't be paid.
    await growthRepository.withdrawEarning('order_1');
    const later = await ask('GET', '');
    const [{ stats: owes, readyDigest }] = later.body.affiliates;
    expect(owes).toMatchObject({ orders: 0, earnings: { usd: { ready: -2000, paid: 2000 } } });
    expect((await ask('GET', `/${nia!.id}/orders`)).body).toMatchObject({
        orders: [{ orderId: 'order_1', due: -2000, state: 'paid', refunded: 'whole' }],
    });
    const minus = { asOf: later.body.asOf, ready: {}, digest: readyDigest };
    expect((await ask('POST', `/${nia!.id}/paid`, minus)).status).toBe(409);
});
