// @vitest-environment node
import { treaty } from '@elysia/eden';
import type { RosterCallBody } from '@hushos/crypto';
import { parseRoster } from '@hushos/crypto/groups';
import { describe, expect, test, vi } from 'vitest';
import type { Api } from '@/lib/api.server';
import { createGroupsApi, GroupApiError } from './api';
import type { GroupContext } from './context';
import { keepRemoval, keptRemovals, loadRemovals, type FamilyEntry } from './kept-removals';
import { createFamily, stageChange } from './outbox';
import {
    continueRemovals,
    foldIn,
    removeMember,
    repairPreviousRoots,
    replaceKeys,
    runDue,
} from './removal';
import { ALICE, BOB, CAROL, familyServer } from './server-testkit';
import { joinStatus } from './join';
import { syncAll, syncGroup } from './sync';
import { bytes } from './worker-testkit';
import { noAnswer, refusal } from './test-harness';

/*
 * Removal, leaving's other half and key changes (1c step 7), against the real
 * crypto worker and a server that keeps and serves what the routes would
 * (server-testkit.ts). What is checked is what reaches the server: in what
 * order, with which roster bytes, and with rotations the worker built from
 * what route 29, the epochs route and the documents route served, rebuilt on
 * every answer that says a folder moved and never with another roster.
 */

/*
 * Each test builds whole families through the real crypto worker (ML-KEM and Ed25519 keys,
 * sealed rosters): about half a second here, ten times that on a loaded CI runner.
 */
vi.setConfig({ testTimeout: 30_000 });

type Server = Awaited<ReturnType<typeof familyServer>>;

/* Alice's family with Bob (and Carol when asked) let in, all synced on Alice's device. */
async function family(
    options: {
        bobRoles?: ('members' | 'billing')[];
        carol?: boolean;
        carolRoles?: ('members' | 'billing')[];
    } = {},
) {
    const server = await familyServer();
    const ctx = await server.device();
    const { groupId, outcome } = await createFamily(ctx, 'Lindqvist');
    expect(outcome.status).toBe('landed');
    const admit = async (userId: string, roles: ('members' | 'billing')[] = []) => {
        const who = server.people[userId as typeof BOB];
        const staged = await stageChange(ctx, groupId, {
            kind: 'admit',
            userId,
            served: who.served,
            roles: [],
        });
        expect(staged).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
        // Roles never come with the admission: a role change of their own (the testkit's device
        // holds a verified pin of everyone).
        if (roles.length > 0)
            expect(await stageChange(ctx, groupId, { kind: 'roles', userId, roles })).toMatchObject(
                {
                    status: 'sent',
                    outcome: { status: 'landed' },
                },
            );
    };
    await admit(BOB, options.bobRoles);
    if (options.carol) await admit(CAROL, options.carolRoles);
    return { server, ctx, groupId, workspaceId: server.workspaceId() };
}

/* Their entry on the member list as the server has it: what the page shows a manager who presses Remove. */
async function entryOf(ctx: GroupContext, groupId: string, userId: string) {
    const { statement } = (await ctx.api.rosters(groupId, 0)).rosters.at(-1)!;
    return parseRoster(bytes(statement)).members.find((member) => member.userId === userId)!;
}
/* Remove from family, pressed on the member list as it is now. */
const remove = async (
    ctx: GroupContext,
    groupId: string,
    userId: string,
    options: Partial<Parameters<typeof removeMember>[2]> = {},
) =>
    removeMember(ctx, groupId, {
        confirmed: await entryOf(ctx, groupId, userId),
        first: 'Bob',
        family: 'Lindqvist',
        ...options,
    });
/* No answer to a call, however often it is sent within one go. */
const silent = (server: Server, route: string) => {
    for (let at = 0; at < 4; at++) server.answer(route, noAnswer());
};
const stateOf = async (ctx: GroupContext, groupId: string, userId: string) =>
    (await entryOf(ctx, groupId, userId)).status;
const LATER = {
    status: 'pending',
    message: 'This isn’t finished. HushOS carries on the next time you open Lindqvist.',
};
/* The removals signed: a call sent again is the same one. */
const signedRemovals = (server: Server) =>
    new Set(server.sent('remove').map((call) => JSON.stringify(call.roster.statement))).size;
/* What a removal nobody waits on says (GroupContext.removalEnded). */
const hears = (ctx: GroupContext) => {
    const said: [string, boolean][] = [];
    ctx.removalEnded = (words, removed) => void said.push([words, removed]);
    return said;
};

const rostersOf = (calls: RosterCallBody[]) => calls.map((call) => call.roster.statement);
const statusOf = (call: RosterCallBody, userId: string) =>
    parseRoster(bytes(call.roster.statement)).members.find((m) => m.userId === userId)?.status;
const rotationsOf = (call: RosterCallBody) => [
    ...(call.rotations ?? []),
    ...(call.rotation ? [call.rotation] : []),
];

/* A tags document sealed under the folder's current key, as a member's Tags would store it. */
async function tags(server: Server, ctx: GroupContext, workspaceId: string, version: number) {
    const { envelope } = await ctx.rpc(
        'driveSealDocument' as never,
        {
            workspaceId,
            kind: 'tags',
            version,
            document: { version: 2, tags: [], items: {} },
        } as never,
    );
    server.areas.get(workspaceId)!.documents.set('tags', { version, envelope });
}

