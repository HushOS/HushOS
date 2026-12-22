import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * The account's first settings key, sent just as a change of its keys ends every session. What a
 * person's other devices must see is what they see whenever their session has ended: 401, and
 * they sign in again. A 409 would send them to read a stored key that is not there.
 */

let edge: Edge;
beforeAll(async () => {
    edge = await loadEdge();
    await edge.resetDatabase();
});
afterAll(() => edge.closeDatabase());

const key = () => ({
    nonce: randomBytes(24).toString('base64url'),
    ciphertext: randomBytes(48).toString('base64url'),
});

test('a session that ended while the key was on its way is told to sign in', async () => {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    const change = await edge.db.$client.connect();
    let reply;
    try {
        await change.query('begin');
        await change.query('select 1 from users where id = $1 for update', [who.userId]);
        const saving = edge.call('PUT', '/settings-key', key(), { cookie });
        // Past the check of its session, and waiting for the account.
        await expect
            .poll(async () => {
                const { rows } = await edge.db.$client.query(
                    `select 1 from pg_stat_activity where datname = current_database()
                     and wait_event_type = 'Lock'`,
                );
                return rows.length;
            })
            .toBe(1);
        await change.query('delete from sessions where user_id = $1', [who.userId]);
        await change.query('commit');
        reply = await saving;
    } finally {
        await change.query('rollback');
        change.release();
    }
    expect(reply.status).toBe(401);
    expect(await edge.db.select().from(edge.schema.accountSettingsKeys)).toEqual([]);

    const again = (await edge.signIn(who)).session!;
    expect((await edge.call('PUT', '/settings-key', key(), { cookie: again })).status).toBe(200);
    expect((await edge.call('PUT', '/settings-key', key(), { cookie: again })).status).toBe(409);
});

/*
 * Two devices save over the same settings. The one that comes second reads again and saves once
 * more, and knows to by these words in the refusal (lib/trust/contacts.ts), as every web app
 * already open does: said another way, what it was saving is lost.
 */
test('the second of two devices saving at once hears that another device saved', async () => {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    expect((await edge.call('PUT', '/settings-key', key(), { cookie })).status).toBe(200);
    const save = () =>
        edge.call(
            'PUT',
            '/settings',
            {
                expectedVersion: 0,
                version: 2,
                nonce: randomBytes(24).toString('base64url'),
                ciphertext: randomBytes(1024 + 16).toString('base64url'),
            },
            { cookie },
        );
    expect((await save()).status).toBe(200);
    const second = await save();
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ message: expect.stringMatching(/another device/) });
});
