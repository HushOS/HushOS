// @vitest-environment node
import 'fake-indexeddb/auto';
import type { ContactIdentity } from '@hushos/auth/api';
import type { SettingsEnvelope } from '@hushos/crypto';
import { parseRoster } from '@hushos/crypto/groups';
import { publicIdentityOf } from '@hushos/crypto/identity-v3';
import { pinTrust } from '@hushos/crypto/pins';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, test, vi } from 'vitest';
import { createIndexedDbContactGuard, type GuardSealer } from '@/lib/trust/contact-guard';
import type { GroupContext } from '@/lib/groups/context';
import { GroupApiError } from '@/lib/groups/api';
import { createFamily, resumeOutbox, stageChange } from '@/lib/groups/outbox';
import { ALICE, BOB, familyServer } from '@/lib/groups/server-testkit';
import { fetchServed, syncGroup } from '@/lib/groups/sync';
import { takingTurns } from '@/lib/groups/test-harness';
import { account, bytes } from '@/lib/groups/worker-testkit';

/*
 * Checking each other in a family (docs/optional-verification.md 3.4, 6.10),
 * and letting someone in without words (3.2), through the app's own contacts
 * layer and the real crypto worker: Alice lets Bob in with one click (a
 * first-seen pin of him), Bob's device joins on first use, and the two compare
 * the same twelve words. They match writes, on Alice's side, the family's
 * check record and a verified pin of Bob from his entry, in one settings save;
 * They don't match writes nothing. The one-way path for an older app reads
 * the old join code and writes nothing either, whatever keys the server
 * planted.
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
        store: { subscribe: () => () => {}, getState: () => ({ unlockedUserId: ALICE }) },
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({ onStaleIdentity: () => {} }));
vi.mock('@/lib/trust/own-identity', () => ({
    openOwnIdentity: async () => ({ envelope: { keyVersion: 1 }, keyVersion: 1 }),
}));

const { compareAndSetSettings, readSettingsForFamilies, setContactGuard, contactGuardEntry } =
    await import('@/lib/trust/contacts');
const {
    familyCheckCode,
    familyCheckMatch,
    invitedRolesFor,
    letInWithoutWords,
    memberStanding,
    memberStandings,
    olderAppCode,
    signedInvitation,
} = await import('./family-trust');

const BOB_EMAIL = `${BOB}@example.com`;
const noLinks = async () => new Map();

/*
 * Alice's family with nobody else in it, her device running through lib/trust/contacts.ts as the app
 * does: the settings row with the server's compare-and-set, her contact guard in IndexedDB, and
 * the accounts the server serves by email (`serve`).
 */