describe('removing someone: hold, finish, remove', () => {
    test('the hold comes first, a running walk is finished next, and only then the removal, with every folder rotated and Bob left', async () => {
        const { server, ctx, groupId, workspaceId } = await family({ carol: true });
        // A walk is running in the folder (a holder's Drive rotation, say).
        server.areas.get(workspaceId)!.rotation = {
            id: 'run-1',
            nodeId: 'root',
            targetEpoch: 50,
        };
        const steps: string[] = [];
        const outcome = await remove(ctx, groupId, BOB, {
            family: 'Lindqvist',
            onStep: (step) => steps.push(step),
        });
        expect(outcome).toEqual({ status: 'removed' });
        expect(steps).toEqual(['hold', 'finish', 'remove']);
        const order = server.log
            .map((entry) => entry.route)
            .filter((route) => ['hold', 'walk', 'remove'].includes(route));
        // Placed, placed again before the walk, and again right before the call is built.
        expect(order).toEqual(['hold', 'hold', 'walk', 'hold', 'remove']);
        const [call] = server.sent('remove');
        // The removal's own rotation keeps the top folder's record as its writer's: re-keyed, with
        // no legacy signature beside it that could claim it as Alice's.
        const rotated = rotationsOf(call!)[0]!.root.rotated!;
        expect(rotated.metadataRekey).toMatchObject({
            originKeyEnvelope: expect.any(String),
            signature: expect.any(String),
        });
        expect(rotated.metadataSignature).toBeNull();
        expect(statusOf(call!, BOB)).toBe('left');
        expect(statusOf(call!, CAROL)).toBe('active');
        // Every folder rotated, under the top folder route 29 served, at a freshly drawn epoch.
        expect(rotationsOf(call!).map((rotation) => rotation.workspaceId)).toEqual([workspaceId]);
        expect(rotationsOf(call!)[0]!.toVersion).toBe(2);
        // The new key goes to those who remain, the remover included, and never to Bob.
        const grantees = (call!.grants ?? []).map((grant) => grant.granteeUserId).sort();
        expect(grantees).toEqual([ALICE, CAROL].sort());
        // Alice's device took it from what the server serves: Bob is left on her committed chain.
        const synced = await syncGroup(ctx, groupId);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        expect(synced.view.members.find((m) => m.userId === BOB)?.status).toBe('left');
        expect(synced.view.areas[workspaceId]).toBe(2);
        // The folder opened at its new key version, its top folder listed under it: writable.
        expect(synced.areas[0]).toMatchObject({ write: 'writable', name: 'Family' });
    });

    test('each folder’s list of shares is read once Bob is paused and while he is still a member, so what he shared outlives him', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const seen: { held: boolean; removed: boolean; bob: string | undefined }[] = [];
        ctx.rotations = {
            ...ctx.rotations!,
            seeShares: async (_id, view) => {
                const routes = server.log.map((entry) => entry.route);
                seen.push({
                    held: routes.includes('hold'),
                    removed: routes.includes('remove'),
                    bob: view.members.find((member) => member.userId === BOB)?.status,
                });
                return 'seen';
            },
        };
        expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
            status: 'removed',
        });
        // Before the hold he could still list more; after the roster nothing read is from before it.
        expect(seen).toEqual([{ held: true, removed: false, bob: 'active' }]);
    });

    test('a list read is made again under a hold placed again when it took so long the first could have run out', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const order: string[] = [];
        let clock = Date.now();
        const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
        try {
            ctx.rotations = {
                ...ctx.rotations!,
                seeShares: async () => {
                    order.push(
                        `read after ${server.log.filter((entry) => entry.route === 'hold').length} holds`,
                    );
                    // The first read outlasts what a hold is trusted for.
                    if (order.length === 1) clock += 11 * 60_000;
                    return 'seen';
                },
            };
            expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
                status: 'removed',
            });
        } finally {
            now.mockRestore();
        }
        // Read under a hold placed right before it, each time.
        expect(order).toEqual(['read after 2 holds', 'read after 3 holds']);
    });

    test('a hold is counted from when it was asked for: one whose answer took too long is placed again', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const holding: (boolean | undefined)[] = [];
        let clock = Date.now();
        const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
        try {
            const place = ctx.api.hold;
            let holds = 0;
            ctx.api = {
                ...ctx.api,
                hold: async (...asked) => {
                    const placed = await place(...asked);
                    // The one the lists are read under: on the server long before its answer gets here.
                    if (++holds === 2) clock += 11 * 60_000;
                    return placed;
                },
            };
            ctx.rotations = {
                ...ctx.rotations!,
                seeShares: async (_id, _view, holds) => {
                    holding.push(holds?.());
                    return 'seen';
                },
            };
            expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
                status: 'removed',
            });
        } finally {
            now.mockRestore();
        }
        expect(holding).toEqual([false, true]);
        expect(server.sent('remove')).toHaveLength(1);
    });

    test('a server that keeps every read past its hold can’t keep him in, and nothing read then is told as under it', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const holding: (boolean | undefined)[] = [];
        let clock = Date.now();
        const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
        try {
            ctx.rotations = {
                ...ctx.rotations!,
                seeShares: async (_id, _view, holds) => {
                    clock += 11 * 60_000;
                    holding.push(holds?.());
                    return 'seen';
                },
            };
            expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
                status: 'removed',
            });
        } finally {
            now.mockRestore();
        }
        expect(holding).toEqual([false, false, false]);
        expect(server.sent('remove')).toHaveLength(1);
    });

    test('a removal that stopped while its call was built again is said to go on, and does, never as a failure', async () => {
        const { server, ctx, groupId, workspaceId } = await family({ carol: true });
        server.answer(
            'remove',
            refusal(409, 'rotating', {
                workspaceId,
                rotationId: 'run-2',
                nodeId: 'root',
                targetEpoch: 60,
            }),
        );
        ctx.rotations = {
            ...ctx.rotations!,
            // The next hold, placed for the walk the server names, is refused.
            seeShares: async () => {
                server.answer('hold', refusal(409, 'held'));
                return 'seen';
            },
        };
        expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
            status: 'pending',
            message: 'This isn’t finished. HushOS carries on the next time you open Lindqvist.',
        });
        // Its call is kept, and the next sync sends it.
        const again = await syncGroup(ctx, groupId);
        if (again.status !== 'accepted') throw new Error(again.status);
        expect(again.view.members.find((m) => m.userId === BOB)?.status).toBe('left');
    });

    test('someone who left without being marked left yet is marked first, and lists read while anyone leaves count for nothing', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        // Carol leaves; nobody has marked her left. Then Alice removes Bob.
        server.departures.push(CAROL);
        const read: (string | undefined)[] = [];
        ctx.rotations = {
            ...ctx.rotations!,
            seeShares: async (_id, view) => {
                read.push(view.members.find((member) => member.userId === CAROL)?.status);
                // Somebody leaves while the first read is under way.
                return read.length === 1 ? 'left' : 'seen';
            },
        };
        expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
            status: 'removed',
        });
        // Never read while the member list still says Carol is in, and read again once it counted for nothing.
        expect(read).toEqual(['left', 'left']);
        expect(server.sent('remove')).toHaveLength(1);
    });

    const pro = { id: 'sub_pro', name: 'Family Pro', standing: 'paused' as const };

    test('Bob pays for a plan that gives nothing: asked first, before any demotion, hold or walk; then the call carries its id', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'] });
        server.lapsedPlans.push(pro);
        // Even with Bob to be demoted first: nothing is changed before the question.
        expect(await remove(ctx, groupId, BOB, { demoteFirst: true })).toMatchObject({
            status: 'ends-lapsed',
            plans: [pro],
        });
        expect(
            server.log.map((entry) => entry.route).filter((route) => route !== 'remove-preview'),
        ).not.toContain('hold');
        // Only the role change that made Bob a manager in setting up.
        expect(server.sent('member')).toHaveLength(1);
        expect(server.sent('remove')).toEqual([]);
        // Confirmed by id: the call carries it, and Bob is removed.
        expect(
            await remove(ctx, groupId, BOB, { demoteFirst: true, endsLapsed: [pro.id] }),
        ).toEqual({ status: 'removed' });
        expect(server.sent('remove').at(-1)).toMatchObject({ endsLapsed: [pro.id] });
    });

    test('a plan the server names at the removal itself (one since the question) is asked about, nothing changed', async () => {
        const { server, ctx, groupId } = await family();
        server.answer('remove', refusal(409, 'ends-lapsed', { plans: [pro] }));
        expect(await remove(ctx, groupId, BOB)).toMatchObject({
            status: 'ends-lapsed',
            plans: [pro],
        });
        expect(server.sent('remove').map((call) => 'endsLapsed' in call)).toEqual([false]);
    });

    test('a removal that cannot place its hold sends nothing: another manager paused us, or Bob did', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'] });
        server.answer('hold', refusal(409, 'held'));
        // Route 3 lists who holds whom: Bob holds Alice.
        server.holds.push({ userId: ALICE, heldBy: BOB });
        expect(await remove(ctx, groupId, BOB)).toEqual({
            status: 'held',
            heldBy: BOB,
            targetManages: true,
        });
        server.holds.length = 0;
        expect(server.sent('remove')).toEqual([]);
        expect(server.walked).toEqual([]);
        // The way out: stop Bob managing (a succession, no rotation), then hold, then remove.
        const steps: string[] = [];
        const outcome = await remove(ctx, groupId, BOB, {
            demoteFirst: true,
            onStep: (step) => steps.push(step),
        });
        expect(outcome).toEqual({ status: 'removed' });
        // No walk was running, so no earlier key change is said to be finished.
        expect(steps).toEqual(['demote', 'hold', 'remove']);
        const demotion = server.sent('member').at(-1);
        expect(demotion!.succession).toBeDefined();
        expect(rotationsOf(demotion!)).toEqual([]);
        // After the role change that made Bob a manager in setting up.
        const order = server.log
            .map((entry) => entry.route)
            .filter((route) => ['member', 'hold', 'remove'].includes(route));
        expect(order).toEqual(['member', 'hold', 'member', 'hold', 'hold', 'remove']);
    });

    test('a third manager’s pause is said as theirs, and a demotion that did not end it offers nothing more', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'] });
        // Carol paused Alice, not Bob: the hold answers held even after Bob stops managing.
        server.holds.push({ userId: ALICE, heldBy: CAROL });
        server.answer('hold', refusal(409, 'held'));
        expect(await remove(ctx, groupId, BOB)).toEqual({
            status: 'held',
            heldBy: CAROL,
            targetManages: true,
        });
        server.answer('hold', refusal(409, 'held'));
        // Demoted anyway: read again afterwards, Bob no longer manages, so nothing offers it again.
        expect(await remove(ctx, groupId, BOB, { demoteFirst: true })).toEqual({
            status: 'held',
            heldBy: CAROL,
            targetManages: false,
        });
        expect(server.sent('remove')).toEqual([]);
        // Route 3 naming nobody (or more than one hold of Alice): nobody is named.
        server.holds.length = 0;
        server.answer('hold', refusal(409, 'held'));
        expect(await remove(ctx, groupId, BOB)).toMatchObject({ heldBy: null });
    });

    test('the hold is placed again before each folder’s finish walk', async () => {
        const { server, ctx, groupId } = await family();
        const added = await stageChange(ctx, groupId, { kind: 'area', name: 'Photos' });
        expect(added).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
        for (const area of server.areas.values())
            area.rotation = { id: `run-${area.workspaceId}`, nodeId: 'root', targetEpoch: 90 };
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'removed' });
        const order = server.log
            .map((entry) => entry.route)
            .filter((route) => ['hold', 'walk', 'remove'].includes(route));
        expect(order).toEqual(['hold', 'hold', 'walk', 'hold', 'walk', 'hold', 'remove']);
    });

    test('a refused hold renewal stops the removal: it says so and sends nothing', async () => {
        // Another manager paused Alice between the first hold and the renewal before the walk.
        const next = await family({ carol: true });
        next.server.areas.get(next.workspaceId)!.rotation = {
            id: 'run-x',
            nodeId: 'root',
            targetEpoch: 90,
        };
        next.server.holds.push({ userId: ALICE, heldBy: CAROL });
        // The first hold lands; the renewal before the walk is refused.
        const hold = next.server.api.hold.bind(next.server.api);
        let holds = 0;
        next.server.api.hold = (async (group: string, user: string) => {
            if (++holds === 2) throw refusal(409, 'held');
            return hold(group, user);
        }) as typeof hold;
        expect(await remove(next.ctx, next.groupId, BOB)).toEqual({
            status: 'held',
            heldBy: CAROL,
            targetManages: false,
        });
        expect(next.server.walked).toEqual([]);
        expect(next.server.sent('remove')).toEqual([]);
    });

    test('the hold is placed again before every build of the call, rebuilds included', async () => {
        const { server, ctx, groupId } = await family();
        server.answer('remove', refusal(409, 'epoch-stale'));
        server.answer('remove', refusal(409, 'root-moved'));
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'removed' });
        const order = server.log
            .map((entry) => entry.route)
            .filter((route) => ['hold', 'area-root', 'remove'].includes(route));
        // Every read of the folders, and so every call built from it, comes right after a hold.
        expect(order).toEqual([
            'hold',
            'hold',
            'area-root',
            'remove',
            'hold',
            'area-root',
            'remove',
            'hold',
            'area-root',
            'remove',
        ]);
    });

    test('members-changed while they are still in the family is never said as them being gone', async () => {
        const { server, ctx, groupId } = await family();
        server.answer('hold', refusal(409, 'members-changed', { reason: 'target' }));
        // Bob is still active on the member list read again: the family changed, and the remover looks again.
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'moved' });
        expect(server.sent('remove')).toEqual([]);
    });

    test('someone no longer active is not removed again', async () => {
        const { server, ctx, groupId } = await family();
        const other = await server.device();
        expect((await syncGroup(other, groupId)).status).toBe('accepted');
        // Another of Alice's devices removes Bob between this one's read and its hold.
        const hold = ctx.api.hold.bind(ctx.api);
        let raced = false;
        vi.spyOn(ctx.api, 'hold').mockImplementation(async (group, user) => {
            if (raced) return hold(group, user);
            raced = true;
            expect(await remove(other, groupId, BOB)).toEqual({ status: 'removed' });
            throw refusal(409, 'members-changed', { reason: 'target' });
        });
        const removals = server.sent('remove').length;
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'changed' });
        expect(server.sent('remove').length).toBe(removals + 1);
    });
});

