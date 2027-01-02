import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { affiliateInvitationsRepository, authRepository, db, growthRepository } from '@hushos/db';
import { registered, sha256 } from '../../../../../packages/db/test/accounts';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { loadApi } from '@/test/api-app';

/*
 * An affiliate's own page through the real API, on real rows: who is let in, and that nothing but
 * the four things it names can be changed there, by nobody but the one directly above.
 */

let api: Awaited<ReturnType<typeof loadApi>>;
beforeEach(async () => {
    await resetDatabase();
    api = await loadApi();
});
afterAll(closeDatabase);

/* Somebody signed in, and how they ask. */
async function person() {
    const { user } = await registered();
    const token = randomBytes(32).toString('base64url');
    await authRepository.createSession({
        userId: user.id,
        credentialVersion: 1,
        tokenHash: sha256(token),
        previousTokenHash: null,
        expiresAt: new Date(Date.now() + 60_000),
    });
    const ask = async (method: string, path = '', body?: unknown) => {
        const response = await api.handle(
            new Request(
                `${process.env.APP_ORIGIN}/api/billing${path.startsWith('/affiliate') ? path : `/my-affiliate${path}`}`,
                {
                    method,
                    headers: {
                        cookie: `hushos-session=${token}`,
                        origin: process.env.APP_ORIGIN!,
                        ...(body ? { 'content-type': 'application/json' } : {}),
                    },
                    body: body ? JSON.stringify(body) : undefined,
                },
            ),
        );
        return { status: response.status, body: await response.json() };
    };
    return { userId: user.id, email: user.email, ask };
}
type Person = Awaited<ReturnType<typeof person>>;
const place = (name: string, commissionBps: number, one: Person, parentId: string | null = null) =>
    growthRepository.createAffiliate({
        name,
        slug: name.toLowerCase(),
        code: name,
        percentOff: 20,
        duration: 'forever',
        durationMonths: null,
        commissionBps,
        userId: one.userId,
        notes: `Met ${name} in Oslo`,
        providerDiscountId: null,
        parentId,
        mayBringIn: commissionBps > 1500,
    });
async function three() {
    const [ada, ben, cleo] = [await person(), await person(), await person()];
    const top = await place('Ada', 3000, ada);
    const second = await place('Ben', 2000, ben, top.id);
    const third = await place('Cleo', 1500, cleo, second.id);
    return { ada, ben, cleo, ids: { ada: top.id, ben: second.id, cleo: third.id } };
}
const row = async (id: string) => (await growthRepository.getAffiliate(id))!;

test('nobody without a place gets anything there, whatever they ask for', async () => {
    const { ids } = await three();
    const other = await person();
    expect(await other.ask('GET', '/here')).toEqual({ status: 200, body: { affiliate: false } });
    expect(await other.ask('GET')).toMatchObject({ status: 404 });
    const before = await row(ids.ben);
    for (const id of [ids.ben, '00000000-0000-4000-8000-000000000000'])
        for (const answer of [
            await other.ask('PATCH', `/people/${id}`, { commissionBps: 100 }),
            await other.ask('DELETE', `/people/${id}`, {}),
        ])
            expect(answer).toMatchObject({
                status: 404,
                body: { message: 'They’re not there any more.' },
            });
    expect(await row(ids.ben)).toEqual(before);
});

test('everybody sees who is below them and nobody beside or above, and no address or note', async () => {
    const { ada, ben, cleo } = await three();
    const seen = async (one: Person) => {
        const { status, body } = await one.ask('GET');
        expect(status).toBe(200);
        expect(JSON.stringify(body)).not.toMatch(/hushos\.test|Oslo/);
        const [mine] = body.places;
        return [mine.name, mine.addedBy, mine.people.map((other: { name: string }) => other.name)];
    };
    expect(await seen(ada)).toEqual(['Ada', null, ['Ben', 'Cleo']]);
    expect(await seen(ben)).toEqual(['Ben', 'Ada', ['Cleo']]);
    expect(await seen(cleo)).toEqual(['Cleo', 'Ben', []]);
    expect(await cleo.ask('GET', '/here')).toEqual({ status: 200, body: { affiliate: true } });
});