async function aliceFamily() {
    kept.clear();
    const server = await familyServer();
    const ctx: GroupContext = await server.device();
    // No contacts yet: the testkit's device comes with pins of everyone, which this flow writes.
    const first = await ctx.settings.read();
    await ctx.settings.write(first.version, { ...first.settings, contacts: {} });
    const stored = server.people[ALICE].stored;
    auth.rpc.mockImplementation((operation, input) => ctx.rpc(operation as never, input as never));
    auth.settings.mockImplementation(async () => ({
        settings: stored.envelope,
        settingsKey: stored.key,
        settingsVersion: stored.version,
    }));
    auth.saveSettings.mockImplementation(
        async (input: { expectedVersion: number; nonce: string; ciphertext: string }) => {
            if (input.expectedVersion !== stored.version)
                throw new Error('Your settings changed on another device.');
            stored.version++;
            stored.envelope = {
                version: 2,
                settingsVersion: stored.version,
                nonce: input.nonce,
                ciphertext: input.ciphertext,
            } as SettingsEnvelope;
            return { settingsVersion: stored.version };
        },
    );
    const served = new Map<string, ContactIdentity>();
    const serve = (identity: (typeof server.people)[typeof BOB]['served']) =>
        served.set(BOB_EMAIL, {
            userId: BOB,
            email: BOB_EMAIL,
            name: 'Bob Lindqvist',
            identityVersion: 2,
            ...identity,
        } as ContactIdentity);
    serve(server.people[BOB].served);
    auth.lookupContact.mockImplementation(async (email: string) => ({
        contact: served.get(email)!,
    }));
    auth.contactSuccession.mockResolvedValue({ links: [] });
    // The same worker the family layer runs on (the testkit types its calls as the groups' only).
    const call = ctx.rpc as unknown as (operation: string, input: unknown) => Promise<never>;
    const sealer: GuardSealer = {
        ready: async () => {},
        ids: async (userId, contactIds) =>
            ((await call('contactGuardIds', { userId, contactIds })) as { ids: string[] }).ids,
        seal: async (userId, rows) =>
            (
                (await call('contactGuardSeal', { userId, rows })) as {
                    rows: { id: string; envelope: string }[];
                }
            ).rows,
        open: async (userId, kind, rows) =>
            (
                (await call('contactGuardOpen', { userId, kind, rows })) as {
                    rows: ({ contactId: string; value: unknown } | null)[];
                }
            ).rows,
    };
    setContactGuard({
        store: createIndexedDbContactGuard(sealer, `guard-${crypto.randomUUID()}`),
        persist: async () => true,
    });
    ctx.settings = {
        read: (options) => readSettingsForFamilies(ALICE, options),
        write: (version, settings) => compareAndSetSettings(ALICE, version, settings),
    };
    const { groupId, outcome } = await createFamily(ctx, 'Lindqvist');
    expect(outcome.status).toBe('landed');
    const queryClient = new QueryClient();
    /* Let them in, as the family page does, with what route 16 serves for Bob now. */
    const letBobIn = async (
        identity = server.people[BOB].served,
        invitation: Parameters<typeof letInWithoutWords>[4]['invitation'] = null,
    ) => {
        const result = await letInWithoutWords(queryClient, ALICE, ctx, groupId, {
            userId: BOB,
            email: BOB_EMAIL,
            identity,
            invitation,
        });
        if (result.outcome !== 'staged') throw new Error(result.outcome);
        expect(result.staged).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
        return result;
    };
    const settings = async () => (await readSettingsForFamilies(ALICE)).settings;
    const view = async () => {
        const synced = await syncGroup(ctx, groupId);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        return synced.view;
    };
    return { server, ctx, groupId, queryClient, serve, letBobIn, settings, view, stored };
}

const bob = { userId: BOB, email: BOB_EMAIL, name: 'Bob Lindqvist' };

/* Bob's device: let in, it joins on first use, then works out its own words for Alice. */
async function bobsWords(f: Awaited<ReturnType<typeof aliceFamily>>) {
    f.server.as(BOB);
    try {
        const ctx = await f.server.deviceOf(BOB);
        const { joinStatus } = await import('@/lib/groups/join');
        expect(await joinStatus(ctx, f.groupId)).toMatchObject({ status: 'joined' });
        const { served } = await fetchServed(ctx, f.groupId, 0);
        return await ctx.rpc('groupPairCode', {
            groupId: f.groupId,
            userId: ALICE,
            rosters: served.rosters,
        });
    } finally {
        f.server.as(ALICE);
    }
}