/*
 * What a manager was told goes on does, by itself, and nothing else ever removes anyone: not a press
 * from before somebody left and came back, nor a removal that was said to have ended.
 */
describe('a removal kept on this device', () => {
    test('a demotion without an answer: the removal goes on by itself, and says it once', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'], carol: true });
        const said = hears(ctx);
        silent(server, 'member');
        expect(await remove(ctx, groupId, BOB, { demoteFirst: true })).toEqual(LATER);
        expect(server.sent('remove')).toEqual([]);
        expect(await syncGroup(ctx, groupId)).toMatchObject({ status: 'accepted' });
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(await continueRemovals(ctx, groupId, 'Lindqvist')).toBe(true);
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
        expect(said).toEqual([['Bob is no longer in Lindqvist.', true]]);
        expect(await continueRemovals(ctx, groupId, 'Lindqvist')).toBe(false);
        expect(said).toHaveLength(1);
    });

    test('a page in the place of the server’s answer: he is never said to be out, and the removal goes on by itself', async () => {
        const { ctx, groupId } = await family();
        const said = hears(ctx);
        const fetcher = async () =>
            new Response('<!doctype html><title>Sign in</title>', {
                headers: { 'content-type': 'text/html' },
            });
        const elsewhere = createGroupsApi(
            () => treaty<Api>('http://hushos.test', { fetcher: fetcher as never }).api,
        );
        const sent = vi.spyOn(ctx.api, 'removeMember').mockImplementation(elsewhere.removeMember);
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        sent.mockRestore();
        await syncGroup(ctx, groupId);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
        expect(said).toEqual([['Bob is no longer in Lindqvist.', true]]);
    });

    test('no answer to the very first question: kept, and it goes on by itself', async () => {
        const { server, ctx, groupId } = await family();
        server.answer('remove-preview', noAnswer());
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test('somebody else’s leaving met by the demotion: it waits for that, and goes on by itself', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'], carol: true });
        server.answer('member', refusal(409, 'left-due', { userIds: [CAROL] }));
        expect(await remove(ctx, groupId, BOB, { demoteFirst: true })).toEqual(LATER);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test('one that goes on by itself while the family keeps changing is kept for the next time', async () => {
        const { server, ctx, groupId } = await family();
        const said = hears(ctx);
        server.answer('hold', noAnswer());
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        for (let at = 0; at < 3; at++) server.answer('remove', refusal(409, 'stale'));
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(said).toEqual([]);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
        expect(said).toHaveLength(1);
    });

    /* Kept where nothing was signed yet: the pause got no answer. */
    async function keptUnsigned(options: Parameters<typeof family>[0] = {}) {
        const made = await family({ carol: true, ...options });
        made.server.answer('hold', noAnswer());
        expect(await remove(made.ctx, made.groupId, BOB)).toEqual(LATER);
        return { ...made, said: hears(made.ctx) };
    }
    const DAY = 24 * 60 * 60_000;
    /* This device's clock, `ms` after the removal was confirmed. */
    const START = Date.parse('2026-10-17T12:00:00.000Z');
    const later = (ctx: GroupContext, ms: number) => {
        ctx.now = () => new Date(START + ms);
    };

    test('one nobody finished in three days is let go of, and said once', async () => {
        const { server, ctx, groupId, said } = await keptUnsigned();
        later(ctx, 3 * DAY + 60_000);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([
            ['Bob wasn’t removed from Lindqvist. Remove them again if you still want to.', false],
        ]);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(server.sent('remove')).toEqual([]);
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
        // Asked for again, it is a new confirmation.
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'removed' });
    });

    test('until then it goes on, however often it stopped on the way', async () => {
        const { server, ctx, groupId } = await keptUnsigned();
        later(ctx, 3 * DAY - 60_000);
        server.answer('hold', noAnswer());
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test('stopping again doesn’t start the three days anew', async () => {
        const { server, ctx, groupId, said } = await keptUnsigned();
        later(ctx, 2 * DAY);
        server.answer('hold', noAnswer());
        await continueRemovals(ctx, groupId, 'Lindqvist');
        later(ctx, 4 * DAY);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toHaveLength(1);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
    });

    test('pressed again, the three days start from that press', async () => {
        const { server, ctx, groupId } = await keptUnsigned();
        later(ctx, 2 * DAY);
        server.answer('hold', noAnswer());
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        later(ctx, 4 * DAY);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test('so do they where the plans it ends were confirmed on a sheet left open', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const pro = { id: 'sub_pro', name: 'Family Pro', standing: 'paused' as const };
        server.answer('remove', refusal(409, 'ends-lapsed', { plans: [pro] }));
        const confirmed = await entryOf(ctx, groupId, BOB);
        const addLinks = { keep: ['class'], stop: ['trip'] };
        const asked = await remove(ctx, groupId, BOB, { addLinks });
        if (asked.status !== 'ends-lapsed') throw new Error(asked.status);
        later(ctx, 4 * DAY);
        server.answer('hold', noAnswer());
        expect(
            await remove(ctx, groupId, BOB, {
                confirmed,
                endsLapsed: [pro.id],
                carried: asked.carried,
            }),
        ).toEqual(LATER);
        later(ctx, 5 * DAY);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
        // What was chosen for their links is said however late it goes.
        expect(server.sent('remove').at(-1)).toMatchObject({ addLinks });
    });

    test('a signed removal without an answer is asked about however old it is', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        silent(server, 'remove');
        const addLinks = { keep: [], stop: ['trip'] };
        expect(await remove(ctx, groupId, BOB, { addLinks })).toEqual(LATER);
        later(ctx, 30 * DAY);
        // Still no answer: kept, and nothing said.
        silent(server, 'remove');
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([]);
        expect(await ctx.store.removals(ALICE, groupId)).toHaveLength(1);
        for (let at = 0; at < 4 && !said.length; at++) await syncGroup(ctx, groupId);
        expect(said).toEqual([['Bob is no longer in Lindqvist.', true]]);
        expect(signedRemovals(server)).toBe(1);
        expect(server.sent('remove').every((call) => 'addLinks' in call)).toBe(true);
    });

    test('what was chosen for the links of somebody who left meanwhile is done all the same, once there is an answer', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const addLinks = { keep: ['class'], stop: ['trip'] };
        const asked: unknown[][] = [];
        let open = { ctx, groupId };
        const departures: (number | undefined)[] = [];
        let answers = false;
        const settleLinks = async (...of: unknown[]) => {
            asked.push(of);
            // Kept with it before anything is asked: the tab may close now.
            const [kept] = (await loadRemovals(open.ctx, open.groupId)).removals;
            departures.push(kept?.out?.left);
            if (!answers) throw new TypeError('network');
            return [];
        };
        ctx.settleLinks = settleLinks;
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB, { addLinks })).toEqual(LATER);
        // Told with the call, had it landed: nothing is left to do.
        for (let at = 0; at < 4 && (await ctx.store.removals(ALICE, groupId)).length; at++)
            await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(asked).toEqual([]);

        const again = await family({ carol: true });
        open = again;
        again.ctx.settleLinks = settleLinks;
        again.server.departures.push(BOB);
        expect(await remove(again.ctx, again.groupId, BOB, { addLinks })).toEqual({
            status: 'removed',
        });
        expect(asked).toEqual([[expect.any(Array), addLinks]]);
        expect(departures).toEqual([expect.any(Number)]);
        // No removal any more: somebody let in again isn't taken out by it.
        expect(await keptRemovals(again.ctx, again.groupId)).toEqual([]);
        answers = true;
        await continueRemovals(again.ctx, again.groupId, 'Lindqvist');
        await continueRemovals(again.ctx, again.groupId, 'Lindqvist');
        expect(asked).toHaveLength(2);

        // Let in again and gone another time before that: nothing of it is done to what they left behind then.
        answers = false;
        const later = await family({ carol: true });
        open = later;
        later.ctx.settleLinks = settleLinks;
        later.server.departures.push(BOB);
        await remove(later.ctx, later.groupId, BOB, { addLinks });
        const [kept] = (await loadRemovals(later.ctx, later.groupId)).removals;
        const out = { ...kept!.out!, left: kept!.out!.left! - 1 };
        await keepRemoval(later.ctx, later.groupId, { ...kept!, out });
        answers = true;
        await continueRemovals(later.ctx, later.groupId, 'Lindqvist');
        expect(asked).toHaveLength(3);
        expect(await later.ctx.store.removals(ALICE, later.groupId)).toEqual([]);
    });

    test('refused for now after three days, that old removal isn’t signed anew', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        later(ctx, 4 * DAY);
        server.answer('remove', refusal(409, 'busy'));
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(signedRemovals(server)).toBe(1);
        expect(said).toHaveLength(1);
    });

    test('whoever confirmed it stops managing the family: let go of, said once, and not made when they manage it again', async () => {
        const { server, ctx, groupId, said } = await keptUnsigned({ carolRoles: ['members'] });
        const carol = await server.deviceOf(CAROL);
        server.as(CAROL);
        expect((await joinStatus(carol, groupId)).status).toBe('joined');
        const roles = async (change: string[]) => {
            server.as(CAROL);
            expect(
                await stageChange(carol, groupId, {
                    kind: 'roles',
                    userId: ALICE,
                    roles: change as never,
                }),
            ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
            server.as(ALICE);
        };
        await roles(['billing']);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([['Bob wasn’t removed from Lindqvist.', false]]);
        await roles(['billing', 'members']);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(said).toHaveLength(1);
    });

    /* Each on its own makes it a membership nobody confirmed: other roles, let in again, or other keys. */
    test('it is held to every part of the entry confirmed', async () => {
        const { ctx, groupId } = await family();
        const entry = await entryOf(ctx, groupId, BOB);
        for (const [part, change] of [
            ['roles', { roles: ['members'] as FamilyEntry['roles'] }],
            ['since', { sinceVersion: 9 }],
            ['key version', { keyVersion: 9 }],
            ['encryption key', { encryptionPublicKey: 'other' }],
            ['signing key', { signingPublicKey: 'other' }],
            ['ML-DSA key', { mlDsaPublicKeyDigest: 'other' }],
            ['ML-KEM key', { kemPublicKeyDigest: 'other' }],
        ] as const) {
            const confirmed = { ...entry, ...change };
            expect([part, await removeMember(ctx, groupId, { confirmed })]).toEqual([
                part,
                { status: 'moved' },
            ]);
            expect([part, await stateOf(ctx, groupId, BOB)]).toEqual([part, 'active']);
        }
    });

    test('somebody else’s leaving without an answer: finished, then the removal goes on by itself', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        server.departures.push(CAROL);
        silent(server, 'rosters');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, CAROL)).toBe('left');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test.each(['busy', 'left-due', 'unsupported', 'stale', 'members-changed'])(
        'a kept call the server answers %s ends the call, never the removal',
        async (code) => {
            const { server, ctx, groupId } = await family({ carol: true });
            const said = hears(ctx);
            silent(server, 'remove');
            expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
            server.answer('remove', refusal(409, code, { userIds: [CAROL] }));
            await syncGroup(ctx, groupId);
            expect(said).toEqual([]);
            await continueRemovals(ctx, groupId, 'Lindqvist');
            expect(await stateOf(ctx, groupId, BOB)).toBe('left');
        },
    );

    test('it is kept before anything is asked of the server, so a tab closed at any point leaves it', async () => {
        const { server, ctx, groupId } = await family();
        const kept: number[] = [];
        const count = async () => kept.push((await ctx.store.removals(ALICE, groupId)).length);
        const { removalPreview, hold } = server.api;
        server.api.removalPreview = async (...asked) => {
            await count();
            return removalPreview(...asked);
        };
        server.api.hold = async (...asked) => {
            await count();
            return hold(...asked);
        };
        await remove(ctx, groupId, BOB);
        expect(kept).toEqual([1, 1, 1]);
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
    });

    test('a removal that landed unheard is said once he is out, by whichever sync finds it', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        expect(said).toEqual([]);
        await syncGroup(ctx, groupId);
        expect(said).toEqual([['Bob is no longer in Lindqvist.', true]]);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(signedRemovals(server)).toBe(1);
        expect(said).toHaveLength(1);
    });

    test('and once the member list can be read, where it can’t right after', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        const { rosters } = server.api;
        server.api.rosters = async () => {
            throw noAnswer();
        };
        await expect(syncGroup(ctx, groupId)).rejects.toThrow();
        server.api.rosters = rosters;
        expect(said).toEqual([]);
        for (let at = 0; at < 2; at++) await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([['Bob is no longer in Lindqvist.', true]]);
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
    });

    test('nor is it said of someone let in again since, or made again', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const other = await server.device();
        const said = hears(ctx);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        const [kept] = (await ctx.store.outbox(ALICE, groupId))!;
        // Its landing never heard of here, and on another device he was let in again.
        await syncGroup(other, groupId);
        const landed = await server.api.removeMember(
            groupId,
            BOB,
            await bodyOf(ctx, groupId, kept!.envelope),
        );
        await letBobIn(server, other, groupId);
        // Sent again, the server knows it: answered as before, nothing done twice.
        server.api.removeMember = async () => ({ ...landed, replayed: true });
        await syncGroup(ctx, groupId);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        // Nor that it stopped: it ended with its landing.
        expect(said).toEqual([]);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
    });

    test('a press from before he left and came back takes nobody out', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const confirmed = await entryOf(ctx, groupId, BOB);
        const other = await server.device();
        expect(await remove(other, groupId, BOB)).toEqual({ status: 'removed' });
        await letBobIn(server, other, groupId);
        const removals = server.sent('remove').length;
        const holds = server.sent('hold').length;
        expect(await removeMember(ctx, groupId, { confirmed, family: 'Lindqvist' })).toEqual({
            status: 'moved',
        });
        expect(server.sent('remove')).toHaveLength(removals);
        // Not even paused: nothing of it was asked for.
        expect(server.sent('hold')).toHaveLength(holds);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
    });

    test('he leaves and comes back while the folders are read: the very list it is signed over decides', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const other = await server.device();
        const rotations = ctx.rotations!;
        let moved = false;
        ctx.rotations = {
            ...rotations,
            writers: async (...asked) => {
                if (!moved) {
                    moved = true;
                    other.rotations = rotations;
                    expect(await remove(other, groupId, BOB)).toEqual({ status: 'removed' });
                    await letBobIn(server, other, groupId);
                }
                return rotations.writers(...asked);
            },
        };
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'moved' });
        expect(server.sent('remove')).toHaveLength(1);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
    });

    test('nor does a kept one take him out once his role changed', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        // The pause gets no answer: kept, nothing signed.
        server.answer('hold', noAnswer());
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        const other = await server.device();
        await stageChange(other, groupId, { kind: 'roles', userId: BOB, roles: ['members'] });
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(said).toEqual([
            ['Bob wasn’t removed from Lindqvist. Remove them again if you still want to.', false],
        ]);
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
    });

    test('a kept call refused for good is said, and the removal never made again', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        server.answer('remove', refusal(409, 'forbidden'));
        await syncGroup(ctx, groupId);
        expect(said).toEqual([['Bob wasn’t removed from Lindqvist.', false]]);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(signedRemovals(server)).toBe(1);
    });

    /* What a key change still running in a folder can end with, none of it about Bob. */
    const named = (name: string) =>
        Object.assign(new Error('Some keys haven’t changed.'), { name });
    const stopsOnce = (ctx: GroupContext, error: Error) => {
        const { rotations } = ctx;
        ctx.rotations = {
            ...rotations!,
            read: async () => {
                ctx.rotations = rotations;
                throw error;
            },
        };
    };

    test.each([
        ['an update of the app', named('RotationOutdatedError')],
        ['a folder’s list of shares', named('RotationWaitsError')],
        ['an item that doesn’t open', named('RotationUnopenedError')],
        ['anything else', new Error('Some items wouldn’t take their new keys.')],
        ['a server that wants an update', refusal(426, 'unsupported')],
        ['an answer with nothing definite in it', refusal(404, null)],
        ['another folder key changing', refusal(409, 'rotating')],
    ])('going on by itself, it waits for %s, and then removes them', async (_, error) => {
        const { ctx, groupId, said } = await keptUnsigned();
        stopsOnce(ctx, error);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(said).toEqual([]);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
        expect(said).toEqual([['Bob is no longer in Lindqvist.', true]]);
    });

    test.each([
        ['nothing definite', refusal(404, null)],
        ['that a folder key is changing', refusal(409, 'rotating')],
    ])('the pause answered %s: it goes on the next time', async (_, answer) => {
        const { server, ctx, groupId, said } = await keptUnsigned();
        server.answer('hold', answer);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([]);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([['Bob is no longer in Lindqvist.', true]]);
    });

    test('its own call answered that something else goes first: it is made again the next time', async () => {
        const { server, ctx, groupId, said } = await keptUnsigned();
        server.answer('remove', refusal(409, 'succession-due'));
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([]);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test('what it waits for never comes: after three days it is said that they weren’t removed', async () => {
        const { ctx, groupId, said } = await keptUnsigned();
        ctx.rotations!.read = async () => {
            throw named('RotationUnopenedError');
        };
        await continueRemovals(ctx, groupId, 'Lindqvist');
        later(ctx, 3 * DAY + 60_000);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([
            ['Bob wasn’t removed from Lindqvist. Remove them again if you still want to.', false],
        ]);
    });

    test.each([
        [
            'root-mid-rotation',
            'A family folder is stuck in a key change. Contact the server’s operator.',
        ],
        ['last-holder', 'Let someone else manage the family first.'],
        ['organizer', 'Make someone else the organizer first.'],
        ['too-large', 'That change is too large for this server.'],
    ])('a no only somebody else can mend (%s) is said with why', async (code, why) => {
        const { server, ctx, groupId, said } = await keptUnsigned();
        server.answer('remove', refusal(409, code));
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([[`Bob wasn’t removed from Lindqvist. ${why}`, false]]);
    });

    test.each(['remove-preview', 'hold', 'remove'])(
        'the server’s no at %s ends one that goes on by itself, and names them',
        async (route) => {
            const { server, ctx, groupId, said } = await keptUnsigned();
            server.answer(route, refusal(409, 'invalid'));
            await continueRemovals(ctx, groupId, 'Lindqvist');
            await continueRemovals(ctx, groupId, 'Lindqvist');
            expect(said).toEqual([
                [
                    'Bob wasn’t removed from Lindqvist. Remove them again if you still want to.',
                    false,
                ],
            ]);
            expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        },
    );

    /* Bob's signed call without an answer, and Carol's removal kept before anything was asked; his goes last. */
    const keptTwo = async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        server.answer('remove-preview', noAnswer());
        expect(await remove(ctx, groupId, CAROL, { first: 'Carol' })).toEqual(LATER);
        const [carols] = await ctx.store.removals(ALICE, groupId);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        const removals = ctx.store.removals.bind(ctx.store);
        ctx.store.removals = async (...asked) =>
            (await removals(...asked)).sort(
                (a, b) => Number(b.id === carols!.id) - Number(a.id === carols!.id),
            );
        return { server, ctx, groupId, said };
    };

    test.each([
        ['the sync before the first', 0],
        ['the first one’s own', 1],
    ])('one of two ended for good by %s is not made again', async (_, unanswered) => {
        const { server, ctx, groupId, said } = await keptTwo();
        for (let at = 0; at < unanswered; at++) server.answer('remove', noAnswer());
        server.answer('remove', refusal(409, 'forbidden'));
        expect(await continueRemovals(ctx, groupId, 'Lindqvist')).toBe(true);
        expect(said).toEqual([
            ['Bob wasn’t removed from Lindqvist.', false],
            ['Carol is no longer in Lindqvist.', true],
        ]);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
    });

    test('nor is one whose call is refused for good as it goes on', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        server.answer('remove', refusal(409, 'invalid'));
        // Nor are his changes paused once more for it.
        const hold = vi.spyOn(server.api, 'hold');
        for (let at = 0; at < 2; at++) await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(hold).not.toHaveBeenCalled();
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(signedRemovals(server)).toBe(1);
        expect(said).toEqual([
            ['Bob wasn’t removed from Lindqvist. Remove them again if you still want to.', false],
        ]);
    });

    test('pressed again while the call before it is refused for good, it is kept all the same', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        server.answer('remove', refusal(409, 'forbidden'));
        server.answer('remove-preview', noAnswer());
        const confirmed = await entryOf(ctx, groupId, BOB);
        const { removeMember: sent } = server.api;
        let again: ReturnType<typeof removeMember> | undefined;
        server.api.removeMember = async (...asked) => {
            again ??= removeMember(ctx, groupId, { confirmed, first: 'Bob', family: 'Lindqvist' });
            await vi.waitFor(async () =>
                expect((await ctx.store.removals(ALICE, groupId))[0]!.envelope).not.toEqual(before),
            );
            return sent(...asked);
        };
        const before = (await ctx.store.removals(ALICE, groupId))[0]!.envelope;
        await syncGroup(ctx, groupId);
        expect(await again).toEqual(LATER);
        expect(await ctx.store.removals(ALICE, groupId)).toHaveLength(1);
    });

    test('what is kept is sealed and stored in one session', async () => {
        const { ctx, groupId } = await keptUnsigned();
        const [removal] = (await loadRemovals(ctx, groupId)).removals;
        let session = 1;
        ctx.session = () => session;
        const removals = ctx.store.removals.bind(ctx.store);
        ctx.store.removals = async (...asked) => {
            const rows = await removals(...asked);
            session++;
            return rows;
        };
        const put = vi.spyOn(ctx.store, 'putRemoval');
        await expect(keepRemoval(ctx, groupId, removal!, true)).rejects.toThrow('Unlock');
        expect(put).not.toHaveBeenCalled();
    });

    test('nor is one let go of in another tab while it goes on here', async () => {
        const { server, ctx, groupId, said } = await keptUnsigned();
        const { hold } = server.api;
        server.api.hold = async (...asked) => {
            for (const { id } of await ctx.store.removals(ALICE, groupId))
                await ctx.store.deleteRemoval(id);
            return hold(...asked);
        };
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
        expect(signedRemovals(server)).toBe(0);
        expect(said).toEqual([]);
    });

    test.each(['remove-preview', 'remove'])(
        'what the server says of a plan he pays for at %s is said, with his name',
        async (route) => {
            const { server, ctx, groupId, said } = await keptUnsigned();
            const words = 'They paid for the family’s Plus plan this period. Contact support.';
            server.answer(route, new GroupApiError(words, 409, 'payer', null));
            await continueRemovals(ctx, groupId, 'Lindqvist');
            expect(said).toEqual([[`Bob wasn’t removed from Lindqvist. ${words}`, false]]);
        },
    );

    test('and by the sync that hears it', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const said = hears(ctx);
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        server.answer('remove', new GroupApiError('They pay for it.', 409, 'payer', null));
        await syncGroup(ctx, groupId);
        expect(said).toEqual([['Bob wasn’t removed from Lindqvist. They pay for it.', false]]);
    });

    test('members-changed with no list read after it is no answer about them', async () => {
        const { server, ctx, groupId, said } = await keptUnsigned();
        server.answer('hold', refusal(409, 'members-changed'));
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(said).toEqual([]);
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test.each(['RotationOutdatedError', 'RotationWaitsError'])(
        'pressed, it waits for a folder’s %s too, and goes on by itself',
        async (name) => {
            const { ctx, groupId } = await family({ carol: true });
            stopsOnce(ctx, named(name));
            expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
            await continueRemovals(ctx, groupId, 'Lindqvist');
            expect(await stateOf(ctx, groupId, BOB)).toBe('left');
        },
    );

    test('pressed, a failure said on the sheet still ends it', async () => {
        const { ctx, groupId } = await family({ carol: true });
        stopsOnce(ctx, named('RotationUnopenedError'));
        await expect(remove(ctx, groupId, BOB)).rejects.toThrow('Some keys');
        expect(await continueRemovals(ctx, groupId, 'Lindqvist')).toBe(false);
        expect(await stateOf(ctx, groupId, BOB)).toBe('active');
    });

    test('an account locked part way leaves it to go on once it is open again', async () => {
        const { server, ctx, groupId } = await family();
        let session = 1;
        ctx.session = () => session;
        const { removalPreview } = server.api;
        server.api.removalPreview = async () => {
            session = 2;
            throw new Error('This account is locked.');
        };
        await expect(remove(ctx, groupId, BOB)).rejects.toThrow('locked');
        server.api.removalPreview = removalPreview;
        await continueRemovals(ctx, groupId, 'Lindqvist');
        expect(await stateOf(ctx, groupId, BOB)).toBe('left');
    });

    test.each(['remove-preview', 'hold'])(
        'one refused at %s in front of the manager never goes on by itself',
        async (route) => {
            const { server, ctx, groupId } = await family();
            server.answer(route, refusal(409, 'forbidden'));
            // The dialog says a refusal either way: as the outcome, or as what was thrown.
            const said = await remove(ctx, groupId, BOB).catch((error: Error) => error);
            if (!(said instanceof Error)) expect(said).toMatchObject({ status: 'failed' });
            expect(await continueRemovals(ctx, groupId, 'Lindqvist')).toBe(false);
            expect(await stateOf(ctx, groupId, BOB)).toBe('active');
        },
    );

    test('pressed again while its call has no answer yet: nothing is signed beside it', async () => {
        const { server, ctx, groupId } = await family();
        silent(server, 'remove');
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        const [kept] = await ctx.store.outbox(ALICE, groupId);
        server.answer('remove', refusal(503, null));
        expect(await remove(ctx, groupId, BOB)).toEqual(LATER);
        expect((await ctx.store.outbox(ALICE, groupId)).map((row) => row.id)).toEqual([kept!.id]);
        // The next press finds it landed: said by the sheet, and nowhere else.
        const said = hears(ctx);
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'removed' });
        expect(signedRemovals(server)).toBe(1);
        expect(said).toEqual([]);
    });

    test('a plan asked about after he was stopped managing: confirmed, the same removal goes on', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'] });
        const pro = { id: 'sub_pro', name: 'Family Pro', standing: 'paused' as const };
        server.answer('remove', refusal(409, 'ends-lapsed', { plans: [pro] }));
        const confirmed = await entryOf(ctx, groupId, BOB);
        const asked = await removeMember(ctx, groupId, {
            confirmed,
            family: 'Lindqvist',
            demoteFirst: true,
        });
        if (asked.status !== 'ends-lapsed') throw new Error(asked.status);
        expect(await ctx.store.removals(ALICE, groupId)).toEqual([]);
        expect(
            await removeMember(ctx, groupId, {
                confirmed,
                endsLapsed: [pro.id],
                carried: asked.carried,
            }),
        ).toEqual({ status: 'removed' });
    });

    test('a sync that lands it while the sheet’s own turn runs leaves the removal to that turn', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'] });
        const said = hears(ctx);
        expect(await remove(ctx, groupId, BOB, { demoteFirst: true })).toEqual({
            status: 'removed',
        });
        expect(said).toEqual([]);
        expect(server.sent('remove')).toHaveLength(1);
    });
});

