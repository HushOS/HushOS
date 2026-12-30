import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { takeoverNoticesRepository } from '@hushos/db';
import type { Job } from 'pg-boss';
import type { TakeoverMail } from '@hushos/emails/takeover';

/*
 * The job around packages/db/src/takeover-notices.ts, whose own tests are beside the groups'
 * (server.takeover-notices.test.ts): what a worker does without its settings, and what a mail may say.
 */
type Notices = typeof takeoverNoticesRepository;
type Notice = Parameters<Parameters<Notices['sendTakeoverMails']>[0]>[0];
const repository = vi.hoisted(() => ({
    waiting: 0,
    /* What the job did, in its order. */
    steps: [] as string[],
    owed: [] as unknown[],
    failure: undefined as unknown,
}));
vi.mock('@hushos/db', () => ({
    takeoverNoticesRepository: {
        dropOldTakeoverNotices: async () => 0,
        remindTakeovers: async () => {
            repository.steps.push('remind');
            return { done: 0 };
        },
        passTakeovers: async () => {
            repository.steps.push('pass');
            return { out: 0, ready: 0 };
        },
        sendTakeoverPushes: async (ping: (event: unknown) => Promise<void>) => {
            repository.steps.push('push');
            await ping({ id: 'event', kind: 'takeover-asked' });
            return { pushed: 1, dropped: 0, failed: 0 };
        },
        sendTakeoverMails: async (send: (notice: unknown) => Promise<void>) => {
            repository.steps.push('mail');
            for (const notice of repository.owed) await send(notice);
            return {
                mailed: repository.owed.length,
                dropped: 0,
                failed: repository.failure ? 1 : 0,
                failure: repository.failure,
            };
        },
        takeoversWithoutMail: async () => repository.waiting,
    } satisfies Partial<Record<keyof Notices, unknown>>,
}));
const origins = vi.hoisted(() => [] as (string | null)[]);
vi.mock('@hushos/auth/push', () => ({
    pingDevices: async (_: unknown, __: unknown, origin: string | null) => origins.push(origin),
}));
const logged = vi.hoisted(() => [] as { message?: string; takeovers?: object }[]);
vi.mock('@hushos/logging', async (original) => ({
    ...(await original<object>()),
    log: { error: (event: object) => logged.push(event) },
}));

