import type * as Db from '@hushos/db';
import type * as AffiliateMails from '@hushos/emails/affiliates';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import type { AffiliatePersonPatch } from './api';

/*
 * An affiliate's own page and what they change there, against the test database and without a
 * provider: what is shown of whom, how often, and what a refusal says.
 */
process.env.APP_ORIGIN = 'http://localhost:5173';
process.env.BILLING_PROVIDER = '';
process.env.EMAIL_ADAPTER = 'log';
process.env.EMAIL_FROM = 'HushOS <hushos@hushos.test>';

/* Every mail as it is written; `mailer.down` for a server that takes none. */
const sent: { to: string; subject: string; text: string }[] = [];
const mailer = { down: false, slow: null as Promise<void> | null };
vi.mock('@hushos/emails/affiliates', async (importOriginal) => {
    const real = await importOriginal<typeof AffiliateMails>();
    const send = async (mail: (typeof sent)[number]) => {
        await mailer.slow;
        if (mailer.down) throw new Error('The mail server is away.');
        sent.push(mail);
    };
    return {
        ...real,
        sendAffiliateInvitation: async (
            ...mail: Parameters<typeof real.composeAffiliateInvitation>
        ) => send(real.composeAffiliateInvitation(...mail)),
        sendAffiliateChange: async (...mail: Parameters<typeof real.composeAffiliateChange>) =>
            send(real.composeAffiliateChange(...mail)),
    };
});

/* The read of the name for a mail, which comes after the change and by itself. */
const lookup = { fails: false };
vi.mock('@hushos/db', async (importOriginal) => {
    const real = await importOriginal<typeof Db>();
    const getAffiliate: typeof real.growthRepository.getAffiliate = async (...asked) => {
        if (lookup.fails && asked.length === 1) throw new Error('The database is away.');
        return real.growthRepository.getAffiliate(...asked);
    };
    return { ...real, growthRepository: { ...real.growthRepository, getAffiliate } };
});

const { afterReplySettled } = await import('@hushos/auth/after-reply');
const { closeDatabase, createTestAccount, resetDatabase } = await import('../../db/test/helpers');
const { authRepository, db, growthRepository } = await import('@hushos/db');
const { registered, signedIn } = await import('../../db/test/accounts');
const { changePerson, ownAffiliate, removePerson } = await import('./affiliate-own');
const {
    acceptAffiliateInvite,
    declineAffiliateInvite,
    invitePerson,
    openAffiliateInvite,
    takeBackInvitation,
} = await import('./affiliate-invitations');
const growth = await import('./growth');