/* A kept call as this device signed it, for a landing nobody here heard of. */
async function bodyOf(ctx: GroupContext, groupId: string, envelope: string) {
    const opened = await ctx.rpc('groupStoreOpen', {
        userId: ALICE,
        groupId,
        store: 'outbox',
        envelope,
    });
    if (!('value' in opened)) throw new Error('unreadable');
    return (opened.value as { body: RosterCallBody }).body;
}
async function letBobIn(server: Server, ctx: GroupContext, groupId: string) {
    expect(
        await stageChange(ctx, groupId, {
            kind: 'admit',
            userId: BOB,
            served: server.people[BOB].served,
            roles: [],
        }),
    ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
}

describe('a removal’s answers that say a folder moved: the same roster bytes, the rotation built again', () => {
    test('rotating: the named walk is finished, then the same roster goes again with a rebuilt rotation', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        server.answer(
            'remove',
            refusal(409, 'rotating', {
                workspaceId,
                rotationId: 'run-2',
                nodeId: 'root',
                targetEpoch: 60,
            }),
        );
        const steps: string[] = [];
        expect(await remove(ctx, groupId, BOB, { onStep: (step) => steps.push(step) })).toEqual({
            status: 'removed',
        });
        // The walk it finished is said, between the two goes of the removal.
        expect(steps).toEqual(['hold', 'remove', 'finish', 'remove']);
        const calls = server.sent('remove');
        expect(calls).toHaveLength(2);
        expect(new Set(rostersOf(calls)).size).toBe(1);
        expect(server.walked).toEqual([{ workspaceId, rotationId: 'run-2' }]);
        // Built again from what is served now: another epoch drawn.
        expect(rotationsOf(calls[1]!)[0]!.targetEpoch).toBeGreaterThan(
            rotationsOf(calls[0]!)[0]!.targetEpoch,
        );
    });

    test('epoch-stale and root-moved: drawn again, the top folder read again, the same roster', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        server.answer('remove', refusal(409, 'epoch-stale'));
        server.answer('remove', refusal(409, 'root-moved'));
        // The top folder moved meanwhile (a share sealed on it, say): its change sequence went up.
        const area = server.areas.get(workspaceId)!;
        const original = server.api.areaRoot.bind(server.api);
        let reads = 0;
        server.api.areaRoot = (async (group: string, ws: string) => {
            reads++;
            if (reads === 3) area.root = { ...area.root, changeSeq: area.root.changeSeq + 5 };
            return original(group, ws);
        }) as typeof server.api.areaRoot;
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'removed' });
        const calls = server.sent('remove');
        expect(calls).toHaveLength(3);
        expect(new Set(rostersOf(calls)).size).toBe(1);
        const epochs = calls.map((call) => rotationsOf(call)[0]!.targetEpoch);
        expect(new Set(epochs).size).toBe(3);
        expect(rotationsOf(calls[2]!)[0]!.root.changeSeq).toBe(
            rotationsOf(calls[0]!)[0]!.root.changeSeq + 5,
        );
    });

    test('document-stale: the named documents are read again and sealed under the new key; one that never opens goes on empty, and the person is told', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        const writers = await server.rotations.writers(groupId);
        const area = server.areas.get(workspaceId)!;
        // The first read finds no documents; the tags document lands after it.
        const rotations = await server.rotations.read(groupId, [{ workspaceId, kinds: [] }]);
        expect(rotations[0]!.documents).toEqual([]);
        await tags(server, ctx, workspaceId, 1);
        server.answer(
            'remove',
            refusal(409, 'document-stale', { stale: [{ workspaceId, kind: 'tags' }] }),
        );
        const staged = await stageChange(
            ctx,
            groupId,
            { kind: 'remove', userId: BOB, rotations },
            { writers },
        );
        if (staged.status !== 'sent') throw new Error(staged.status);
        expect(staged.outcome).toMatchObject({ status: 'landed', notices: [] });
        const calls = server.sent('remove');
        expect(calls).toHaveLength(2);
        expect(new Set(rostersOf(calls)).size).toBe(1);
        expect(rotationsOf(calls[0]!)[0]!.documents).toEqual([]);
        expect(rotationsOf(calls[1]!)[0]!.documents.map((d) => [d.kind, d.version])).toEqual([
            ['tags', 1],
        ]);
        // Sealed for its next version under the new key: Alice's device opens it there.
        const stored = area.documents.get('tags')!;
        expect(stored.version).toBe(2);
        await expect(
            ctx.rpc(
                'driveOpenDocument' as never,
                {
                    workspaceId,
                    kind: 'tags',
                    version: 2,
                    envelope: stored.envelope,
                } as never,
            ),
        ).resolves.toMatchObject({ workspaceKeyVersion: 2 });

        // Junk bytes stored as the folder's tags: they never open, so the next rotation carries an
        // empty registry in their place, read twice first, and says so.
        area.documents.set('tags', {
            version: 2,
            envelope: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(96))))
                .replaceAll('+', '-')
                .replaceAll('/', '_')
                .replaceAll('=', ''),
        });
        const again = await replaceKeys(ctx, groupId, workspaceId);
        if (again.status !== 'sent') throw new Error(again.status);
        expect(again.outcome).toMatchObject({
            status: 'landed',
            notices: [{ kind: 'documents-cleared', workspaceId, document: 'tags' }],
        });
        await expect(
            ctx.rpc(
                'driveOpenDocument' as never,
                {
                    workspaceId,
                    kind: 'tags',
                    version: 3,
                    envelope: area.documents.get('tags')!.envelope,
                } as never,
            ),
        ).resolves.toMatchObject({ document: { tags: [] } });
    });

    test('grants-due: the named member’s grant on route 22, then the same bytes again', async () => {
        const { server, ctx, groupId, workspaceId } = await family({ carol: true });
        server.answer(
            'remove',
            refusal(409, 'grants-due', { missing: [{ workspaceId, userId: CAROL }] }),
        );
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'removed' });
        const calls = server.sent('remove');
        expect(calls).toHaveLength(2);
        expect(JSON.stringify(calls[0])).toBe(JSON.stringify(calls[1]));
        const posted = server.log.find((entry) => entry.route === 'grants')!.body as {
            workspaceId: string;
            grants: { granteeUserId: string; workspaceKeyVersion: number }[];
        };
        expect(posted.grants).toMatchObject([{ granteeUserId: CAROL, workspaceKeyVersion: 1 }]);
    });

    test('left-due: the departed are marked left first (every folder rotated), then the removal goes again', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        // She leaves as the removal is being built, after it looked for departures.
        const rotations = ctx.rotations!;
        let built = 0;
        ctx.rotations = {
            ...rotations,
            read: (...asked) => {
                if (built++ === 0) server.departures.push(CAROL);
                return rotations.read(...asked);
            },
        };
        server.answer('remove', refusal(409, 'left-due', { userIds: [CAROL] }));
        expect(await remove(ctx, groupId, BOB)).toEqual({ status: 'removed' });
        const [marked] = server.sent('rosters');
        expect(statusOf(marked!, CAROL)).toBe('left');
        expect(statusOf(marked!, BOB)).toBe('active');
        expect(rotationsOf(marked!)).toHaveLength(1);
        const removals = server.sent('remove');
        expect(removals).toHaveLength(2);
        // Rebuilt on top of the mark-left roster: another roster, never the refused bytes again.
        expect(removals[0]!.roster.statement).not.toBe(removals[1]!.roster.statement);
        expect(statusOf(removals[1]!, CAROL)).toBe('left');
        expect(statusOf(removals[1]!, BOB)).toBe('left');
    });
});

