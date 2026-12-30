import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type * as groupKit from '../../../../../packages/groups/test/kit';
import { GROUP_WRITE_HEADER, GROUP_WRITE_HERE } from '@hushos/groups/protocol';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * A family's stand-in over HTTP and Postgres (docs/groups-design.md 3.7): asking and stopping by the routes, and
 * an app too old to say "I'm here", which counts as a manager being here with whatever it asks for.
 */
const serves = vi.hoisted(() => ({ identity: true }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: serves }));

let edge: Edge;
let kit: typeof groupKit;
beforeAll(async () => {
    edge = await loadEdge({ GROUPS_ENABLED: 'true' });
    // After loadEdge: it opens the database that chose.
    kit = await import('../../../../../packages/groups/test/kit');
});
beforeEach(async () => {
    serves.identity = true;
    await edge.resetDatabase();
});
afterAll(() => edge.closeDatabase());

const NEW = { 'hushos-client': 'web/99.0.0', [GROUP_WRITE_HEADER]: String(GROUP_WRITE_HERE) };
const OLD = { ...NEW, [GROUP_WRITE_HEADER]: String(GROUP_WRITE_HERE - 1) };
const cookies = new Map<string, string>();
async function someone() {
    const who = await edge.account();
    cookies.set(who.userId, (await edge.signIn(who)).session!);
    await edge.db.$client.query('delete from account_identities where user_id = $1', [who.userId]);
    return kit.member({ ...who, workspaceId: '' });
}
/* What `by`'s app asks for; `headers`: which app it is. */
const ask = (
    method: 'GET' | 'POST',
    path: string,
    by: groupKit.Member | null,
    headers: Record<string, string> = NEW,
    body: object = {},
) =>
    edge.call(method, path, method === 'POST' ? body : undefined, {
        cookie: by && cookies.get(by.userId)!,
        api: '/api',
        headers,
    });
/* Maya's family, whose newest list names Sam. */
async function walker() {
    const [maya, sam] = [await someone(), await someone()];
    const fam = await kit.family(maya);
    await kit.admitted(fam, sam);
    fam.h.format = 3;
    fam.h.policies = [{ name: 'standIn', value: sam.userId }];
    const { call } = await kit.nextRoster(fam, maya, kit.entries(fam.h));
    const { postRoster } = await import('@hushos/groups/server');
    await postRoster(maya.userId, fam.groupId, call);
    return { fam, maya, sam, at: `/groups/${fam.groupId}` };
}
const runs = async (groupId: string) => {
    const { rows } = await edge.db.$client.query(
        'select 1 from group_takeovers where group_id = $1 and stand_in_user_id is not null',
        [groupId],
    );
    return rows.length === 1;
};

test('the stand-in asks, the family reads it, and a manager stops it', async () => {
    const { maya, sam, at } = await walker();
    expect(await ask('POST', `${at}/takeover`, maya)).toMatchObject({
        status: 403,
        body: { code: 'forbidden' },
    });
    const asked = await ask('POST', `${at}/takeover`, sam);
    expect(asked).toMatchObject({ status: 200, body: { userId: sam.userId } });
    expect((await ask('GET', at, maya)).body.takeover).toEqual(asked.body);
    expect((await ask('GET', '/groups', maya)).body.groups[0].takeover).toEqual(asked.body);
    expect(await ask('POST', `${at}/takeover/finish`, sam)).toMatchObject({
        status: 409,
        body: { code: 'takeover-not-due', data: { readyAt: asked.body.readyAt } },
    });
    expect(await ask('POST', `${at}/takeover/stop`, maya)).toMatchObject({
        status: 200,
        body: { stopped: true },
    });
    expect(await ask('POST', `${at}/takeover`, sam)).toMatchObject({
        status: 409,
        body: { code: 'takeover-wait', data: { readyAt: asked.body.readyAt } },
    });
    expect((await ask('GET', at, sam)).body.takeover).toBeUndefined();
});

test('two tabs of a manager that both say it end it once, and once is told', async () => {
    const { fam, maya, sam, at } = await walker();
    await ask('POST', `${at}/takeover`, sam);
    const stop = () => ask('POST', `${at}/takeover/stop`, maya);
    const answers = await Promise.all([stop(), stop()]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(answers.filter(({ body }) => body.stopped)).toHaveLength(1);
    const { rows } = await edge.db.$client.query(
        "select user_id from group_takeover_notices where group_id = $1 and kind = 'stopped' order by user_id",
        [fam.groupId],
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.user_id))).toEqual(new Set([maya.userId, sam.userId]));
});

test('the hour of a deploy: a tab from before ends one by itself and goes on changing the family, the new tab beside it finds nothing left', async () => {
    const { fam, maya, sam, at } = await walker();
    await ask('POST', `${at}/takeover`, sam);
    const { call } = await kit.nextRoster(fam, maya, kit.entries(fam.h));
    expect((await ask('POST', `${at}/rosters`, maya, OLD, call)).status).toBe(200);
    expect(await runs(fam.groupId)).toBe(false);
    expect(await ask('POST', `${at}/takeover/stop`, maya)).toMatchObject({
        status: 200,
        body: { stopped: false },
    });
});

test('a manager’s old app ends it with any request, Drive’s too, and nothing else that arrives does', async () => {
    const { fam, maya, sam, at } = await walker();
    await ask('POST', `${at}/takeover`, sam);
    // Maya's own app, which says it itself; Sam's old one; a call that names no app; nobody signed in.
    expect((await ask('GET', at, maya)).status).toBe(200);
    await ask('GET', '/groups', sam, OLD);
    await ask('GET', '/groups', maya, { 'hushos-client': '' });
    await ask('GET', '/groups', null, OLD);
    expect(await runs(fam.groupId)).toBe(true);
    serves.identity = false;
    await ask('GET', '/groups', maya, OLD);
    expect(await runs(fam.groupId)).toBe(true);
    serves.identity = true;
    await ask('GET', '/drive/workspaces', maya, OLD);
    expect(await runs(fam.groupId)).toBe(false);
});

test('an old app that is refused where it asks has still been there', async () => {
    const { fam, maya, sam, at } = await walker();
    await ask('POST', `${at}/takeover`, sam);
    const { call } = await kit.nextRoster(fam, maya, kit.entries(fam.h));
    const older = { ...OLD, [GROUP_WRITE_HEADER]: '1' };
    expect((await ask('POST', `${at}/rosters`, maya, older, call)).status).toBe(426);
    expect(await runs(fam.groupId)).toBe(false);
});

test('every notice about a stand-in reaches a device as it was recorded', async () => {
    const { fam, maya, sam } = await walker();
    const { notificationsRepository } = await import('@hushos/db');
    const groupId = fam.groupId;
    const theirs = { groupId, standInUserId: sam.userId };
    const when = { ...theirs, readyAt: '2027-01-27T10:14:00.000Z' };
    const notices = [
        { kind: 'stand-in-named', data: { groupId } },
        { kind: 'takeover-asked', data: when },
        { kind: 'takeover-asked-family', data: when },
        { kind: 'takeover-soon', data: when },
        { kind: 'takeover-stopped', data: theirs },
        { kind: 'takeover-ready', data: { groupId } },
        { kind: 'takeover-done', data: theirs },
        { kind: 'takeover-done-family', data: theirs },
    ] as const;
    for (const notice of notices) {
        const { id } = (await notificationsRepository.recordEvent({
            userId: maya.userId,
            ...notice,
        }))!;
        expect(await ask('GET', `/notifications/${id}`, maya)).toMatchObject({
            status: 200,
            body: { notification: notice },
        });
    }
});