describe('checking each other in a family', () => {
    test('both screens show the same words; They match writes the check and a verified pin of Bob in one save, and They don’t match writes nothing', async () => {
        const f = await aliceFamily();
        await f.letBobIn();
        // Let in with no words: Alice holds Bob first seen, and the member list says Not verified.
        expect(await pinTrust((await f.settings()).contacts[BOB]!)).toBe('seen');
        expect((await memberStandings(ALICE, await f.view(), noLinks)).get(BOB)).toBe(
            'not-verified',
        );
        const theirs = await bobsWords(f);
        const mine = await familyCheckCode(f.ctx, f.groupId, BOB);
        expect(mine).toMatchObject({ status: 'code', rosterVersion: 2 });
        expect(theirs).toEqual({
            status: 'code',
            rosterVersion: 2,
            code: (mine as { code: string[] }).code,
        });
        const shown = mine as { rosterVersion: number; code: string[] };
        // They don't match (or the words differ): nothing at all is written.
        const before = f.stored.version;
        const other = [...shown.code.slice(1), shown.code[0]!];
        expect(
            await familyCheckMatch(f.queryClient, ALICE, f.ctx, f.groupId, bob, {
                rosterVersion: shown.rosterVersion,
                code: other,
            }),
        ).toEqual({ checked: false, verified: false });
        expect(f.stored.version).toBe(before);
        expect(await pinTrust((await f.settings()).contacts[BOB]!)).toBe('seen');
        // They match: the check record and the verified pin, in one save.
        expect(await familyCheckMatch(f.queryClient, ALICE, f.ctx, f.groupId, bob, shown)).toEqual({
            checked: true,
            verified: true,
        });
        expect(f.stored.version).toBe(before + 1);
        const after = await f.settings();
        expect(after.familyChecks?.[f.groupId]).toEqual({
            rosterVersion: 2,
            with: BOB,
            code: shown.code,
            checkedAt: expect.any(String),
        });
        expect(await pinTrust(after.contacts[BOB]!)).toBe('verified');
        // This device's guard moved with it, and the member list says Verified.
        expect(await contactGuardEntry(ALICE, BOB)).toMatchObject({ verified: true });
        expect((await memberStandings(ALICE, await f.view(), noLinks)).get(BOB)).toBe('verified');
    });

    test('They match reads the settings now, never a copy held from before', async () => {
        const f = await aliceFamily();
        await f.letBobIn();
        await bobsWords(f);
        const shown = (await familyCheckCode(f.ctx, f.groupId, BOB)) as {
            rosterVersion: number;
            code: string[];
        };
        // A copy one read left for the readers that only look, which does not open (as an unopened one
        // throws), until a fresh read replaces it.
        const inner = f.ctx.settings;
        let stale = true;
        f.ctx.settings = {
            read: async (options) => {
                if (options?.fresh) stale = false;
                else if (stale) throw new Error('A held copy was read.');
                return inner.read(options);
            },
            write: (version, settings) => inner.write(version, settings),
        };
        expect(
            await familyCheckMatch(f.queryClient, ALICE, f.ctx, f.groupId, bob, shown),
        ).toMatchObject({
            checked: true,
        });
    });

    test('over a pin taken on the family’s word, They match makes it this person’s own check: Verified', async () => {
        const f = await aliceFamily();
        await f.letBobIn();
        await bobsWords(f);
        const shown = (await familyCheckCode(f.ctx, f.groupId, BOB)) as {
            rosterVersion: number;
            code: string[];
        };
        // Bob's pin, as Trust as family left it before 3.7: his very keys, on the family's word.
        expect(await familyCheckMatch(f.queryClient, ALICE, f.ctx, f.groupId, bob, shown)).toEqual({
            checked: true,
            verified: true,
        });
        const loaded = await readSettingsForFamilies(ALICE);
        await compareAndSetSettings(ALICE, loaded.version, {
            ...loaded.settings,
            contacts: {
                ...loaded.settings.contacts,
                [BOB]: {
                    ...loaded.settings.contacts[BOB]!,
                    trustedVia: f.groupId,
                    trustedViaFamily: 'Lindqvist',
                } as never,
            },
        });
        expect((await memberStandings(ALICE, await f.view(), noLinks)).get(BOB)).toBe(
            'not-verified',
        );
        // They match again: the family's word goes, and the check is this person's own.
        expect(await familyCheckMatch(f.queryClient, ALICE, f.ctx, f.groupId, bob, shown)).toEqual({
            checked: true,
            verified: true,
        });
        const pin = (await f.settings()).contacts[BOB]! as {
            trustedVia?: unknown;
            trustedViaFamily?: unknown;
        };
        expect(pin.trustedVia ?? null).toBeNull();
        expect(pin.trustedViaFamily).toBeUndefined();
        expect(await pinTrust(pin as never)).toBe('verified');
        expect((await memberStandings(ALICE, await f.view(), noLinks)).get(BOB)).toBe('verified');
        // On an entry with other keys, his links decide. No answer leaves him unchecked, and fails nothing.
        const view = await f.view();
        const [other] = view.members.filter((member) => member.userId !== BOB);
        const { encryptionPublicKey } = other!;
        const members = view.members.map((member) =>
            member.userId === BOB ? { ...member, encryptionPublicKey } : member,
        );
        const refused = async () => Promise.reject(new TypeError('Failed to fetch'));
        expect((await memberStandings(ALICE, { members }, refused)).get(BOB)).toBe('not-verified');
    });

    test('the older-app path reads the old join code to the phone and writes nothing on this device, over keys the server planted too', async () => {
        const f = await aliceFamily();
        // The server served another account's keys as Bob's when Alice let him in.
        const planted = await account(BOB);
        f.serve(planted.served);
        await f.letBobIn(planted.served);
        const before = f.stored.version;
        const guard = await contactGuardEntry(ALICE, BOB);
        // The family's own record: Alice made it.
        const record = (await f.settings()).familyChecks?.[f.groupId];
        expect(record).toMatchObject({ how: 'created', rosterVersion: 1 });
        // Help Bob finish joining: the code his 0.10.0 phone compares.
        const old = await olderAppCode(f.ctx, f.groupId, BOB);
        expect(old).toHaveLength(12);
        expect(f.stored.version).toBe(before);
        expect(await contactGuardEntry(ALICE, BOB)).toEqual(guard);
        expect((await f.settings()).familyChecks?.[f.groupId]).toEqual(record);
        expect((await memberStandings(ALICE, await f.view(), noLinks)).get(BOB)).toBe(
            'not-verified',
        );
        // Taken as a family check's They match, the old code is no pair code: nothing saved.
        expect(
            await familyCheckMatch(f.queryClient, ALICE, f.ctx, f.groupId, bob, {
                rosterVersion: 2,
                code: old,
            }),
        ).toEqual({ checked: false, verified: false });
        expect(f.stored.version).toBe(before);
        expect(await pinTrust((await f.settings()).contacts[BOB]!)).toBe('seen');
    });
});