describe('work a manager’s device does on its own', () => {
    test('a departure is marked left quietly, with every folder rotated and the key handed on when they managed it', async () => {
        const { server, ctx, groupId } = await family({ bobRoles: ['members'] });
        server.departures.push(BOB);
        const synced = await syncGroup(ctx, groupId);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        const report = await runDue(ctx, groupId, { manager: true, areas: synced.areas });
        expect(report.done).toContain('mark-left');
        const [marked] = server.sent('rosters');
        expect(statusOf(marked!, BOB)).toBe('left');
        expect(marked!.succession).toBeDefined();
        expect(rotationsOf(marked!)).toHaveLength(1);
        // Done once: route 3 no longer names him.
        expect(server.departures).toEqual([]);
        const again = await runDue(ctx, groupId, { manager: true, areas: synced.areas });
        expect(again.done).toEqual([]);
        expect(server.sent('rosters')).toHaveLength(1);
    });

    test('a departure marked is told as it lands, whatever becomes of the step after it', async () => {
        const { server, ctx, groupId } = await family();
        server.departures.push(BOB);
        const group = ctx.api.group;
        vi.spyOn(ctx.api, 'group').mockImplementation(async (id) => {
            if (server.departures.length === 0) throw noAnswer();
            return group(id);
        });
        const onLanded = vi.fn();
        await expect(runDue(ctx, groupId, { manager: true, areas: [], onLanded })).rejects.toThrow(
            noAnswer().message,
        );
        expect(server.sent('rosters')).toHaveLength(1);
        expect(onLanded).toHaveBeenCalledTimes(1);
    });

    /* Fails if the rest goes on as the answer before said: here, a folder's keys replaced once more. */
    test('an answer that says nothing of what is due ends the pass', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        server.departures.push(BOB);
        const group = ctx.api.group;
        vi.spyOn(ctx.api, 'group').mockImplementation(async (id) => {
            const { due, ...answer } = await group(id);
            return server.departures.length === 0
                ? answer
                : { ...answer, due: { ...due!, rotations: [workspaceId] } };
        });
        const report = await runDue(ctx, groupId, { manager: true, areas: [] });
        expect(report.done).toEqual(['mark-left']);
        expect(server.sent('rosters')).toHaveLength(1);
        expect(server.sent('rotation')).toEqual([]);
    });

    test('so are a folder’s own new keys, where the next folder can’t be read', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        const answer = await ctx.api.group(groupId);
        vi.spyOn(ctx.api, 'group').mockResolvedValue({
            ...answer,
            due: { ...answer.due!, rotations: [workspaceId, crypto.randomUUID()] },
        });
        const onLanded = vi.fn();
        await expect(
            runDue(ctx, groupId, { manager: true, areas: [], onLanded }),
        ).rejects.toThrow();
        expect(server.sent('rotation')).toHaveLength(1);
        expect(onLanded).toHaveBeenCalledTimes(1);
    });

    test('a member who does not manage the family marks nobody left', async () => {
        const { server, ctx, groupId } = await family();
        server.departures.push(BOB);
        const report = await runDue(ctx, groupId, { manager: false, areas: [] });
        expect(report.done).toEqual([]);
        expect(server.sent('rosters')).toEqual([]);
    });

    test('Replace keys: route 24 with the folder’s top folder re-keyed and its key to every member', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        const staged = await replaceKeys(ctx, groupId, workspaceId);
        expect(staged).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
        const [call] = server.sent('rotation');
        expect(call!.rotation).toMatchObject({ workspaceId, fromVersion: 1, toVersion: 2 });
        expect(call!.rotations).toBeUndefined();
        expect((call!.grants ?? []).map((grant) => grant.granteeUserId).sort()).toEqual(
            [ALICE, BOB].sort(),
        );
        // Nobody's membership moves on a key change.
        expect(statusOf(call!, BOB)).toBe('active');
    });

    test('a previous top-folder key that does not open is repaired by a manager who held the old key', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        // Alice's device listed the top folder at key version 1 (the sync did); the key change is
        // stored with a previous envelope that opens nothing, from the first sync after it on.
        server.junkNextPrevious();
        await replaceKeys(ctx, groupId, workspaceId);
        const area = server.areas.get(workspaceId)!;
        const synced = await syncGroup(ctx, groupId);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        expect(await repairPreviousRoots(ctx, groupId, synced.areas)).toBe(1);
        const [put] = server.log.filter((entry) => entry.route === 'previous-root');
        expect(put!.body).toMatchObject({ workspaceId, rotationId: area.rotation!.id });
        // What it put opens: synced again, there is nothing left to repair.
        const after = await syncGroup(ctx, groupId);
        if (after.status !== 'accepted') throw new Error(after.status);
        expect(await repairPreviousRoots(ctx, groupId, after.areas)).toBe(0);
    });

    test('a fold-in with nobody whose keys moved signs nothing', async () => {
        const { server, ctx, groupId } = await family();
        expect(await foldIn(ctx, groupId, [BOB])).toEqual({
            needsCheck: [],
            landed: false,
            blocked: false,
        });
        expect(server.sent('rosters')).toEqual([]);
    });
});