test('the one directly above changes four things and no others, and nobody marks anything as paid', async () => {
    const { ada, ben, ids } = await three();
    await growthRepository.recordEarning({
        affiliateId: ids.ben,
        orderId: 'order_1',
        userId: null,
        currency: 'usd',
        netAmount: 1000,
    });
    const before = await row(ids.ben);
    const change = await ada.ask('PATCH', `/people/${ids.ben}`, {
        commissionBps: 1800,
        mayBringIn: false,
        // An operator's, each of them.
        name: 'Somebody',
        slug: 'somebody',
        percentOff: 90,
        notes: 'mine',
        userEmail: ada.email,
        parentId: null,
        paid: true,
    });
    expect(change).toEqual({ status: 200, body: { success: true } });
    expect(await row(ids.ben)).toEqual({
        ...before,
        commissionBps: 1800,
        mayBringIn: false,
        updatedAt: expect.any(Date),
    });
    // Not two below, and not the one above.
    expect((await ada.ask('PATCH', `/people/${ids.cleo}`, { active: false })).status).toBe(404);
    expect(await ben.ask('DELETE', `/people/${ids.ada}`, {})).toMatchObject({ status: 404 });
    const removal = await ada.ask('DELETE', `/people/${ids.ben}`, { stopEarning: true });
    expect(removal).toEqual({ status: 200, body: { success: true } });
    expect(await row(ids.ben)).toMatchObject({
        endedAt: expect.any(Date),
        // They go on earning on people they brought: only an operator ends that.
        earningEndedAt: null,
    });
    const { rows } = await db.$client.query('select paid_at from affiliate_earnings');
    expect(rows).toEqual([{ paid_at: null }, { paid_at: null }]);
    expect((await ada.ask('POST', `/people/${ids.ben}/paid`, {})).status).toBe(404);
});

/* An open invitation of Ada's to an address, and its link's token. */
async function invitation(from: Person, affiliateId: string, email: string) {
    const token = randomBytes(32).toString('base64url');
    const { invitation } = await affiliateInvitationsRepository.createInvitation({
        affiliateId,
        userId: from.userId,
        normalizedEmail: email.toLowerCase(),
        code: `NEW${randomBytes(4).toString('hex')}`,
        commissionBps: 1200,
        mayBringIn: false,
        tokenHash: sha256(token),
    });
    return { id: invitation.id, token };
}
const open = async () =>
    (await affiliateInvitationsRepository.everyInvitation()).map(({ id }) => id).sort();

test('an invitation is for its address: another account reads nothing in it and gets no place', async () => {
    const { ada, ben, ids } = await three();
    const [maya, other] = [await person(), await person()];
    const { token } = await invitation(ada, ids.ada, maya.email);
    const opened = await maya.ask('POST', '/affiliate-invite/open', { token });
    expect(opened).toMatchObject({ status: 200, body: { state: 'open', from: 'Ada' } });
    const yes = { token, name: 'Maya', shown: opened.body.terms };
    for (const one of [other, ben]) {
        expect(await one.ask('POST', '/affiliate-invite/open', { token })).toEqual({
            status: 200,
            body: { state: 'other-address' },
        });
        expect((await one.ask('POST', '/affiliate-invite/accept', yes)).status).toBe(409);
    }
    expect((await maya.ask('GET')).status).toBe(404);
    expect((await maya.ask('POST', '/affiliate-invite/accept', yes)).status).toBe(200);
    expect((await maya.ask('GET')).body.places).toMatchObject([{ name: 'Maya', addedBy: 'Ada' }]);
});

test('an invitation is taken back by whoever sent it or an operator, and by nobody else', async () => {
    const { ada, ben, ids } = await three();
    const operator = await person();
    await db.$client.query(`update users set role = 'admin' where id = $1`, [operator.userId]);
    const [first, second] = [
        await invitation(ada, ids.ada, 'one@hushos.test'),
        await invitation(ada, ids.ada, 'two@hushos.test'),
    ];
    const both = [first.id, second.id].sort();
    const own = (one: Person, id: string) => one.ask('DELETE', `/invitations/${id}`, {});
    const any = (one: Person, id: string) => one.ask('DELETE', `/affiliates/invitations/${id}`, {});
    expect((await own(ben, first.id)).status).toBe(404);
    // Being an operator gives nothing on an affiliate's own page, and being above nothing on theirs.
    expect((await own(operator, first.id)).status).toBe(404);
    expect((await any(ada, first.id)).status).toBe(404);
    expect(await open()).toEqual(both);
    expect((await own(ada, first.id)).status).toBe(200);
    expect(await open()).toEqual([second.id]);
    expect((await any(operator, second.id)).status).toBe(200);
    expect(await open()).toEqual([]);
});
