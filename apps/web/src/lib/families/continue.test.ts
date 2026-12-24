// @vitest-environment node
import 'fake-indexeddb/auto';
import type { ContactIdentity } from '@hushos/auth/api';
import { keyCommitment } from '@hushos/crypto/pins';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { GroupContext } from '@/lib/groups/context';
import { keepRemoval, RemovalFirst } from '@/lib/groups/kept-removals';
import { createFamily, letIn } from '@/lib/groups/outbox';
import { ALICE, BOB, CAROL, familyServer } from '@/lib/groups/server-testkit';
import { syncGroup } from '@/lib/groups/sync';
import { account, pinOf } from '@/lib/groups/worker-testkit';
import { createIndexedDbContactGuard } from '@/lib/trust/contact-guard';

/*
 * Continue on members' account changes as the family page presses it
 * (docs/optional-verification.md 6.9): the contact pins, the member list and
 * the order between them, against the real crypto worker and servers that keep
 * what the routes would. What is checked is whose pins moved and what was sent.
 */

vi.setConfig({ testTimeout: 30_000 });

const kept = new Map<string, string>();
vi.stubGlobal('window', {
    localStorage: {
        get length() {
            return kept.size;
        },
        key: (index: number) => [...kept.keys()][index] ?? null,
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => void kept.set(key, value),
        removeItem: (key: string) => void kept.delete(key),
    },
});