describe('what a rotation is read from', () => {
    test('the top folder as route 29 serves it, one key version on; an epoch drawn after it; every document kind known plus those named', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        await tags(server, ctx, workspaceId, 1);
        server.log.length = 0;
        const [read] = await server.rotations.read(groupId, [
            { workspaceId, kinds: ['tags', 'later-kind'] },
        ]);
        expect(server.log.map((entry) => entry.route)).toEqual(['area-root', 'epochs']);
        expect(read!.root).toMatchObject({
            parentId: workspaceId,
            wrappedParentKeyEpoch: 1,
            parentKeyEpoch: 2,
            keyEpoch: 1,
            metadataSigner: ALICE,
            shares: [],
            links: [],
        });
        expect(read!.targetEpoch).toBeGreaterThan(read!.root.keyEpoch);
        expect(read!.documents.map((document) => document.kind)).toEqual(['tags']);
    });
});

describe('a device’s own record', () => {
    test('a chain cut before a removal, served with the settings from before it, is refused on a reload, and the record kept', async () => {
        const { server, ctx, groupId } = await family({ carol: true });
        const alice = server.people[ALICE];
        // What the server held before the removal: its member list, and Alice's settings then.
        const before = await server.api.rosters(groupId, 0);
        const settingsBefore = { ...alice.stored };
        expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
            status: 'removed',
        });
        const synced = await syncGroup(ctx, groupId);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        expect(synced.view.members.find((m) => m.userId === BOB)?.status).toBe('left');
        const record = await ctx.store.chain(ALICE, groupId);
        // A reload: a fresh worker over the same device store.
        const reloaded = { ...(await server.device()), store: ctx.store };
        // The server serves the list cut before the removal, and the settings document from then.
        Object.assign(server.api, { rosters: async () => before });
        Object.assign(alice.stored, settingsBefore);
        const result = await syncGroup(reloaded, groupId).catch((error: unknown) => error);
        expect(result).toBeInstanceOf(Error);
        expect(await reloaded.store.chain(ALICE, groupId)).toEqual(record);
    });
});

