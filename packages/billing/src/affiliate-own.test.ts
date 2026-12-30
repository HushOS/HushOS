import { afterAll, beforeEach, expect, test } from 'vitest';
import type { AffiliatePersonPatch } from './api';

/*
 * An affiliate's own page and what they change there, against the test database and without a
 * provider: what is shown of whom, how often, and what a refusal says.
 */
process.env.APP_ORIGIN = 'http://localhost:5173';
process.env.BILLING_PROVIDER = '';

const { closeDatabase, createTestAccount, resetDatabase } = await import('../../db/test/helpers');
const { authRepository, growthRepository } = await import('@hushos/db');
const { registered, signedIn } = await import('../../db/test/accounts');
const { changePerson, ownAffiliate, removePerson } = await import('./affiliate-own');
const growth = await import('./growth');

beforeEach(resetDatabase);
afterAll(closeDatabase);

async function affiliate(name: string, commissionBps: number, parentId: string | null = null) {
    const account = await createTestAccount();
    const { id } = await growth.createAffiliate(
        {
            name,
            slug: name.toLowerCase(),
            code: name,
            percentOff: 20,
            duration: 'forever',
            commissionBps,
            userEmail: account.email,
            notes: `Met ${name} in Oslo`,
            parentId,
            mayBringIn: commissionBps > 1500,
        },
        { role: 'operator', userId: null },
    );
    return { id, ...account };
}
async function three() {
    const ada = await affiliate('Ada', 3000);
    const ben = await affiliate('Ben', 2000, ada.id);
    const cleo = await affiliate('Cleo', 1500, ben.id);
    return { ada, ben, cleo };
}
const refusal = (change: Promise<unknown>) =>
    change.then(
        () => 'done',
        (error: { status?: number; message: string }) => [error.status, error.message],
    );

test('the page says of those below only what their one above may know', async () => {
    const { ada, ben, cleo } = await three();
    await growthRepository.recordEarning({
        affiliateId: cleo.id,
        orderId: 'order_1',
        userId: null,
        currency: 'usd',
        netAmount: 1000,
    });
    const none = { brought: 0, orders: 0, earned: {} };
    const every = <T>(value: T) => ({ week: value, month: value, all: value });
    const one = every({ brought: 0, orders: 1, earned: { usd: 100 } });
    const page = await ownAffiliate(ada.userId);
    expect(page.places).toStrictEqual([
        {
            id: ada.id,
            name: 'Ada',
            code: 'ADA',
            url: 'http://localhost:5173/go/ada',
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            hasDiscount: false,
            commissionBps: 3000,
            state: 'working',
            mayBringIn: true,
            canAdd: true,
            addedBy: null,
            earnings: {
                usd: { waiting: 100, nextReadyAt: expect.any(String), ready: 0, paid: 0 },
            },
            own: every(none),
            elsewhere: null,
            total: one,
            people: [
                {
                    id: ben.id,
                    parentId: ada.id,
                    name: 'Ben',
                    code: 'BEN',
                    url: 'http://localhost:5173/go/ben',
                    commissionBps: 2000,
                    keepBps: 1000,
                    mayBringIn: true,
                    state: 'working',
                    canChange: true,
                    figures: every(none),
                },
                {
                    id: cleo.id,
                    parentId: ben.id,
                    name: 'Cleo',
                    code: 'CLEO',
                    url: 'http://localhost:5173/go/cleo',
                    commissionBps: 1500,
                    // Of what Cleo sells Ada keeps what she has over Ben, not over Cleo.
                    keepBps: 1000,
                    mayBringIn: false,
                    state: 'working',
                    canChange: false,
                    figures: one,
                },
            ],
        },
    ]);
    // Nothing of it for anybody else.
    expect((await ownAffiliate((await createTestAccount()).userId)).places).toEqual([]);

    // Ada paused: she looks, and changes nothing; those below are held.
    await growth.updateAffiliate(ada.id, { active: false });
    const [paused] = (await ownAffiliate(ada.userId)).places;
    expect([paused!.state, paused!.canAdd]).toEqual(['paused', false]);
    expect(paused!.people.map(({ state, canChange }) => [state, canChange])).toEqual([
        ['held', false],
        ['held', false],
    ]);
});

test('a change takes only what the one above decides, and leaves the rest as it was', async () => {
    const { ada, ben } = await three();
    const other = await createTestAccount();
    const sent = {
        commissionBps: 1800,
        code: 'benny',
        name: 'Benny',
        slug: 'benny',
        percentOff: 90,
        notes: 'mine',
        userEmail: other.email,
        parentId: null,
    } as AffiliatePersonPatch;
    await changePerson(ada.userId, ben.id, sent);
    expect(await growthRepository.getAffiliate(ben.id)).toMatchObject({
        commissionBps: 1800,
        code: 'BENNY',
        name: 'Ben',
        slug: 'ben',
        percentOff: 20,
        notes: 'Met Ben in Oslo',
        userId: ben.userId,
        parentId: ada.id,
    });
});