describe('Invite someone with Let them manage the family (docs/groups-design.md 3.2)', () => {
    /* Alice's signed invitation of Bob, as route 16 serves it with him once he accepted. */
    async function invitationOf(
        f: Awaited<ReturnType<typeof aliceFamily>>,
        roles: ('members' | 'billing' | 'guardian')[],
    ) {
        const signed = await signedInvitation(f.ctx, f.groupId, BOB_EMAIL, roles);
        return { ...signed, invitedBy: ALICE };
    }
    const admitted = (f: Awaited<ReturnType<typeof aliceFamily>>) => {
        const [admit] = f.server.sent('admit');
        return {
            roles: parseRoster(bytes(admit!.roster.statement)).members.find((m) => m.userId === BOB)
                ?.roles,
            keySeal: (admit as { keySeal?: { holderUserId: string } }).keySeal,
        };
    };

    test('Let them in admits Bob as a manager in one admission, with the family’s key, and he can change the family', async () => {
        const f = await aliceFamily();
        const invitation = await invitationOf(f, ['members']);
        // What the Let them in dialog says before anything is sent.
        await expect(
            invitedRolesFor(f.ctx, f.groupId, { email: BOB_EMAIL, invitation }),
        ).resolves.toEqual({ roles: ['members'], refused: false });
        await f.letBobIn(undefined, invitation);
        expect(f.server.sent('admit')).toHaveLength(1);
        expect(f.server.sent('member')).toHaveLength(0);
        expect(admitted(f)).toMatchObject({ roles: ['members'], keySeal: { holderUserId: BOB } });
        expect(f.server.members.get(BOB)?.roles).toEqual(['members']);
        // Bob's own device joins, opens the family's key sealed to him and makes a family folder,
        // which only someone who manages the family can.
        f.server.as(BOB);
        try {
            const ctx = await f.server.deviceOf(BOB);
            const { joinStatus } = await import('@/lib/groups/join');
            expect(await joinStatus(ctx, f.groupId)).toMatchObject({ status: 'joined' });
            const made = await stageChange(ctx, f.groupId, { kind: 'area', name: 'Photos' });
            expect(made).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
        } finally {
            f.server.as(ALICE);
        }
    });

    test('a page opened straight from the notification, before this device synced the family, still says what will happen', async () => {
        const f = await aliceFamily();
        const invitation = await invitationOf(f, ['members']);
        // A new worker session, as a tab the notification opened: no member list committed yet.
        const fresh = { ...f.ctx, ...(await f.server.device()), settings: f.ctx.settings };
        await expect(
            invitedRolesFor(fresh, f.groupId, { email: BOB_EMAIL, invitation }),
        ).resolves.toEqual({ roles: ['members'], refused: false });
    });

    test('a tab that hasn’t synced the family yet still signs the invitation', async () => {
        const f = await aliceFamily();
        const fresh = { ...f.ctx, ...(await f.server.device()), settings: f.ctx.settings };
        const signed = await signedInvitation(fresh, f.groupId, BOB_EMAIL, ['members']);
        await expect(
            invitedRolesFor(f.ctx, f.groupId, {
                email: BOB_EMAIL,
                invitation: { ...signed, invitedBy: ALICE },
            }),
        ).resolves.toEqual({ roles: ['members'], refused: false });
    });

    test('a statement whose signer the family doesn’t serve is refused and reported, not taken as unsigned', async () => {
        const f = await aliceFamily();
        const signed = await invitationOf(f, ['members']);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await expect(
            invitedRolesFor(f.ctx, f.groupId, {
                email: BOB_EMAIL,
                invitation: { ...signed, invitedBy: 'd4d4d4d4-0000-4000-8000-000000000004' },
            }),
        ).resolves.toEqual({ roles: [], refused: true, withoutManaging: true });
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });

    test('an admission giving other roles than the dialog showed is never sent', async () => {
        const f = await aliceFamily();
        const invitation = await invitationOf(f, ['members']);
        const result = await letInWithoutWords(f.queryClient, ALICE, f.ctx, f.groupId, {
            userId: BOB,
            email: BOB_EMAIL,
            identity: f.server.people[BOB].served,
            invitation,
            // Shown as a plain member (a preview from before the statement held, say).
            expectRoles: [],
        });
        expect(result).toMatchObject({
            outcome: 'staged',
            staged: { status: 'roles-changed', roles: ['members'] },
        });
        expect(f.server.sent('admit')).toEqual([]);
        expect(await f.ctx.store.outbox(ALICE, f.groupId)).toEqual([]);
    });

    test.each([
        ['never reached the server: dropped, and one giving what is shown now is signed', false],
        ['landed with its answer lost: heard of, and nothing new is signed', true],
    ])(
        'a kept admission of a manager, confirmed again as a plain member, that %s',
        async (_how, stored) => {
            const f = await aliceFamily();
            const invitation = await invitationOf(f, ['members']);
            const { api } = f.ctx;
            let down = true;
            let landed: Awaited<ReturnType<typeof api.admit>> | null = null;
            f.ctx.api = {
                ...api,
                pending: async () => ({
                    pending: f.server.members.get(BOB)?.state === 'active' ? [] : [{ userId: BOB }],
                }),
                admit: async (...call: Parameters<typeof api.admit>) => {
                    if (down && stored && !landed) landed = await api.admit(...call);
                    if (down) throw new GroupApiError('No answer.', 0, null, null);
                    // The same bytes again: answered as a replay of what was stored.
                    return landed ?? api.admit(...call);
                },
            } as never;
            const confirm = (expectRoles: ('members' | 'billing' | 'guardian')[]) =>
                letInWithoutWords(f.queryClient, ALICE, f.ctx, f.groupId, {
                    userId: BOB,
                    email: BOB_EMAIL,
                    identity: f.server.people[BOB].served,
                    invitation,
                    expectRoles,
                });
            expect(await confirm(['members'])).toMatchObject({
                staged: { status: 'sent', outcome: { status: 'pending' } },
            });
            // The invitation runs out, and the dialog says nothing of managing the family any more.
            const expired = f.ctx.now().getTime() + 8 * 86_400_000;
            f.ctx.now = () => new Date(expired);
            down = false;
            expect(await confirm([])).toMatchObject({
                staged: { status: 'sent', outcome: { status: 'landed' } },
            });
            const admits = f.server.sent('admit');
            expect(admits).toHaveLength(1);
            expect(f.server.members.get(BOB)?.roles).toEqual(stored ? ['members'] : []);
            expect(await f.ctx.store.outbox(ALICE, f.groupId)).toEqual([]);
        },
    );

    test('a kept admission of a manager, dropped as they are let in as a plain member, never lands when the new one can’t be made', async () => {
        const f = await aliceFamily();
        const invitation = await invitationOf(f, ['members']);
        const { api } = f.ctx;
        const waitsFor = takingTurns(f.ctx);
        let step: 'no-answer' | 'open-waits' | 'offline' | 'back' = 'no-answer';
        let opened: { done: ReturnType<typeof resumeOutbox> } | undefined;
        f.ctx.api = {
            ...api,
            pending: async () => {
                // Another open has read the kept admission, and waits for this one's turn to end.
                if (step === 'open-waits') {
                    opened = await waitsFor(() => resumeOutbox(f.ctx));
                    step = 'offline';
                }
                return { pending: [{ userId: BOB }] };
            },
            identities: async (...call: Parameters<typeof api.identities>) => {
                if (step !== 'offline') return api.identities(...call);
                step = 'back';
                throw new GroupApiError('No answer.', 0, null, null);
            },
            admit: async (...call: Parameters<typeof api.admit>) => {
                if (step === 'no-answer') throw new GroupApiError('No answer.', 0, null, null);
                return api.admit(...call);
            },
        } as never;
        const confirm = (expectRoles: ('members' | 'billing' | 'guardian')[]) =>
            letInWithoutWords(f.queryClient, ALICE, f.ctx, f.groupId, {
                userId: BOB,
                email: BOB_EMAIL,
                identity: f.server.people[BOB].served,
                invitation,
                expectRoles,
            });
        expect(await confirm(['members'])).toMatchObject({
            staged: { status: 'sent', outcome: { status: 'pending' } },
        });
        // The invitation ran out: the dialog lets him in as a plain member, and that fails.
        const expired = f.ctx.now().getTime() + 8 * 86_400_000;
        f.ctx.now = () => new Date(expired);
        step = 'open-waits';
        await expect(confirm([])).rejects.toThrow('No answer.');
        await opened!.done;
        expect(f.server.sent('admit')).toEqual([]);
        expect(f.server.members.get(BOB)?.state).not.toBe('active');
        expect(await f.ctx.store.outbox(ALICE, f.groupId)).toEqual([]);
    });

    test('whoever asked for the role manages no more: the check reads the member list as it is now', async () => {
        const f = await aliceFamily();
        await f.letBobIn(undefined, await invitationOf(f, ['members']));
        f.server.as(BOB);
        const bobs = await f.server.deviceOf(BOB);
        const { joinStatus } = await import('@/lib/groups/join');
        await joinStatus(bobs, f.groupId);
        const signed = await signedInvitation(bobs, f.groupId, 'carol@example.com', ['members']);
        f.server.as(ALICE);
        const carol = {
            email: 'carol@example.com',
            invitation: { ...signed, invitedBy: BOB },
        };
        expect(await invitedRolesFor(f.ctx, f.groupId, carol)).toEqual({
            roles: ['members'],
            refused: false,
        });
        // On Alice's other device Bob stops managing; this one hasn't synced since.
        const other = { ...f.ctx, ...(await f.server.device()), settings: f.ctx.settings };
        expect(
            await stageChange(other, f.groupId, { kind: 'roles', userId: BOB, roles: [] }),
        ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(await invitedRolesFor(f.ctx, f.groupId, carol)).toEqual({
            roles: [],
            refused: true,
            withoutManaging: true,
        });
    });

    test('expiry is judged by the clock when the admission is signed, not when Let them in was pressed', async () => {
        const f = await aliceFamily();
        const invitation = await invitationOf(f, ['members']);
        // Pressed a second before the invitation expires; signed after it, past the sync.
        const expires = f.ctx.now().getTime() + 7 * 86_400_000;
        let reads = 0;
        f.ctx.now = () => new Date(reads++ === 0 ? expires - 1000 : expires + 1000);
        await f.letBobIn(undefined, invitation);
        expect(admitted(f)).toEqual({ roles: [], keySeal: undefined });
    });

    test('an invitation nobody signed (an older client’s) lets them in as a plain member', async () => {
        const f = await aliceFamily();
        await expect(
            invitedRolesFor(f.ctx, f.groupId, { email: BOB_EMAIL, invitation: null }),
        ).resolves.toEqual({ roles: [], refused: false });
        await f.letBobIn(undefined, null);
        expect(admitted(f)).toEqual({ roles: [], keySeal: undefined });
        expect(f.server.members.get(BOB)?.roles).toEqual([]);
    });

    test('a statement that does not check out lets them in as a plain member, and is reported as refused', async () => {
        const f = await aliceFamily();
        const signed = await invitationOf(f, ['members']);
        const signature = bytes(signed.signature);
        signature[9]! ^= 1;
        const tampered = {
            ...signed,
            signature: btoa(String.fromCharCode(...signature))
                .replaceAll('+', '-')
                .replaceAll('/', '_')
                .replace(/=+$/, ''),
        };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await expect(
            invitedRolesFor(f.ctx, f.groupId, { email: BOB_EMAIL, invitation: tampered }),
        ).resolves.toEqual({ roles: [], refused: true, withoutManaging: true });
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
        // Signed for someone else's address: the same, and what it asks for isn't about them.
        await expect(
            invitedRolesFor(f.ctx, f.groupId, { email: 'carol@example.com', invitation: signed }),
        ).resolves.toEqual({ roles: [], refused: true });
        await f.letBobIn(undefined, tampered);
        expect(admitted(f)).toEqual({ roles: [], keySeal: undefined });
        expect(f.server.members.get(BOB)?.roles).toEqual([]);
    });
});

describe('who the member list shows as Verified (3.8)', () => {
    /* A digest as a list writes it, where a pin has it in hex. */
    const listed = (hex: string) => Buffer.from(hex, 'hex').toString('base64url');

    test('only a verified pin of this person’s own, agreeing with this device, of the very keys their entry names', async () => {
        const f = await aliceFamily();
        await f.letBobIn();
        const entry = (await f.view()).members.find((member) => member.userId === BOB)!;
        const { pinOf } = await import('@/lib/groups/worker-testkit');
        const verified = { ...(await pinOf(f.server.people[BOB])), userId: BOB };
        const agrees = { verified: true, changed: false };
        expect(await memberStanding(entry, verified, agrees)).toBe('verified');
        // Not this device's (the guard disagrees): the account changed.
        expect(await memberStanding(entry, verified, { verified: false, changed: true })).toBe(
            'changed',
        );
        // First seen, a family's word, or verified keys their entry doesn't name: not verified.
        expect(await memberStanding(entry, { ...verified, fingerprint: '' }, agrees)).toBe(
            'not-verified',
        );
        expect(
            await memberStanding(entry, { ...verified, trustedVia: f.groupId } as never, agrees),
        ).toBe('not-verified');
        const elsewhere = { ...(await pinOf(await account(BOB))), userId: BOB };
        expect(await memberStanding(entry, elsewhere, agrees)).toBe('not-verified');
        expect(await memberStanding(entry, null, undefined)).toBe('not-verified');
    });

    test('a verified contact who upgraded stays verified until their entry has the new keys, by their own signed link', async () => {
        const f = await aliceFamily();
        await f.letBobIn();
        const entry = (await f.view()).members.find((member) => member.userId === BOB)!;
        const { pinOf } = await import('@/lib/groups/worker-testkit');
        const people = f.server.people[BOB];
        const { kemPublicKey, keysSignature } = people.served;
        const replaced = { kemPublicKey, keysSignature };
        const { identity, link } = await people.upgrade();
        const served = publicIdentityOf(identity) as typeof people.served;
        const pin = {
            ...(await pinOf({ ...people, served })),
            userId: BOB,
        };
        const agrees = { verified: true, changed: false };
        const links = [{ kind: 'upgrade' as const, ...link, replaced }];
        const standing = (
            by: Partial<typeof pin> & { keysUpgradedAt?: string },
            with_: unknown[],
        ) => memberStanding(entry, { ...pin, ...by }, agrees, async () => with_ as typeof links);
        // Followed here, or their words compared only after it.
        expect(await standing({ keysUpgradedAt: '2026-12-23T00:00:00.000Z' }, links)).toBe(
            'verified',
        );
        expect(await standing({}, links)).toBe('verified');
        // Without the link, with one not signed by them, or for a pin of other keys: nothing says so.
        expect(await standing({}, [])).toBe('not-verified');
        const other = await (await account(BOB)).upgrade();
        const forged = { ...links[0]!, signature: other.link.signature };
        expect(await standing({}, [forged])).toBe('not-verified');
        expect(await standing({}, [{ ...links[0]!, kind: 'succession' }])).toBe('not-verified');
        const someone = await account(BOB);
        // A checked pin of theirs with one key that isn't the upgrade's.
        const stranger = someone.served;
        for (const key of [
            'encryptionPublicKey',
            'signingPublicKey',
            'mlDsaPublicKey',
            'kemPublicKey',
        ] as const) {
            const by = await pinOf({ ...people, served: { ...served, [key]: stranger[key] } });
            expect(await standing(by, links), key).toBe('not-verified');
        }
        // An entry with any key but the ones the upgrade replaced.
        for (const by of [
            { keyVersion: 0 },
            { encryptionPublicKey: stranger.encryptionPublicKey },
            { signingPublicKey: stranger.signingPublicKey },
            { mlDsaPublicKeyDigest: listed((await pinOf(someone)).mlDsaPublicKeyHash!) },
            { kemPublicKeyDigest: listed((await pinOf(someone)).kemPublicKeyHash!) },
        ])
            expect(
                await memberStanding({ ...entry, ...by }, pin, agrees, async () => links),
                Object.keys(by)[0],
            ).toBe('not-verified');
        // Another ML-KEM key, said to be theirs by a statement that isn't of it, or by nothing.
        const wrong = {
            ...entry,
            kemPublicKeyDigest: listed((await pinOf(someone)).kemPublicKeyHash!),
        };
        for (const by of [{ kemPublicKey: stranger.kemPublicKey, keysSignature }, undefined]) {
            const said = [{ ...links[0]!, replaced: by }] as typeof links;
            expect(await memberStanding(wrong, pin, agrees, async () => said)).toBe('not-verified');
            expect(await standing({}, [{ ...links[0]!, replaced: by }])).toBe('not-verified');
        }
    });

    test('a verified contact whose entry got their upgraded keys before this account looked them up stays verified', async () => {
        const f = await aliceFamily();
        await f.letBobIn();
        const before = (await f.view()).members.find((member) => member.userId === BOB)!;
        const { pinOf } = await import('@/lib/groups/worker-testkit');
        const people = f.server.people[BOB];
        const pin = { ...(await pinOf(people)), userId: BOB };
        const { identity, link } = await people.upgrade();
        const served = publicIdentityOf(identity) as typeof people.served;
        const now = await pinOf({ ...people, served });
        const entry = {
            ...before,
            keyVersion: link.newKeyVersion,
            encryptionPublicKey: served.encryptionPublicKey,
            mlDsaPublicKeyDigest: listed(now.mlDsaPublicKeyHash!),
            kemPublicKeyDigest: listed(now.kemPublicKeyHash!),
        };
        const agrees = { verified: true, changed: false };
        const links = [{ kind: 'upgrade' as const, ...link }];
        const standing = (at: object, by: object = {}, with_: unknown[] = links) =>
            memberStanding(
                { ...entry, ...at },
                { ...pin, ...by },
                agrees,
                async () => with_ as never,
            );
        expect(await standing({})).toBe('verified');
        // Keys that replaced theirs are never followed so: no link, or one that isn't signed by them.
        expect(await standing({}, {}, [])).toBe('not-verified');
        const stranger = await account(BOB);
        const { signature } = (await stranger.upgrade()).link;
        expect(await standing({}, {}, [{ ...links[0]!, signature }])).toBe('not-verified');
        expect(await standing({}, {}, [{ ...links[0]!, kind: 'succession' }])).toBe('not-verified');
        // The link leads from every key that is pinned, to every key the entry names.
        const other = await pinOf(stranger);
        for (const key of ['encryptionPublicKey', 'mlDsaPublicKey'] as const) {
            const old = { ...people.served, [key]: stranger.served[key] };
            const by = await pinOf({ ...people, served: old });
            expect(await standing({}, by), `pinned ${key}`).toBe('not-verified');
        }
        for (const by of [
            { keyVersion: link.newKeyVersion + 1 },
            { encryptionPublicKey: other.encryptionPublicKey },
            { signingPublicKey: other.signingPublicKey },
            { mlDsaPublicKeyDigest: listed(other.mlDsaPublicKeyHash!) },
            { kemPublicKeyDigest: listed(other.kemPublicKeyHash!) },
        ])
            expect(await standing(by), Object.keys(by)[0]).toBe('not-verified');
    });
});