beforeEach(async () => {
    await afterReplySettled();
    await resetDatabase();
    sent.length = 0;
    mailer.down = false;
    mailer.slow = null;
    lookup.fails = false;
});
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
            earns: true,
            state: 'working',
            mayBringIn: true,
            canAdd: true,
            canLetAdd: true,
            addedBy: null,
            earnings: {
                usd: { waiting: 100, nextReadyAt: expect.any(String), ready: 0, paid: 0 },
            },
            own: every(none),
            elsewhere: null,
            total: one,
            invitations: [],
            people: [
                {
                    id: ben.id,
                    parentId: ada.id,
                    name: 'Ben',
                    code: 'BEN',
                    url: 'http://localhost:5173/go/ben',
                    commissionBps: 2000,
                    earns: true,
                    keepBps: 1000,
                    mayBringIn: true,
                    state: 'working',
                    canChange: true,
                    canLetAdd: true,
                    canPause: true,
                    figures: every(none),
                },
                {
                    id: cleo.id,
                    parentId: ben.id,
                    name: 'Cleo',
                    code: 'CLEO',
                    url: 'http://localhost:5173/go/cleo',
                    commissionBps: 1500,
                    earns: true,
                    // Of what Cleo sells Ada keeps what she has over Ben, not over Cleo.
                    keepBps: 1000,
                    mayBringIn: false,
                    state: 'working',
                    canChange: false,
                    canLetAdd: false,
                    canPause: false,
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

test('the right to add people is offered where it can be given or taken', async () => {
    const { ada, ben } = await three();
    const offered = async (one: typeof ada) =>
        (await ownAffiliate(one.userId)).places[0]!.people.map(({ canLetAdd }) => canLetAdd);
    expect(await offered(ada)).toEqual([true, false]);
    // Cleo is on the last level.
    expect(await offered(ben)).toEqual([false]);
    // Without it herself, Ada can take it from Ben and not give it back.
    await growth.updateAffiliate(ada.id, { mayBringIn: false });
    expect(await offered(ada)).toEqual([true, false]);
    await changePerson(ada.userId, ben.id, { mayBringIn: false });
    expect(await offered(ada)).toEqual([false, false]);
});

test('what an operator turned off is not offered to be turned on', async () => {
    const { ada, ben } = await three();
    const offered = async () => {
        const [person] = (await ownAffiliate(ada.userId)).places[0]!.people;
        return [person!.canPause, person!.canLetAdd];
    };
    const off = { active: false, mayBringIn: false };
    await changePerson(ada.userId, ben.id, off);
    expect(await offered()).toEqual([true, true]);
    await changePerson(ada.userId, ben.id, { active: true, mayBringIn: true });
    await growth.updateAffiliate(ben.id, off, { role: 'operator', userId: null });
    expect(await offered()).toEqual([false, false]);
    for (const patch of [{ active: true }, { mayBringIn: true }])
        expect(await refusal(changePerson(ada.userId, ben.id, patch))).toEqual([
            409,
            'HushOS turned this off. Write to us.',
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
        // Nobody is left to pay for later orders.
        earns: false,
        canChange: false,
        figures: { all: { orders: 1, earned: { usd: 200 } } },
    });
    // The commission above theirs is still Ada's; nothing on the page says who they were.
    expect(JSON.stringify(place)).not.toMatch(/dana/i);
});

const words = (mail: (typeof sent)[number] | undefined) => mail!.text.replace(/\s+/g, ' ');

test('what is taken from somebody is told to them, and to those it is lowered along with', async () => {
    const { ada, ben, cleo } = await three();
    // Both removed. One goes on earning; the other doesn't, and no rate is theirs to hear of.
    const [eve, dan] = [await affiliate('Eve', 1400, ben.id), await affiliate('Dan', 1400, ben.id)];
    for (const { id } of [eve, dan])
        await growthRepository.recordEarning({
            affiliateId: id,
            orderId: `order_${id}`,
            userId: null,
            currency: 'usd',
            netAmount: 1000,
        });
    await removePerson(ben.userId, eve.id);
    await growth.removeAffiliate(dan.id, { role: 'operator', userId: null }, { stopEarning: true });
    await afterReplySettled();
    sent.length = 0;
    await changePerson(ada.userId, ben.id, { commissionBps: 1250 });
    await afterReplySettled();
    expect(sent.map(({ to }) => to).sort()).toEqual([ben.email, cleo.email, eve.email].sort());
    // And on Ada's page: Eve, removed, still earns, and less than before.
    const removed = (await ownAffiliate(ada.userId)).places[0]!.people.filter(
        ({ state }) => state === 'removed',
    );
    expect(removed.map((one) => [one.name, one.earns, one.commissionBps])).toEqual([
        ['Eve', true, 1250],
        ['Dan', false, 1250],
    ]);
    expect(new Set(sent.map(({ subject }) => subject))).toEqual(
        new Set(['Your commission changed · HushOS']),
    );
    const to = (email: string) => sent.find((mail) => mail.to === email);
    expect(words(to(ben.email))).toContain('Ada changed your commission from 20% to 12.5%.');
    // Who did it, and to whom, isn't theirs to know.
    expect(words(to(cleo.email))).toContain('Your commission went from 15% to 12.5%, because');
    expect(to(cleo.email)!.text).not.toMatch(/\b(Ada|Ben)\b/);

    sent.length = 0;
    await changePerson(ada.userId, ben.id, { active: false });
    await changePerson(ada.userId, ben.id, { active: false });
    // Nothing is said of what gives, or changes nothing.
    await changePerson(ada.userId, ben.id, { active: true });
    await changePerson(ada.userId, ben.id, { commissionBps: 2000, code: 'benny' });
    await afterReplySettled();
    await removePerson(ada.userId, ben.id);
    await afterReplySettled();
    expect(sent.map(({ to, subject }) => [to, subject])).toEqual([
        [ben.email, 'Your code is paused · HushOS'],
        [ben.email, 'You’re no longer an affiliate with Ada · HushOS'],
    ]);
    expect(words(sent[0])).toContain('Ada paused your code BEN.');
    expect(words(sent[1])).toContain('Your code BENNY has stopped. You go on earning');

    // A mail server that is away stops no change.
    mailer.down = true;
    await changePerson(ada.userId, cleo.id, { active: false });
    await afterReplySettled();
    expect((await growthRepository.getAffiliate(cleo.id))!.active).toBe(false);
});

test('what an operator takes from somebody is told in HushOS’s name, once, and as it is', async () => {
    const { ada, ben, cleo } = await three();
    const operator = { role: 'operator', userId: null } as const;
    const told = async (change: Promise<unknown>) => {
        await change;
        await afterReplySettled();
        return sent.splice(0).map((mail) => [mail.to, mail.subject, words(mail)] as const);
    };
    // They go out side by side, so in either order.
    const lowered = await told(growth.updateAffiliate(ben.id, { commissionBps: 1200 }, operator));
    expect(lowered).toHaveLength(2);
    expect(lowered).toContainEqual([
        ben.email,
        'Your commission changed · HushOS',
        expect.stringContaining('HushOS changed your commission from 20% to 12%.'),
    ]);
    expect(lowered.map(([to]) => to)).toContain(cleo.email);
    expect(await told(growth.updateAffiliate(ben.id, { active: false }, operator))).toEqual([
        [
            ben.email,
            'Your code is paused · HushOS',
            expect.stringContaining('HushOS paused your code BEN.'),
        ],
    ]);
    // What gives, and what is only an operator's own.
    for (const patch of [{ active: true }, { commissionBps: 1500 }, { notes: 'Called' }])
        expect(await told(growth.updateAffiliate(ben.id, patch, operator))).toEqual([]);

    // Another account gets Ben's place in the same save: nothing was lowered or paused for it.
    const dana = await createTestAccount();
    const handed = { userEmail: dana.email, commissionBps: 1000, active: false };
    const along = await told(growth.updateAffiliate(ben.id, handed, operator));
    expect(along.map(([to]) => to)).toEqual([cleo.email]);
    expect(await told(growth.updateAffiliate(ben.id, { commissionBps: 900 }, operator))).toEqual(
        expect.arrayContaining([
            [dana.email, expect.anything(), expect.stringContaining('from 10% to 9%.')],
        ]),
    );
    await told(growth.updateAffiliate(ben.id, { userEmail: ben.email, active: true }, operator));

    // Removed: whether they go on earning is said as it is, and not again when it ends later.
    for (const { id } of [ben, cleo])
        await growthRepository.recordEarning({
            affiliateId: id,
            orderId: `order_${id}`,
            userId: null,
            currency: 'usd',
            netAmount: 1000,
        });
    const gone = 'You’re no longer an affiliate with HushOS';
    expect(await told(growth.removeAffiliate(cleo.id, operator))).toEqual([
        [cleo.email, gone, expect.stringContaining('You go on earning from people you already')],
    ]);
    expect(await told(growth.removeAffiliate(cleo.id, operator, { stopEarning: true }))).toEqual(
        [],
    );
    const [last] = await told(growth.removeAffiliate(ben.id, operator, { stopEarning: true }));
    expect(last!.slice(0, 2)).toEqual([ben.email, gone]);
    expect(last![2]).toContain('later payments earn you nothing');
    expect(last![2]).not.toContain('go on earning');
    expect((await growthRepository.getAffiliate(ada.id))!.commissionBps).toBe(3000);
});

test('a change is answered while the mails about it are still on their way', async () => {
    const { ada, ben } = await three();
    let delivered = () => {};
    mailer.slow = new Promise((resolve) => (delivered = resolve));
    await changePerson(ada.userId, ben.id, { commissionBps: 1250 });
    expect(sent).toEqual([]);
    delivered();
    await afterReplySettled();
    expect(sent).toHaveLength(2);
});

test('looking for a free code is limited by who looks, also where every answer is no', async () => {
    const { ada, ben, cleo } = await three();
    const change = (userId: string, id: string) =>
        refusal(changePerson(userId, id, { code: 'ada' }));
    for (let n = 1; n <= 20; n++)
        expect(await change(ada.userId, ben.id)).toEqual([409, 'That code is taken.']);
    expect(await change(ada.userId, ben.id)).toEqual([
        429,
        'Too many tries. Try again in an hour.',
    ]);
    expect(await change(ben.userId, cleo.id)).toEqual([409, 'That code is taken.']);
    // Everything else can still be changed.
    expect(await refusal(changePerson(ada.userId, ben.id, { active: false }))).toBe('done');
});

test('a change that was made is made and counted, whatever becomes of the mail about it', async () => {
    const { ada, ben, cleo } = await three();
    lookup.fails = true;
    const change = (commissionBps: number) =>
        refusal(changePerson(ada.userId, ben.id, { commissionBps }));
    for (let n = 1; n <= 9; n++) expect(await change(2000 - n)).toBe('done');
    expect(await refusal(removePerson(ada.userId, ben.id))).toBe('done');
    await afterReplySettled();
    const { rows } = await db.$client.query('select max(count) as changes from auth_rate_limits');
    expect(rows).toEqual([{ changes: 10 }]);
    expect(await growthRepository.isAbove(ada.userId, cleo.id)).toBe(true);
    expect(sent).toEqual([]);
});

const MAYA = 'maya@hushos.test';
const asked = {
    email: ' Maya@HushOS.test ',
    code: 'maya20',
    commissionBps: 1200,
    mayBringIn: true,
};
const tokenOf = (mail = sent.at(-1)) => /#invite=([\w-]+)/.exec(mail!.text)![1]!;
const invited = async (userId: string, id: string) =>
    (await ownAffiliate(userId)).places.find((place) => place.id === id)!.invitations;

test('an invitation goes by mail and says whose, what for and until when; its yes makes the place', async () => {
    const { ada } = await three();
    const { id, expiresAt } = await invitePerson(ada.userId, ada.id, asked);
    expect(sent).toMatchObject([{ to: MAYA, subject: 'You’re invited to earn with HushOS' }]);
    const until = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' });
    const mail = words(sent[0]);
    for (const part of [
        'Ada invites you to become an affiliate.',
        'Your code MAYA20',
        'You earn 12% of what they pay, before tax',
        'You can add people Yes',
        `Open until ${until.format(new Date(expiresAt))}`,
    ])
        expect(mail).toContain(part);
    // No provider here, so the code takes nothing off.
    expect(mail).not.toContain('They get');
    expect(await invited(ada.userId, ada.id)).toEqual([
        {
            id,
            email: MAYA,
            code: 'MAYA20',
            commissionBps: 1200,
            keepBps: 1800,
            mayBringIn: true,
            expiresAt,
        },
    ]);

    const token = tokenOf();
    const { userId } = await createTestAccount({ email: MAYA });
    const view = await openAffiliateInvite(userId, token);
    expect(view).toStrictEqual({
        state: 'open',
        from: 'Ada',
        terms: {
            code: 'MAYA20',
            commissionBps: 1200,
            mayBringIn: true,
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            hasDiscount: false,
        },
        url: 'http://localhost:5173/go/maya20',
        expiresAt,
    });
    expect(await openAffiliateInvite(ada.userId, token)).toStrictEqual({ state: 'other-address' });
    expect(await openAffiliateInvite(userId, 'nothing')).toStrictEqual({ state: 'gone' });
    // Ada is paused for a while: said to the address alone, and no reason.
    const pause = (active: boolean) => growthRepository.updateAffiliate(ada.id, { active });
    await pause(false);
    expect(await openAffiliateInvite(userId, token)).toStrictEqual({ state: 'waiting' });
    expect(await openAffiliateInvite(ada.userId, token)).toStrictEqual({ state: 'other-address' });
    expect(await openAffiliateInvite(userId, 'nothing')).toStrictEqual({ state: 'gone' });
    await pause(true);

    const { terms } = view as Extract<typeof view, { state: 'open' }>;
    const accept = (name: string, shown = terms) =>
        refusal(acceptAffiliateInvite(userId, { token, name, shown }));
    for (const [name, message] of [
        ['  ', 'Enter a name.'],
        ['Hush OS Support', 'A name can’t have HushOS in it.'],
        ['ＨｕｓｈＯＳ', 'A name can’t have HushOS in it.'],
        ['pay.example.com', 'A name can’t be a web address.'],
        ['Maya\u202eadA', 'A name can’t have these characters in it.'],
    ] as const)
        expect(await accept(name)).toEqual([400, message]);
    expect(await accept('Maya', { ...terms, commissionBps: 3000 })).toEqual([
        409,
        'Something changed. Look again before you accept.',
    ]);
    // Shown while there was a provider, and there is none now.
    expect(await accept('Maya', { ...terms, hasDiscount: true })).toEqual([
        409,
        'Something changed. Look again before you accept.',
    ]);
    expect(await accept('Maya St. John')).toBe('done');
    expect(await accept('Maya')).toEqual([409, 'This invitation isn’t open any more.']);
    const [place] = (await ownAffiliate(userId)).places;
    // On the second level: they may add people, who may add nobody.
    expect(place).toMatchObject({
        name: 'Maya St. John',
        addedBy: 'Ada',
        canAdd: true,
        canLetAdd: false,
    });
    expect(await invited(ada.userId, ada.id)).toEqual([]);
});

test('an address no account can have is asked for nothing', async () => {
    const { ada } = await three();
    for (const email of ['Maya<maya@hushos.test>', 'ma..ya@hushos.test', 'maya', ''])
        expect(await refusal(invitePerson(ada.userId, ada.id, { ...asked, email }))).toEqual([
            400,
            'Enter a valid email address.',
        ]);
    expect(await invited(ada.userId, ada.id)).toEqual([]);
});

test('a mail that didn’t go out leaves no invitation and counts for nothing', async () => {
    const { ada } = await three();
    mailer.down = true;
    for (let n = 0; n < 4; n++)
        expect(await refusal(invitePerson(ada.userId, ada.id, asked))).toEqual([
            503,
            'The mail didn’t go out. Try again.',
        ]);
    expect(await invited(ada.userId, ada.id)).toEqual([]);
    mailer.down = false;
    expect(await refusal(invitePerson(ada.userId, ada.id, asked))).toBe('done');
});

test('an address gets three mails in thirty days from anybody, and none for a year after a no', async () => {
    const { ada, ben } = await three();
    const other = await affiliate('Other', 3000);
    const notNow = [409, 'This address can’t be invited now.'];
    const inviteBy = (one: typeof ada, email = MAYA) =>
        refusal(invitePerson(one.userId, one.id, { ...asked, email, mayBringIn: false }));
    for (const one of [ada, ben, other]) {
        expect(await inviteBy(one)).toBe('done');
        const { id } = (await invited(one.userId, one.id))[0]!;
        await takeBackInvitation(one.userId, id);
    }
    expect(await inviteBy(ada)).toEqual(notNow);
    expect(await invited(ada.userId, ada.id)).toEqual([]);
    expect(sent).toHaveLength(3);

    const kris = 'kris@hushos.test';
    expect(await inviteBy(ada, kris)).toBe('done');
    // The link alone answers, and what it was is said to nobody.
    expect(await declineAffiliateInvite(tokenOf())).toBeUndefined();
    expect(await declineAffiliateInvite('nothing')).toBeUndefined();
    expect(await invited(ada.userId, ada.id)).toEqual([]);
    expect(await inviteBy(ada, kris)).toEqual(notNow);
    expect(await inviteBy(ben, kris)).toBe('done');
});

test('ten mails a day from one account, thirty from a tree', async () => {
    const { ada, ben } = await three();
    let n = 0;
    const send = async (one: typeof ada) => {
        n += 1;
        const result = await refusal(
            invitePerson(one.userId, one.id, {
                email: `p${n}@hushos.test`,
                code: `CODE${n}`,
                commissionBps: 500,
                mayBringIn: false,
            }),
        );
        for (const { id } of await invited(one.userId, one.id))
            await takeBackInvitation(one.userId, id);
        return result;
    };
    const enough = [429, 'That’s enough invitations for today.'];
    for (const one of [ada, ben]) {
        for (let i = 0; i < 10; i++) expect(await send(one)).toBe('done');
        expect(await send(one)).toEqual(enough);
    }
    const [dan, eve] = [await affiliate('Dan', 2000, ada.id), await affiliate('Eve', 2000, ada.id)];
    for (let i = 0; i < 10; i++) expect(await send(dan)).toBe('done');
    expect(await send(eve)).toEqual(enough);
});

test('nobody is told whether an address has an account, or whose a place is', async () => {
    const { ada, ben } = await three();
    const { email } = await createTestAccount();
    const invite = (userId: string, id: string, more = {}) =>
        refusal(invitePerson(userId, id, { ...asked, ...more }));
    expect(await invite(ada.userId, ada.id, { email, code: 'known' })).toBe('done');
    // Also somebody who is below them already: they hear it themselves, at their yes.
    expect(await invite(ada.userId, ada.id, { email: ben.email, code: 'again' })).toBe('done');
    const view = await openAffiliateInvite(ben.userId, tokenOf());
    if (view.state !== 'open') throw new Error('The invitation isn’t open.');
    expect(
        await refusal(
            acceptAffiliateInvite(ben.userId, { token: tokenOf(), name: 'Ben', shown: view.terms }),
        ),
    ).toEqual([409, 'You already have a place with these affiliates.']);
    const no = [409, 'You can’t add people now.'];
    expect(await invite(ada.userId, ben.id, { code: 'other' })).toEqual(no);
    expect(await invite(ada.userId, '00000000-0000-4000-8000-000000000000')).toEqual(no);
    const { id } = (await invited(ada.userId, ada.id))[0]!;
    expect(await refusal(takeBackInvitation(ben.userId, id))).toEqual([
        404,
        'This invitation isn’t open any more.',
    ]);
});

test('an operator can’t give somebody a code that is held for an invitation, or a person’s own', async () => {
    const { ada } = await three();
    await invitePerson(ada.userId, ada.id, asked);
    const message = 'is held for somebody invited. Take the invitation back first.';
    await expect(affiliate('Maya20', 1000)).rejects.toThrow(message);
    await expect(growth.updateAffiliate(ada.id, { slug: 'maya20' })).rejects.toThrow(message);
    expect(await growth.isHandleFree('maya20')).toBe(false);
    const own = await growthRepository.ensureReferralCode((await createTestAccount()).userId);
    await expect(growth.updateAffiliate(ada.id, { code: own })).rejects.toThrow('own invite code');
});