test('a refusal is in the words of whoever is above, and the same for a stranger’s person as for nobody', async () => {
    const { ada, ben, cleo } = await three();
    const other = await affiliate('Other', 3000);
    const change = (patch: AffiliatePersonPatch, id = ben.id) =>
        refusal(changePerson(ada.userId, id, patch));
    const gone = [404, 'They’re not there any more.'];
    for (const id of [cleo.id, other.id, ada.id, '00000000-0000-4000-8000-000000000000']) {
        // Also where the change itself could never be.
        expect(await change({ commissionBps: 5000, code: 'other' }, id)).toEqual(gone);
        expect(await refusal(removePerson(ada.userId, id))).toEqual(gone);
    }
    expect(await change({ commissionBps: 3500 })).toEqual([
        409,
        'You get 30%, so they can’t get more.',
    ]);
    expect(await change({ commissionBps: 50 })).toEqual([409, 'They get at least 1%.']);
    expect(await change({ code: 'other' })).toEqual([409, 'That code is taken.']);
    expect(await change({ code: 'myHushOS' })).toEqual([400, 'A code can’t have HushOS in it.']);
    for (const code of ['no way', ''])
        expect(await change({ code })).toEqual([400, 'A code is 3 to 32 letters and digits.']);
    // Somebody had it before: an operator may give it on, whoever is above may not.
    await growth.updateAffiliate(cleo.id, { code: 'cleo2', slug: 'cleo2' });
    expect(await change({ code: 'cleo' })).toEqual([409, 'That code is taken.']);
    await growth.updateAffiliate(ben.id, { code: 'cleo' });
    // And whoever had a code may have it back.
    expect(await change({ code: 'ben' })).toBe('done');
});

test('a day has ten changes to one person, and refused ones are none of them', async () => {
    const { ada, ben } = await three();
    const change = (commissionBps: number) =>
        refusal(changePerson(ada.userId, ben.id, { commissionBps }));
    for (let n = 0; n < 12; n++) expect(await change(9000)).toEqual([409, expect.any(String)]);
    for (let n = 0; n < 10; n++) expect(await change(1500 + n)).toBe('done');
    expect(await change(1600)).toEqual([429, 'That’s enough changes for today.']);
    expect(await refusal(removePerson(ada.userId, ben.id))).toEqual([
        429,
        'That’s enough changes for today.',
    ]);
});

test('whoever is removed keeps earning, and those below them come under the one who removed them', async () => {
    const { ada, ben, cleo } = await three();
    const customer = await createTestAccount();
    await growth.attributeNewAccount(customer.userId, 'ben');
    await removePerson(ada.userId, ben.id);
    const [place] = (await ownAffiliate(ada.userId)).places;
    expect(place!.people.map((one) => [one.name, one.parentId, one.state, one.canChange])).toEqual([
        ['Ben', ada.id, 'removed', false],
        ['Cleo', ada.id, 'working', true],
    ]);
    const parts = await growthRepository.recordEarning({
        affiliateId: ben.id,
        orderId: 'order_1',
        userId: customer.userId,
        currency: 'usd',
        netAmount: 1000,
    });
    expect(parts.map((part) => [part.affiliateId, part.commissionAmount])).toEqual([
        [ben.id, 200],
        [ada.id, 100],
    ]);
    expect(cleo.id).toBe(place!.people[1]!.id);
});

test('somebody whose account was deleted is there for what they brought, without their name or code', async () => {
    const { ada } = await three();
    const { user } = await registered();
    const { id } = await growthRepository.createAffiliate(
        {
            name: 'Dana',
            slug: 'dana',
            code: 'dana',
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            commissionBps: 1000,
            userId: user.id,
            notes: null,
            providerDiscountId: null,
            parentId: ada.id,
            origin: 'invited',
        },
        { role: 'operator', userId: null },
    );
    await growthRepository.recordEarning({
        affiliateId: id,
        orderId: 'order_1',
        userId: null,
        currency: 'usd',
        netAmount: 1000,
    });
    const sessionTokenHash = await signedIn(user.id);
    await authRepository.deleteAccount({ userId: user.id, credentialVersion: 1, sessionTokenHash });
    const [place] = (await ownAffiliate(ada.userId)).places;
    expect(place!.people.find((one) => one.id === id)).toMatchObject({
        name: null,
        code: null,
        url: null,
        state: 'removed',
        canChange: false,
        figures: { all: { orders: 1, earned: { usd: 200 } } },
    });
    // The commission above theirs is still Ada's; nothing on the page says who they were.
    expect(JSON.stringify(place)).not.toMatch(/dana/i);
});
