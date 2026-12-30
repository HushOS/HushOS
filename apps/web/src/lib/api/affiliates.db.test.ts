import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { authRepository, db, growthRepository } from '@hushos/db';
import { registered, sha256 } from '../../../../../packages/db/test/accounts';
import {
    closeDatabase,
    resetDatabase,
    setTestAdmin,
} from '../../../../../packages/db/test/helpers';
import { loadApi } from '@/test/api-app';

/*
 * The operator's affiliate routes on real rows: the sums and dates raw SQL hands back meet the
 * response schemas here, and what the record says about who did it is who was signed in.
 */

const DAY = 24 * 60 * 60 * 1000;
let api: Awaited<ReturnType<typeof loadApi>>;
let cookie: string;

beforeAll(async () => {
    await resetDatabase();
    const { user } = await registered();
    await setTestAdmin(user.id);
    await db.$client.query(`update users set name = 'Nia Berg' where id = $1`, [user.id]);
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

test('an operator adds, moves, pays and removes, and the record names them each time', async () => {
    const add = async (name: string, more: object) => {
        const { status, body } = await ask('POST', '', {
            name,
            slug: name,
            code: name,
            commissionBps: 3000,
            ...more,
        });
        expect(status, JSON.stringify(body)).toBe(200);
        return body as { id: string };
    };
    const top = { percentOff: 20, duration: 'forever' };
    const [ada, eva] = [await add('ada', top), await add('eva', top)];
    const ben = await add('ben', { parentId: ada.id, commissionBps: 2000, mayBringIn: true });
    expect(ben).toMatchObject({ parentId: ada.id, level: 2, mayBringIn: true, percentOff: 20 });
    expect((await ask('POST', `/${ben.id}/move`, { parentId: eva.id })).body).toMatchObject({
        parentId: eva.id,
    });

    for (const [orderId, days] of [
        ['order_old', 40],
        ['order_new', 3],
    ] as const) {
        await growthRepository.recordEarning({
            affiliateId: ben.id,
            orderId,
            userId: null,
            currency: 'usd',
            netAmount: 10_000,
        });
        await db.$client.query(
            `update affiliate_earnings set order_paid_at = now() - make_interval(days => $2) where order_id = $1`,
            [orderId, days],
        );
    }
    const list = await ask('GET', '');
    expect(list.status).toBe(200);
    const usd = list.body.affiliates.find((one: { id: string }) => one.id === ben.id).stats.earnings
        .usd;
    expect(usd).toEqual({
        waiting: 2000,
        nextReadyAt: expect.stringMatching(/Z$/),
        ready: 2000,
        paid: 0,
    });
    expect(Math.round((Date.parse(usd.nextReadyAt) - Date.now()) / DAY)).toBe(27);

    const orders = await ask('GET', `/${ben.id}/orders?offset=1`);
    expect(orders).toMatchObject({
        status: 200,
        body: { total: 2, orders: [{ orderId: 'order_old', state: 'ready', amount: 2000 }] },
    });

    const shown = { asOf: list.body.asOf, ready: { usd: 2000 } };
    expect((await ask('POST', `/${ben.id}/paid`, shown)).body).toEqual({ paid: { usd: 2000 } });
    expect((await ask('POST', `/${ben.id}/paid`, shown)).status).toBe(409);
    // A page from before this, which says nothing of what it showed, marks nothing.
    expect((await ask('POST', `/${ben.id}/paid`, {})).status).toBe(400);

    expect((await ask('DELETE', `/${ben.id}`, { stopEarning: true })).body).toEqual({
        removed: 'ended',
    });
    const { status, body } = await ask('GET', `/changes?affiliate=${ben.id}`);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.changes.map((change: { what: string }) => change.what)).toEqual(
        expect.arrayContaining(['paid', 'place', 'added', 'ended', 'earning-ended']),
    );
    for (const change of body.changes)
        expect(change.by).toEqual({ role: 'operator', name: 'Nia Berg' });
    expect((await ask('DELETE', `/${ada.id}`, {})).body).toEqual({ removed: 'ended' });
    expect((await ask('GET', '/changes')).body.total).toBeGreaterThan(body.total);
});
