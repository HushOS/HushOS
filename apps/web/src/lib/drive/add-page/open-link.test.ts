import { DriveApiError, type AddPageApi, type OpenAddLinkView } from '@hushos/drive/api';
import type { Rpc } from '@hushos/drive/client';
import { expect, test } from 'vitest';
import { createLinkOpener, openingError, WRONG_PASSWORD } from './open-link';
import { PasswordNeeded } from './sender';

/* A link whose maker may change its password, and a line that may drop. */
function link(password: string | null) {
    const now = { password, down: false };
    const answer = <T>(value: T) => {
        if (now.down) throw new TypeError('Failed to fetch');
        return value;
    };
    const api = {
        open: async () =>
            answer({
                link: { id: 'l', workspaceId: 'w', hasPassword: now.password !== null },
            }),
        visit: async (_: string, { pass }: { pass: string }) => {
            if (pass !== String(now.password)) throw new DriveApiError('', 'forbidden', 403);
            return answer({ ticket: 't', endsAt: new Date(Date.now() + 3_600_000).toISOString() });
        },
    } as unknown as AddPageApi;
    const rpc = (async (_: string, input: { password: string | null }) => {
        if (input.password !== now.password) throw new Error('This link doesn’t open.');
        return { title: '', pass: String(input.password) };
    }) as unknown as Rpc;
    return { now, opener: createLinkOpener(rpc, api, { token: 't', secret: 's' }) };
}
const errorOf = (work: Promise<unknown>) =>
    work.then(
        () => null,
        (error: unknown) => error,
    );

test('a wrong password is said as one, and a lost connection is not', async () => {
    const { now, opener } = link('right');
    expect(openingError(await errorOf(opener.open('wrong')), true)).toBe(WRONG_PASSWORD);
    now.down = true;
    expect(openingError(await errorOf(opener.open('right')), true)).toMatch(/connection/);
});

test('a link that ended says so, whatever its password', () => {
    const ended = new DriveApiError('This link no longer works.', 'not-found', 404);
    expect(openingError(ended, true)).toBeNull();
    expect(openingError(ended, false)).toBeNull();
});

test('opened again, it uses the password it was given, and asks only when that is another', async () => {
    const { now, opener } = link('first');
    await opener.open('first');
    await opener.again();
    now.down = true;
    expect(await errorOf(opener.again())).not.toBeInstanceOf(PasswordNeeded);
    now.down = false;
    now.password = 'second';
    expect(await errorOf(opener.again())).toBeInstanceOf(PasswordNeeded);
    now.password = null;
    await opener.again();
});

/* "Try again", after a password came or went since the page was asked for. */
test('tried again, it goes by whether the link has a password now', async () => {
    const { now, opener } = link(null);
    const { link: before } = { link: { id: 'l', workspaceId: 'w', hasPassword: false } };
    now.password = 'new';
    const first = await errorOf(opener.open(null, { link: before } as OpenAddLinkView));
    expect(first).not.toBeInstanceOf(PasswordNeeded);
    expect(await errorOf(opener.open(null))).toBeInstanceOf(PasswordNeeded);
    now.password = null;
    await opener.open('typed, and no longer needed');
    await opener.again();
});

test('a password put on a link that had none is asked for', async () => {
    const { now, opener } = link(null);
    await opener.open(null);
    now.password = 'new';
    expect(await errorOf(opener.again())).toBeInstanceOf(PasswordNeeded);
});
