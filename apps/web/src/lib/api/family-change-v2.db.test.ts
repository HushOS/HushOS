import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type * as groupKit from '../../../../../packages/groups/test/kit';
import type { rotationsRepository } from '@hushos/db';
import { GROUP_WRITE_HEADER, GROUP_WRITE_PROTOCOL } from '@hushos/groups/protocol';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * A family folder's own key change over HTTP and Postgres, by a manager whose account moves to version 3 keys:
 * its call goes again as the very same bytes, also after the upgrade, and from then on is signed in version 2.
 */
let edge: Edge;
let kit: typeof groupKit;
let rotations: typeof rotationsRepository;

beforeAll(async () => {
    edge = await loadEdge({ GROUPS_ENABLED: 'true' });
    // After loadEdge: they open the database that chose.
    ({ rotationsRepository: rotations } = await import('@hushos/db'));
    kit = await import('../../../../../packages/groups/test/kit');
});
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

type Member = groupKit.Member;
const cookies = new Map<string, string>();
async function someone() {
    const who = await edge.account();
    cookies.set(who.userId, (await edge.signIn(who)).session!);
    await edge.db.$client.query('delete from account_identities where user_id = $1', [who.userId]);
    return kit.member({ ...who, workspaceId: '' });
}
/* A family of its manager and one more. */
async function two() {
    const [manager, other] = [await someone(), await someone()];
    const fam = await kit.family(manager);
    await kit.admitted(fam, other);
    return { fam, manager, other };
}
/* The folder's next key, by its manager's device: for everybody, or without who is removed. */
async function change(
    { fam, manager, other }: Awaited<ReturnType<typeof two>>,
    /* `lockedBy`: whose keys the folder's own record is signed with, if not the ones of now. */
    how: { removes?: boolean; from?: number; lockedBy?: Member['who'] } = {},
) {
    const { removes = false, from = 1, lockedBy = manager.who } = how;
    const rotation = await kit.rotationWire(fam.areaId, lockedBy, from);
    const entry = kit.entries(fam.h).find(({ userId }) => userId === other.userId)!;
    const { at, call } = await kit.nextRoster(
        fam,
        manager,
        removes ? kit.withEntry(fam.h, { ...entry, status: 'left' }) : kit.entries(fam.h),
        { areas: [await kit.nextAreaRow(fam.areaId, from + 1)] },
    );
    const grants = [];
    for (const { who } of removes ? [manager] : [manager, other])
        grants.push(await kit.grantWire(fam.groupId, fam.areaId, from + 1, manager.who, who, at));
    return { ...call, rotation, grants };
}
const post = (by: Member, path: string, body: object) =>
    edge.call('POST', path, body, {
        cookie: cookies.get(by.userId)!,
        api: '/api',
        headers: {
            'hushos-client': 'web/99.0.0',
            [GROUP_WRITE_HEADER]: String(GROUP_WRITE_PROTOCOL),
        },
    });
/* The very bytes of a removal, as often as they are sent. */
async function removal(at: Awaited<ReturnType<typeof two>>, more: object = {}) {
    const { rotation, ...call } = await change(at, { removes: true });
    const body = { ...call, rotations: [rotation], ...more };
    return () =>
        post(at.manager, `/groups/${at.fam.groupId}/members/${at.other.userId}/remove`, body);
}
const rotate = ({ fam, manager }: Awaited<ReturnType<typeof two>>, body: object) =>
    post(manager, `/groups/${fam.groupId}/areas/${fam.areaId}/rotations`, body);
/* The manager's new keys go on the member list, signed with those it still names. */
async function foldIn({ fam, manager }: Awaited<ReturnType<typeof two>>, before: Member['who']) {
    const members = kit.withEntry(fam.h, manager.who.entry(kit.ORGANIZER));
    const { call } = await kit.nextRoster(fam, { ...manager, who: before }, members);
    expect((await post(manager, `/groups/${fam.groupId}/rosters`, call)).status).toBe(200);
}

const nodes = async () => edge.db.select().from(edge.schema.driveNodes);
const topOf = async ({ areaId }: { areaId: string }) =>
    (await nodes()).find((node) => node.workspaceId === areaId && !node.parentId)!;
