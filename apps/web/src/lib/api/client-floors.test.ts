// @vitest-environment node
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { checkClient, parseMinimums } from '@hushos/drive/protocol';
import { HUSHOS_VERSION } from '@/lib/platform/version';
import { loadApi } from '@/test/api-app';
import { servedMinimums } from './client-floors';

const served = (client: string, minimums: ReadonlyMap<string, string>) =>
    checkClient(client, minimums).ok;
const none = parseMinimums(undefined);

describe('the floor that past keys bring along', () => {
    const on = { pastKeys: true };

    test('asks the phones, the Mac app and an open tab from before for the release that knows them', () => {
        const floor = servedMinimums(none, on, '2.1.0');
        for (const name of ['web', 'ios', 'android', 'macos']) {
            expect([served(`${name}/1.16.0`, floor), served(`${name}/3`, floor)]).toEqual([
                false,
                false,
            ]);
            expect(served(`${name}/2.0.0`, floor)).toBe(true);
        }
    });

    test('is not there while they are off', () => {
        const floor = servedMinimums(none, { pastKeys: false }, '2.1.0');
        expect(served('ios/1.0.0', floor)).toBe(true);
        expect(served('web/1.0.0', floor)).toBe(true);
    });

    test('is raised by the operator’s own minimum, and never lowered', () => {
        const mine = parseMinimums('ios/2.3.0,android/1.5.0,cli/1.0.0');
        const floor = servedMinimums(mine, on, '2.4.0');
        expect([served('ios/2.2.9', floor), served('ios/2.3.0', floor)]).toEqual([false, true]);
        expect(served('android/1.16.0', floor)).toBe(false);
        expect(served('cli/0.9.0', floor)).toBe(false);
    });

    test('never refuses the page this server serves, and still an older one', () => {
        const floor = servedMinimums(none, on, '1.17.0');
        expect([served('web/1.17.0', floor), served('web/1.16.0', floor)]).toEqual([true, false]);
    });
});

/* The real routes, on a server with the setting on and no minimum of its operator's. */
describe('a server with past keys on', () => {
    let status: (client: string, path: string) => Promise<[number, string | undefined]>;
    beforeAll(async () => {
        vi.stubEnv('DRIVE_PAST_KEYS_ENABLED', 'true');
        vi.stubEnv('DRIVE_CLIENT_MINIMUMS', undefined);
        const app = await loadApi();
        status = async (client, path) => {
            const answer = await app.handle(
                new Request(`http://localhost/api${path}`, {
                    headers: { 'HushOS-Client': client },
                }),
            );
            const { message } = (await answer.json()) as { message?: string };
            return [answer.status, message];
        };
    });

    test('tells an older phone to update and an older tab to reload, before it asks who they are', async () => {
        const update = 'Update HushOS to keep using it.';
        const android = `${update} On Android 10, use HushOS in your browser instead.`;
        for (const path of ['/drive/workspace', '/groups', '/auth/identity']) {
            expect(await status('ios/1.16.0', path)).toEqual([426, update]);
            expect(await status('android/1.16.0', path)).toEqual([426, android]);
            expect(await status('web/1.15.0', path)).toEqual([
                426,
                'Reload the page to update HushOS.',
            ]);
            for (const client of ['ios/2.0.0', 'android/2.0.0', `web/${HUSHOS_VERSION}`])
                expect((await status(client, path))[0]).not.toBe(426);
        }
    });

    test('signs nobody out for having an older app', async () => {
        for (const client of ['ios/1.16.0', 'android/1.16.0', 'web/1.15.0'])
            expect((await status(client, '/auth/session'))[0]).not.toBe(426);
    });
});