const SETTINGS = {
    NODE_ENV: 'test',
    APP_ORIGIN: 'https://hushos.test',
    EMAIL_ADAPTER: 'log',
    EMAIL_FROM: 'HushOS <hushos@hushos.test>',
};
/* A worker that has just started, with these settings. */
async function worker(settings: Partial<Record<keyof typeof SETTINGS, string | undefined>>) {
    vi.resetModules();
    for (const name of Object.keys(SETTINGS) as (keyof typeof SETTINGS)[])
        vi.stubEnv(name, settings[name]);
    // A developer's own .env has one.
    vi.stubEnv('SMTP_HOST', undefined);
    const { groupsTakeoverNotices } = await import('./takeover-notices');
    return () => groupsTakeoverNotices({ id: 'job', name: 'q', data: {} } as Job<never>);
}
const printed = vi.spyOn(console, 'info').mockImplementation(() => {});
beforeEach(() => {
    Object.assign(repository, {
        waiting: 0,
        steps: [],
        owed: [],
        failure: undefined,
    });
    origins.length = logged.length = 0;
    printed.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

describe('without its settings', () => {
    const { APP_ORIGIN, ...mail } = SETTINGS;
    const { NODE_ENV } = SETTINGS;
    test.each([
        ['no mail settings', { NODE_ENV, APP_ORIGIN }, APP_ORIGIN],
        ['settings that send nothing', { ...SETTINGS, EMAIL_ADAPTER: 'smtp' }, APP_ORIGIN],
        [
            'a server in use that only logs its mail',
            { ...SETTINGS, NODE_ENV: 'production' },
            APP_ORIGIN,
        ],
        [
            'one started from its source that only logs its mail',
            { ...SETTINGS, NODE_ENV: undefined },
            APP_ORIGIN,
        ],
        ['no APP_ORIGIN', mail, null],
    ])('%s: no reminder is written, the devices are pinged, and it runs on', async (...given) => {
        const run = await worker(given[1]);
        await run();
        expect(repository.steps).toEqual(['pass', 'push', 'pass']);
        expect(origins).toEqual([given[2]]);
        repository.steps.length = 0;
        const complete = await worker(SETTINGS);
        await complete();
        // What is over by now is settled before anything goes, so that nobody hears a date that is past.
        expect(repository.steps).toEqual(['remind', 'pass', 'push', 'mail', 'pass']);
    });

    test('in development a log is where a developer reads it: the reminders are written', async () => {
        const run = await worker({ ...SETTINGS, NODE_ENV: 'development' });
        await run();
        expect(repository.steps).toEqual(['remind', 'pass', 'push', 'mail', 'pass']);
    });

    test('an operator hears it once a day, with how many families wait, and not while none does', async () => {
        const run = await worker({ NODE_ENV, APP_ORIGIN });
        await run();
        expect(logged).toEqual([]);
        repository.waiting = 3;
        for (let minute = 0; minute < 24 * 60; minute += 10) {
            await run();
            vi.advanceTimersByTime(10 * 60_000);
        }
        expect(logged).toEqual([expect.objectContaining({ takeovers: { families: 3 } })]);
        await run();
        expect(logged).toHaveLength(2);
    });

    test('so too where the settings are there and the provider refuses every mail', async () => {
        const run = await worker(SETTINGS);
        repository.waiting = 1;
        repository.failure = new Error('refused');
        await run();
        await run();
        expect(logged).toEqual([expect.objectContaining({ takeovers: { families: 1 } })]);
    });
});

/* What a mail is, sent by the worker as it runs and read where the `log` adapter prints it. */
async function sent(notice: Partial<Notice>) {
    const run = await worker(SETTINGS);
    repository.owed = [
        {
            kind: 'asked',
            as: 'manager',
            groupId: 'group',
            groupName: 'Walker',
            email: 'maya@hushos.test',
            standIn: { userId: 'sam', name: 'Sam', email: 'sam@hushos.test' },
            readyAt: new Date('2027-01-27T10:14:59.999Z'),
            ...notice,
        } satisfies Notice,
    ];
    await run();
    const text = String(printed.mock.calls.at(-1)![0]).replaceAll('[email] ', '');
    const [to, subject, ...body] = text.split('\n');
    return { to, subject, body: body.join(' ').replaceAll(/\s+/gu, ' ') };
}

describe('the mails', () => {
    test.each([
        [
            { kind: 'asked', as: 'manager' },
            'Sam asked to take over your family',
            'Sam asked to take over “Walker” as its stand-in. Open HushOS to stop this. Otherwise Sam can also manage the family from 27 January 2027, 10:14 UTC.',
        ],
        [
            { kind: 'soon', as: 'manager' },
            'Sam can take over your family from 27 January 2027',
            'Otherwise Sam can also manage the family from 27 January 2027, 10:14 UTC.',
        ],
        [
            { kind: 'done', as: 'manager' },
            'Sam now manages your family',
            'You still manage it, and can change Sam’s role in HushOS.',
        ],
        [
            { kind: 'asked', as: 'stand-in' },
            'You asked to take over your family',
            'You can take over “Walker” from 27 January 2027, 10:14 UTC if nobody who manages it opens HushOS before then.',
        ],
        [
            { kind: 'soon', as: 'stand-in' },
            'You can take over your family from 27 January 2027',
            'You can take over “Walker” from 27 January 2027, 10:14 UTC if nobody who manages it opens HushOS before then.',
        ],
        [
            { kind: 'ready', as: 'stand-in' },
            'You can take over your family now',
            'Open HushOS to take over “Walker”.',
        ],
        [
            { kind: 'done', as: 'stand-in' },
            'You now manage your family',
            'You took over “Walker” as its stand-in.',
        ],
    ] satisfies [Partial<Notice>, string, string][])(
        '%o says when, in which family, and who',
        async (notice, subject, says) => {
            const mail = await sent(notice);
            expect(mail.subject).toBe(`Subject: ${subject} · HushOS`);
            expect(mail.to).toBe('To: maya@hushos.test');
            expect(mail.body).toContain(says);
            expect(mail.body).toContain('Open HushOS https://hushos.test/app/family');
        },
    );

    const PLAIN = 'Sam';
    const subjectOf = async (name: string) => {
        const { subject, body } = await sent({
            standIn: { userId: 'sam', name, email: 'sam@hushos.test' },
            groupName: name,
        });
        const named = /^Subject: (.*) asked to take over your family · HushOS$/u.exec(subject!)!;
        // The body has it as the subject does, for the family's name as for the person's.
        expect(body).toContain(`${named[1]} asked to take over “${named[1]}” as its stand-in.`);
        return named[1]!;
    };
    test('a typed name is one line, and as short as a name', async () => {
        expect(await subjectOf(PLAIN)).toBe(PLAIN);
        expect(await subjectOf('Sam\r\nBcc: x\u2028\u202etext\u0007')).toBe('Sam Bcc: x text');
        expect(await subjectOf('Zoë 👩‍👧 O’Neil')).toBe('Zoë 👩‍👧 O’Neil');
        const long = await subjectOf('👩‍👧'.repeat(80));
        expect(long).toBe(`${'👩‍👧'.repeat(59)}…`);
        expect(await subjectOf('\u200b\u200d')).toBe('Someone');
    });
    test('a typed name is nothing to tap', async () => {
        for (const name of [
            'https://evil.test/a',
            'evil.test',
            'me@evil.test',
            'Call 0800 555 1234',
        ])
            expect(await subjectOf(name)).not.toMatch(/[.:/@](?=[^\s\u200b])|\d{3}|[a-z]\.[a-z]/iu);
        expect((await subjectOf('evil.test')).replaceAll('\u200b', '')).toBe('evil.test');
    });
    test('nothing in it is a page’s code', async () => {
        const { composeTakeoverMail } = await import('@hushos/emails/takeover');
        const { html } = composeTakeoverMail('maya@hushos.test', {
            kind: 'asked',
            toStandIn: false,
            groupName: '<img src=x>',
            standIn: { name: '<b>Sam</b>', email: 'sam@hushos.test' },
            readyAt: new Date(),
            appOrigin: 'https://hushos.test',
        } satisfies TakeoverMail);
        expect(html).not.toMatch(/<img src=x|<b>Sam/u);
        expect(html).toContain('&lt;b&gt;Sam');
    });
});