const isIn = async (groupId: string, { userId }: Member) => {
    const { rows } = await edge.db.$client.query(
        "select 1 from group_memberships where group_id = $1 and user_id = $2 and state = 'active'",
        [groupId, userId],
    );
    return rows.length === 1;
};

test('a removal that never arrived lands after the upgrade as it was signed before', async () => {
    const at = await two();
    const [send, before] = [await removal(at), await topOf(at.fam)];
    await kit.upgradeIdentity(at.manager);
    expect((await send()).status).toBe(200);
    expect(await isIn(at.fam.groupId, at.other)).toBe(false);
    expect(await topOf(at.fam)).toMatchObject({
        metadataSignerId: at.manager.userId,
        metadataSignature: null,
        metadataOriginSignature: before.metadataSignature,
    });
});

test('one that had landed is answered so when it comes again after the upgrade', async () => {
    const at = await two();
    const send = await removal(at);
    const first = await send();
    expect(first.status).toBe(200);
    const top = await topOf(at.fam);
    await kit.upgradeIdentity(at.manager);
    const again = await send();
    expect(again).toMatchObject({ status: 200, body: { ...first.body, replayed: true } });
    expect(await topOf(at.fam)).toEqual(top);
});

test('a removal says what becomes of the links for adding files they made', async () => {
    const at = await two();
    const { addLinkInput } = await import('../../../../../packages/db/test/helpers');
    const { driveAddLinks } = edge.schema;
    const top = await topOf(at.fam);
    const link = () => ({
        ...addLinkInput({
            workspaceId: at.fam.areaId,
            nodeId: top.id,
            makerUserId: at.other.userId,
        }),
        document: undefined,
    });
    const [kept, stopped, unnamed] = [link(), link(), link()];
    await edge.db.insert(driveAddLinks).values([kept, stopped, unnamed]);
    const send = await removal(at, { addLinks: { keep: [kept.id], stop: [stopped.id] } });
    expect((await send()).status).toBe(200);
    const rows = await edge.db.select().from(driveAddLinks);
    const now = Object.fromEntries(
        rows.map(({ id, choice, revokedAt }) => [id, revokedAt ? 'ended' : choice]),
    );
    expect(now).toEqual({ [kept.id]: null, [stopped.id]: 'ended', [unnamed.id]: 'removed' });
});

test('one signed in version 1 beside a list by the keys of now is refused, and says why', async () => {
    const at = await two();
    const before = at.manager.who;
    await kit.upgradeIdentity(at.manager);
    await foldIn(at, before);
    const refused = await rotate(at, await change(at, { lockedBy: before }));
    expect(refused).toMatchObject({
        status: 400,
        body: { code: 'bad-signature', data: { identity: 'upgraded' } },
    });
    expect((await topOf(at.fam)).metadataRekeySignature).toBeNull();
});

test('from then on the folder’s record is locked in version 2, its writer’s beside it', async () => {
    const at = await two();
    const before = at.manager.who;
    const written = (await topOf(at.fam)).metadataSignature;
    await kit.upgradeIdentity(at.manager);
    await foldIn(at, before);
    const good = await change(at);
    const { halves, ...rotation } = good.rotation;
    expect(halves).toBeDefined();
    const bare = await rotate(at, { ...good, rotation });
    expect(bare).toMatchObject({ status: 400, body: { code: 'invalid' } });
    expect((await rotate(at, good)).status).toBe(200);
    const top = await topOf(at.fam);
    expect(top.metadataSignature).toBeNull();
    expect(top.metadataRekeySignature).toHaveLength(76);
    expect(top.metadataOriginSignature).toEqual(written);
    // Once more, over the record a key change has kept already.
    const { targetEpoch } = (await rotations.getRotation(at.fam.areaId, top.id))!;
    const run = { workspaceId: at.fam.areaId, rootId: top.id, targetEpoch };
    expect(await rotations.finishRotation(run)).toBe(true);
    expect((await rotate(at, await change(at, { from: 2 }))).status).toBe(200);
    expect((await topOf(at.fam)).metadataOriginSignature).toEqual(written);
    const { rows } = await edge.db.$client.query('select 1 from drive_signature_halves');
    expect(rows).toHaveLength(2);
});
