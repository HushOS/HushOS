// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';
import { signedIn } from '@/test/drive-edge.server';

/*
 * How long earlier versions are kept, over the routes: there with DRIVE_KEEP_VERSIONS_ENABLED on, and with it off, its
 * default, a server that says nothing of it.
 */
let edge: Edge;
async function start(keep: string) {
    edge = await loadEdge({
        DRIVE_KEEP_VERSIONS_ENABLED: keep,
        DRIVE_PAST_KEYS_ENABLED: keep,
        BILLING_PROVIDER: 'none',
    });
    await edge.resetDatabase();
}
async function stop() {
    await edge.closeDatabase();
    vi.resetModules();
}
afterAll(() => vi.unstubAllEnvs());

const caller =
    (cookie: string) => async (method: 'GET' | 'PUT' | 'POST', path: string, body?: object) => {
        const answer = await edge.call(method as 'GET' | 'POST', path, body, {
            cookie,
            api: '/api/drive',
            headers: { 'hushos-client': 'web/99.0.0' },
        });
        return { status: answer.status, said: answer.body };
    };

test('off, the routes answer as routes that are not there, and nothing is said of it', async () => {
    await start('');
    onTestFinished(stop);
    const { cookie, workspaceId } = await signedIn(edge);
    const ask = caller(cookie);
    const none = await ask('GET', '/no-such-route');
    expect(none.status).toBe(501);
    const path = `/workspaces/${workspaceId}/version-time`;
    expect(await ask('GET', path)).toEqual(none);
    expect(await ask('PUT', path, { keep: '10 years' })).toEqual(none);
    expect(await ask('GET', `${path}/shorter?keep=30%20days`)).toEqual(none);
    expect((await ask('GET', '/capabilities')).said).not.toHaveProperty('keepVersions');
});

describe('on', () => {
    beforeAll(() => start('true'));
    afterAll(stop);

    test('somebody reads the time of their own drive and chooses another; of a drive they aren’t in, neither', async () => {
        const who = await signedIn(edge);
        const ask = caller(who.cookie);
        expect((await ask('GET', '/capabilities')).said.keepVersions).toBe(true);
        const path = `/workspaces/${who.workspaceId}/version-time`;
        const view = { changesAt: null, goesAt: null, mayChoose: true };
        expect(await ask('GET', path)).toEqual({
            status: 200,
            said: { chosen: '1 year', now: '1 year', ...view },
        });
        const longer = { status: 200, said: { chosen: '10 years', now: '10 years', ...view } };
        expect(await ask('PUT', path, { keep: '10 years' })).toEqual(longer);
        for (const keep of ['5 years', '', null, 30])
            expect((await ask('PUT', path, { keep })).status, String(keep)).toBe(400);
        // Chosen by a year, which doesn't count any more.
        expect(await ask('PUT', path, { keep: '30 days', shown: '1 year' })).toMatchObject({
            status: 409,
            said: { code: 'stale' },
        });
        expect(await ask('GET', path)).toEqual(longer);
        const shorter = (keep: string) =>
            ask('GET', `${path}/shorter?keep=${encodeURIComponent(keep)}`);
        expect(await shorter('30 days')).toEqual({
            status: 200,
            said: { goes: { versions: 0, bytes: '0' } },
        });
        expect((await shorter('5 years')).status).toBe(400);

        const nowhere = `/workspaces/${randomUUID()}/version-time`;
        const other = await signedIn(edge);
        for (const [method, body] of [['GET'], ['PUT', { keep: '30 days' }]] as const)
            for (const at of [nowhere, path])
                expect((await caller(other.cookie)(method, at, body)).status).toBe(404);
    });

    test('the storage page’s answer brings when the last version was replaced, and takes it back', async () => {
        const who = await signedIn(edge);
        const ask = caller(who.cookie);
        const { said } = await ask('GET', `/workspaces/${who.workspaceId}/storage`);
        expect(said.removableUpTo).toBeNull();
        const remove = (body: object) =>
            ask('POST', `/workspaces/${who.workspaceId}/versions/discard-superseded`, body);
        const done = { status: 200, said: { purged: 0, remaining: 0, removable: 0 } };
        // As released apps ask, and as those that know the time do.
        expect(await remove({})).toEqual(done);
        expect(await remove({ upTo: '2026-12-30T09:00:00.123456Z' })).toEqual(done);
        expect((await remove({ upTo: 'yesterday' })).status).toBe(400);
    });

    test('so it does for the Trash: what it never said is refused, and not taken for nothing said', async () => {
        const who = await signedIn(edge);
        const ask = caller(who.cookie);
        const { said } = await ask('GET', `/workspaces/${who.workspaceId}/storage`);
        expect(said.trashUpTo).toBeNull();
        const empty = (body: object) =>
            ask('POST', `/workspaces/${who.workspaceId}/trash/empty`, body);
        const done = { status: 200, said: { purged: 0, remaining: 0 } };
        expect(await empty({})).toEqual(done);
        expect(await empty({ upTo: '4711' })).toEqual(done);
        for (const upTo of [null, '', '-1', '1e3', '2026-12-30T09:00:00.123000Z', 1])
            expect(await empty({ upTo }), String(upTo)).toMatchObject({
                status: 400,
                said: { code: 'invalid' },
            });
    });
});