describe('someone removed, then invited again before their device heard of it', () => {
    test('what it kept of the family goes and it waits to be let in; the pin and the guard move on to the removal', async () => {
        const { server, ctx, groupId, workspaceId } = await family();
        const bob = await server.deviceOf(BOB);
        server.as(BOB);
        expect(await joinStatus(bob, groupId)).toMatchObject({ status: 'joined' });
        server.as(ALICE);
        expect(await remove(ctx, groupId, BOB, { family: 'Lindqvist' })).toEqual({
            status: 'removed',
        });
        // Accepted again: route 2 and route 5 answer him, route 25 lists no folders.
        server.as(BOB);
        const forgotten: string[] = [];
        const again = {
            ...bob,
            api: { ...server.api, spaces: async () => ({ spaces: [] }) },
            forgetFolders: async (ids: readonly string[]) => void forgotten.push(...ids),
        } as GroupContext;
        const listed = [{ id: groupId, state: 'accepted' }] as never;
        expect((await syncAll(again, listed)).get(groupId)).toEqual({ status: 'waiting' });
        expect(forgotten).toEqual([workspaceId]);
        expect(await bob.store.groups(BOB)).toEqual([]);
        const head = (await server.api.rosters(groupId, 0)).rosters.length;
        const { settings } = await bob.settings.read();
        expect(settings.groups?.[groupId]).toMatchObject({ rosterVersion: head });
        expect(await bob.guard.read(groupId)).toMatchObject({ rosterVersion: head });
        // And every pass after it: still waiting, with nothing left to clear.
        expect((await syncAll(again, listed)).get(groupId)).toEqual({ status: 'waiting' });
        expect(forgotten).toHaveLength(1);
    });
});
