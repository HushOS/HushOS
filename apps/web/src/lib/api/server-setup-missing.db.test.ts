import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * A server whose OPAQUE_SERVER_SETUP was taken out of its environment, over a database with
 * accounts made under it. Making a new setup would turn every password there into a wrong one,
 * and hide why; the server has to say what is missing and leave the database as it is.
 */

let edge: Edge;
beforeAll(async () => {
    edge = await loadEdge({}, { setup: 'database' });
    await edge.resetDatabase();
    await edge.account();
    // The account was made under a setup this database never held.
    await edge.db.delete(edge.schema.serverSecrets);
});
afterAll(() => edge.closeDatabase());

test('answers that sign-in is unavailable, tells the operator why, and makes no setup', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const startLoginRequest = randomBytes(96).toString('base64url');
    for (const email of ['someone@hush.example', 'nobody@hush.example']) {
        const reply = await edge.call('POST', '/login/start', { email, startLoginRequest });
        expect(reply.status).toBe(503);
        expect(JSON.stringify(reply.body)).not.toMatch(/password/i);
    }
    expect(said.mock.calls.flat().join(' ')).toContain('OPAQUE_SERVER_SETUP is missing');
    expect(await edge.db.select().from(edge.schema.serverSecrets)).toEqual([]);
});
