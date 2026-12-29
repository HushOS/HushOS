import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { versionNoticesRepository } from '@hushos/db';

/*
 * What the worker makes of a notice about older versions, down to the email that goes out, and what it says where it
 * can't send any. Who is owed one is packages/db's (version-notices.test.ts): here that is given.
 */
process.env.DATABASE_URL ??= 'postgresql://hushos:hushos@127.0.0.1:1/none';

type VersionNotice = versionNoticesRepository.VersionNotice;
const owed: VersionNotice[] = [];
vi.mock('@hushos/db', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    versionNoticesRepository: {
        async tellOfEndedPlans({ send }: { send: ((notice: VersionNotice) => unknown) | null }) {
            if (send) for (const notice of owed.splice(0)) await send(notice);
            return { sent: 0, dropped: 0, failed: 0, unsent: owed.length, failure: undefined };
        },
    },
}));

const lines: string[] = [];
const hears = () => {
    for (const how of ['info', 'log', 'warn', 'error'] as const)
        vi.spyOn(console, how).mockImplementation((...said: unknown[]) => {
            lines.push(said.map(String).join(' '));
        });
};
beforeEach(() => {
    [owed, lines].forEach((list) => list.splice(0));
    vi.resetModules();
    hears();
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
});
const run = async () =>
    (await import('./version-notices')).driveVersionNotices({
        id: '1',
        name: 'drive.version-notices',
    } as never);
const settings = (there: boolean) => {
    vi.stubEnv('EMAIL_ADAPTER', there ? 'log' : '');
    vi.stubEnv('EMAIL_FROM', 'HushOS <mail@hushos.test>');
    vi.stubEnv('APP_ORIGIN', 'https://drive.example');
};

test.each([
    [
        'own',
        'Older versions of your files will be deleted from 28 January 2027 · HushOS',
        'With a paid plan again by then, nothing changes.',
        'Every manager',
    ],
    [
        'family',
        'Older versions in your family’s folders will be deleted from 28 January 2027 · HushOS',
        'If the family has a plan again by then, nothing changes.',
        'free plan',
    ],
] as const)(
    '%s: the email says whose and from which day, in UTC',
    async (kind, subject, stays, not) => {
        settings(true);
        // The 29th already east of Greenwich.
        const deletedFrom = new Date('2027-01-28T23:30:00Z');
        owed.push({ kind, email: 'ana@example.test', deletedFrom });
        await run();
        const said = lines.join('\n');
        expect(said).toContain('To: ana@example.test');
        expect(said).toContain(`Subject: ${subject}`);
        const text = said.replaceAll('[email] ', '').replace(/\s+/g, ' ');
        expect(text).toContain('are deleted from 28 January 2027 and can’t be restored.');
        expect(text).toContain(stays);
        expect(text).toContain('https://drive.example/app');
        expect(text).not.toContain(not);
        expect(text).not.toContain('{{');
    },
);

test.each([
    ['production', 'production'],
    ['no NODE_ENV, as started from its source', undefined],
])('%s: a log sends nobody any, and they are still to be told', async (_, mode) => {
    settings(true);
    vi.stubEnv('NODE_ENV', mode);
    owed.push({ kind: 'own', email: 'ana@example.test', deletedFrom: new Date() });
    await run();
    const said = lines.join('\n');
    expect(said).not.toContain('ana@example.test');
    expect(said).toContain('Emails about older versions not sent');
    expect(owed).toHaveLength(1);
});

test('in development a log is where a developer reads it', async () => {
    settings(true);
    vi.stubEnv('NODE_ENV', 'development');
    owed.push({ kind: 'own', email: 'ana@example.test', deletedFrom: new Date() });
    await run();
    expect(lines.join('\n')).toContain('To: ana@example.test');
    expect(owed).toEqual([]);
});

test('without email settings it says so once a day, and only while somebody is to be told', async () => {
    settings(false);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T00:00:00Z') });
    const warned = async (at: string) => {
        vi.setSystemTime(new Date(at));
        lines.splice(0);
        await run();
        return lines.join('\n').includes('Emails about older versions not sent');
    };
    vi.resetModules();
    expect(await warned('2027-01-01T00:00:00Z')).toBe(false);
    owed.push({ kind: 'own', email: 'ana@example.test', deletedFrom: new Date() });
    expect(await warned('2027-01-01T00:15:00Z')).toBe(true);
    expect(await warned('2027-01-01T00:30:00Z')).toBe(false);
    expect(await warned('2027-01-02T00:00:00Z')).toBe(false);
    expect(await warned('2027-01-02T00:15:00Z')).toBe(true);
});