const auth = vi.hoisted(() => ({
    rpc: vi.fn(),
    settings: vi.fn(),
    saveSettings: vi.fn(),
    lookupContact: vi.fn(),
    contactSuccession: vi.fn(),
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        ...auth,
        store: {
            subscribe: () => () => {},
            getState: () => ({ unlockedUserId: 'a1a1a1a1-0000-4000-8000-000000000001' }),
        },
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({ onStaleIdentity: () => {} }));
vi.mock('@/lib/trust/own-identity', () => ({
    openOwnIdentity: async () => ({ envelope: { keyVersion: 1 }, keyVersion: 1 }),
}));

const { setContactGuard } = await import('@/lib/trust/contacts');
const { continueMembers } = await import('./family-trust');

type Member = typeof BOB | typeof CAROL;
const NAMES: Record<string, string> = { [BOB]: 'Bob', [CAROL]: 'Carol' };
const ref = (userId: Member) => ({
    userId,
    email: `${NAMES[userId]!.toLowerCase()}@example.com`,
    name: NAMES[userId]!,
});

/* Alice's family with Bob and Carol in it, and her contacts as the app keeps them. */
async function family() {
    const server = await familyServer();
    const ctx = await server.device();
    const { stored } = server.people[ALICE];
    auth.rpc.mockImplementation((operation, input) => ctx.rpc(operation, input));
    auth.settings.mockImplementation(async () => ({
        settings: stored.envelope,
        settingsKey: stored.key,
        settingsVersion: stored.version,
    }));
    auth.saveSettings.mockImplementation(
        async (input: { expectedVersion: number; nonce: string; ciphertext: string }) => {
            if (input.expectedVersion !== stored.version) throw new Error('stale');
            const version = stored.version + 1;
            Object.assign(stored, {
                version,
                envelope: {
                    version: 2,
                    settingsVersion: version,
                    nonce: input.nonce,
                    ciphertext: input.ciphertext,
                },
            });
            return { settingsVersion: version };
        },
    );
    // No account's change here comes with a signed chain.
    auth.contactSuccession.mockResolvedValue({ links: [] });
    const call = ctx.rpc as (operation: string, input: unknown) => Promise<never>;
    setContactGuard({
        store: createIndexedDbContactGuard(
            {
                ready: async () => {},
                ids: async (userId, contactIds) =>
                    (await call('contactGuardIds', { userId, contactIds }))['ids'],
                seal: async (userId, rows) =>
                    (await call('contactGuardSeal', { userId, rows }))['rows'],
                open: async (userId, kind, rows) =>
                    (await call('contactGuardOpen', { userId, kind, rows }))['rows'],
            },
            `hushos-contact-guard-test-${Math.random()}`,
        ),
        persist: async () => true,
    });

    const { groupId, outcome } = await createFamily(ctx, 'Lindqvist');
    expect(outcome.status).toBe('landed');
    const served = new Map<string, Awaited<ReturnType<typeof account>>['served']>();
    /* Addresses whose lookup gets no answer. */
    const unreachable = new Set<string>();
    auth.lookupContact.mockImplementation(async (email: string) => {
        if (unreachable.has(email)) throw new Error(`No answer about ${email}.`);
        const who = ([BOB, CAROL] as Member[]).find((userId) => ref(userId).email === email)!;
        const contact: ContactIdentity = {
            ...ref(who),
            identityVersion: 2,
            ...served.get(who)!,
        };
        return { contact };
    });
    for (const userId of [BOB, CAROL] as Member[]) {
        served.set(userId, server.people[userId].served);
        const { settings } = await ctx.settings.read();
        const staged = await letIn(
            ctx,
            groupId,
            { kind: 'admit', userId, served: served.get(userId)!, roles: [] },
            settings.contacts[userId]!,
        );
        expect(staged).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    }
    /* New keys under their id, and no chain from the ones they had. */
    const startsOver = async (userId: string) => {
        const fresh = await account(userId);
        served.set(userId, fresh.served);
        server.serveAs(userId, fresh.served);
        return keyCommitment(await pinOf(fresh));
    };
    const queries = new QueryClient();
    return {
        server,
        ctx,
        groupId,
        unreachable,
        startsOver,
        press: (...members: ReturnType<typeof ref>[]) =>
            continueMembers(queries, ALICE, ctx, groupId, members, NAMES),
        /* The keys Alice's pin of them names. */
        pinned: async (userId: string) =>
            keyCommitment((await ctx.settings.read()).settings.contacts[userId]!),
    };
}

/* What is left of a removal Alice confirmed that can't go on yet. */
async function removing(ctx: GroupContext, groupId: string, userId: Member) {
    const synced = await syncGroup(ctx, groupId);
    if (synced.status !== 'accepted') throw new Error(synced.status);
    const entry = synced.view.members.find((member) => member.userId === userId)!;
    await keepRemoval(ctx, groupId, {
        v: 1,
        id: crypto.randomUUID(),
        userId,
        first: NAMES[userId]!,
        family: 'Lindqvist',
        at: Date.now(),
        endsLapsed: [],
        demote: false,
        confirmed: entry,
        demoted: null,
        outboxId: null,
    });
}

beforeEach(() => kept.clear());

describe('Continue reads who comes back before it trusts anybody’s new keys', () => {
    test('somebody who left is not looked up and keeps the pin they had; the others come back', async () => {
        const f = await family();
        const bobNow = await f.startsOver(BOB);
        await f.startsOver(CAROL);
        const carolBefore = await f.pinned(CAROL);
        f.server.departures.push(CAROL);
        f.unreachable.add(ref(CAROL).email);
        auth.lookupContact.mockClear();
        expect(await f.press(ref(CAROL), ref(BOB))).toMatchObject({
            status: 'sent',
            outcome: { status: 'landed' },
        });
        expect(auth.lookupContact.mock.calls.flat()).not.toContain(ref(CAROL).email);
        expect(await f.pinned(CAROL)).toBe(carolBefore);
        expect(await f.pinned(BOB)).toBe(bobNow);
    });

    test('nobody’s pin moves for an account that manages the family no more', async () => {
        const f = await family();
        await f.startsOver(BOB);
        const before = await f.pinned(BOB);
        f.server.members.set(ALICE, { ...f.server.members.get(ALICE)!, roles: [] });
        await expect(f.press(ref(BOB))).rejects.toMatchObject({ code: 'forbidden' });
        expect(await f.pinned(BOB)).toBe(before);
        expect(f.server.sent('rosters')).toEqual([]);
    });

    test('nor while a removal of theirs waits', async () => {
        const f = await family();
        await f.startsOver(BOB);
        const before = await f.pinned(BOB);
        await removing(f.ctx, f.groupId, BOB);
        await expect(f.press(ref(BOB))).rejects.toBeInstanceOf(RemovalFirst);
        expect(await f.pinned(BOB)).toBe(before);
        expect(f.server.sent('rosters')).toEqual([]);
    });

    test('a lookup that fails holds nobody up whose pin is right, and is said when the list can’t be signed without it', async () => {
        const f = await family();
        await f.startsOver(BOB);
        await f.startsOver(CAROL);
        f.unreachable.add(ref(CAROL).email);
        await expect(f.press(ref(CAROL), ref(BOB))).rejects.toThrow(
            `No answer about ${ref(CAROL).email}.`,
        );
        expect(f.server.sent('rosters')).toEqual([]);
        // That press made Bob's new keys his pin: now his address has no answer, and Carol's has.
        f.unreachable.clear();
        const now = await f.startsOver(CAROL);
        f.unreachable.add(ref(BOB).email);
        expect(await f.press(ref(CAROL), ref(BOB))).toMatchObject({
            status: 'sent',
            outcome: { status: 'landed' },
        });
        expect(await f.pinned(CAROL)).toBe(now);
    });
});
