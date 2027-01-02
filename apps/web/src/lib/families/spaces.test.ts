import 'fake-indexeddb/auto';
import type * as driveClientModule from '@hushos/drive/client';
import type { DriveNode } from '@hushos/drive/client';
import { newWait } from '@hushos/drive/act-wait';
import { PENDING, RECORD_UNSURE, shownIntegrity } from '@hushos/drive/trust';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as contactsModule from '@/lib/trust/contacts';
import type * as syncModule from '@/lib/groups/sync';
import type { AreaState } from '@/lib/groups/sync';
import { FAMILY_NOT_ACCEPTED } from '@/lib/drive/space-registry';
import { AREA, AREA_2, GROUP, USER, harness, noAnswer } from '@/lib/groups/test-harness';

/*
 * What a family folder's client signs again by: its check, over the family's member list and the
 * members' keys as the server gives them. Without the keys the check still answers, and may call a
 * record verified by a key its writer has replaced, so nothing is signed by such an answer. The
 * worker's check itself is tested in packages/crypto; here it answers as told.
 */
const { ctx } = vi.hoisted(() => ({ ctx: { current: null as unknown } }));
vi.mock('@/lib/groups/client', () => ({
    groupContext: () => ctx.current,
    provideRotations: () => {},
}));
/* What this device's guard notes, how often it has moved, and whether it can be read. */
const guard = vi.hoisted(() => ({ moved: 0, reads: true }));
vi.mock('@/lib/trust/contacts', async (original) => {
    const contacts = {};
    return {
        ...(await original<typeof contactsModule>()),
        guardRevision: () => guard.moved,
        trustedSigners: async () => {
            if (!guard.reads) throw new Error('The guard couldn’t be read.');
            return {};
        },
        contactPins: async () => contacts,
        familyCheckedOnAccount: async () => true,
    };
});
/* What the folder's client was given, for the copy's judges, which only the crypto worker asks for. */
const given = vi.hoisted(() => ({ options: null as driveClientModule.DriveClientOptions | null }));
vi.mock('@hushos/drive/client', async (original) => {
    const real = await original<typeof driveClientModule>();
    return {
        ...real,
        createDriveClient: (...args: Parameters<typeof real.createDriveClient>) => {
            given.options = args[2] ?? null;
            return real.createDriveClient(...args);
        },
    };
});
/* The folder as the family's next check finds it, and what happens before whoever asked goes on. */
const check = vi.hoisted(() => ({ finds: null as unknown, meanwhile: () => {} }));
vi.mock('@/lib/groups/sync', async (original) => ({
    ...(await original<typeof syncModule>()),
    checkGroup: async (_ctx: unknown, groupId: string) => {
        const { familySynced } = await import('./families-keys');
        const result = { status: 'accepted', areas: [check.finds] } as never;
        familySynced(groupId, result);
        check.meanwhile();
        return result;
    },
}));
/* The key changes started here: each takes the folder's lock first. */
const walked = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/drive/folder-walk-lock', () => ({ folderWalkLock: walked }));
const { authClient } = await import('@/lib/auth/auth-client');
const { driveClient, lookedAt, refreshKeyChange, refusedNow } = await import('@/lib/drive/drive');
const { driveApi } = await import('@/lib/drive/drive-api');
const { NotYet } = await import('@/lib/drive/transfers/held-files');
const { areaClient, openArea, openForSearch, pruneAreas, seeFamilyShares } =
    await import('./spaces');
const { familySynced, forgetWords } = await import('./families-keys');
const { groupsApi } = await import('@/lib/groups/api');
const family = harness();
ctx.current = family.ctx;

const state = {
    workspaceId: AREA,
    name: 'Photos',
    opened: {},
    view: { root: { id: 'root' }, rotation: null, changeSeq: 1, workspaceKeyVersion: 1 },
} as unknown as AreaState;
const record = {
    id: 'plans',
    workspaceId: AREA,
    kind: 'folder',
    metadataVersion: 1,
    metadataEnvelope: 'sealed',
    metadataSigner: USER,
    metadataSignature: 'signed',
    currentVersion: null,
} as unknown as DriveNode;

/* The worker's answer, and whether the server gives the members' keys. */
const world = { listed: true, keys: true };
const answer = family.ctx.api.identities.bind(family.ctx.api);
let asked: ReturnType<typeof vi.spyOn>;
let client: ReturnType<typeof areaClient>;
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    Object.assign(world, { listed: true, keys: true });
    Object.assign(guard, { moved: 0, reads: true });
    check.meanwhile = () => {};
    walked.mockClear();
    asked = vi.spyOn(family.ctx.api, 'identities').mockImplementation(async (...input) => {
        if (!world.keys) throw noAnswer();
        return answer(...input);
    });
    vi.spyOn(authClient, 'rpc').mockImplementation((async (operation: string) => {
        if (operation !== 'groupVerify') throw new Error(`unexpected ${operation}`);
        return {
            loaded: world.listed,
            nodes: [{ id: record.id, metadata: 'verified', via: 'roster', versions: [] }],
        };
    }) as never);
    client = areaClient(USER, GROUP, state);
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    pruneAreas(GROUP, []);
});
const seconds = (count: number) => vi.setSystemTime(Date.now() + count * 1000);
/* A listing's check: it shows what it can, and signs nothing. */
const listing = () => given.options!.verify!(AREA, []);

test('nothing is signed by a check without the members’ keys, however it answers', async () => {
    world.keys = false;
    await expect(client.checkToSign(record)).rejects.toThrow(RECORD_UNSURE);
    await expect(client.checkNow([record])).rejects.toThrow(RECORD_UNSURE);
    world.keys = true;
    expect(await client.checkToSign(record)).toMatchObject({ metadata: 'verified' });
});

test('nor by one without the member list', async () => {
    world.listed = false;
    await expect(client.checkToSign(record)).rejects.toThrow(RECORD_UNSURE);
    world.listed = true;
    expect(await client.checkToSign(record)).toMatchObject({ metadata: 'verified' });
});

test('a copy isn’t judged without the members’ keys; a key change, which judges nobody, goes on', async () => {
    world.keys = false;
    await expect(given.options!.rotationTrust!(true)).rejects.toThrow(RECORD_UNSURE);
    expect(await given.options!.rotationTrust!()).toMatchObject({ groupId: GROUP });
    world.keys = true;
    expect(await given.options!.rotationTrust!(true)).toMatchObject({ groupId: GROUP });
});

test('while the keys don’t load, listings ask again after some seconds, and what signs asks at once', async () => {
    world.keys = false;
    await listing();
    seconds(5);
    await listing();
    await listing();
    expect(asked).toHaveBeenCalledTimes(1);
    seconds(6);
    await listing();
    expect(asked).toHaveBeenCalledTimes(2);
    world.keys = true;
    await client.checkToSign(record);
    expect(asked).toHaveBeenCalledTimes(3);
    // Loaded: kept for a minute, for what signs too.
    seconds(50);
    await client.checkToSign(record);
    await listing();
    expect(asked).toHaveBeenCalledTimes(3);
    seconds(11);
    await listing();
    expect(asked).toHaveBeenCalledTimes(4);
});

test('what the guard notes of the members’ keys is read again once it moved, and soon where it couldn’t be', async () => {
    await listing();
    await listing();
    expect(asked).toHaveBeenCalledTimes(1);
    guard.moved++;
    await client.checkToSign(record);
    await listing();
    expect(asked).toHaveBeenCalledTimes(2);
    guard.moved++;
    guard.reads = false;
    // Without the notes it reads as it did before there were any, and signs as it did.
    expect(await client.checkToSign(record)).toMatchObject({ metadata: 'verified' });
    await listing();
    expect(asked).toHaveBeenCalledTimes(3);
    guard.reads = true;
    await client.checkToSign(record);
    expect(asked).toHaveBeenCalledTimes(4);
    guard.moved++;
    guard.reads = false;
    await listing();
    seconds(11);
    await listing();
    expect(asked).toHaveBeenCalledTimes(6);
});

test('what somebody wrote whose account is gone is checked by the keys the server kept of them', async () => {
    const GONE = 'a0000000-0000-4000-8000-000000000009';
    asked.mockResolvedValue({
        identities: [{ userId: GONE, identity: null, links: [] }],
        next: null,
    });
    // Text as long as their keys are.
    const keys = {
        keyVersion: 2,
        encryptionPublicKey: 'x'.repeat(43),
        signingPublicKey: 'e'.repeat(43),
        mlDsaPublicKey: 'm'.repeat(2603),
        kemPublicKey: 'k'.repeat(1579),
    };
    const people = [{ id: GONE, identityVersion: 2, keysSignature: 'word', links: [], ...keys }];
    const writers = vi.spyOn(driveApi, 'writers').mockResolvedValue({ people } as never);
    const checks = vi.mocked(authClient.rpc);
    const judged = () => (checks.mock.lastCall![1] as { writers: unknown[]; signs: boolean }) ?? {};
    const theirs = (signature: string) =>
        ({ ...record, metadataSigner: GONE, metadataSignature: signature }) as never;
    const kept = { userId: GONE, served: { ...keys, keysSignature: 'word' }, links: [] };

    // In version 1 for what is shown, never for what is signed by the answer.
    await client.checkToSign({ ...record, metadataSigner: { id: GONE } } as never);
    expect(judged()).toMatchObject({ signs: true, writers: [{ userId: GONE, served: null }] });
    expect(writers).not.toHaveBeenCalled();
    await given.options!.verify!(AREA, [theirs('signed')]);
    expect(judged()).toMatchObject({ signs: false, writers: [kept] });
    expect(writers).toHaveBeenCalledWith(AREA, { nodeIds: [record.id], versionIds: [] });
    // In version 2 for both, and for a copy's judges.
    const longer = 'A'.repeat(102);
    const named = [{ kind: 'node' as const, id: 'other', people: [{ id: GONE, longer: true }] }];
    expect(await given.options!.rotationTrust!(true, named)).toMatchObject({ writers: [kept] });
    await given.options!.verify!(AREA, [theirs(longer)], true);
    expect(judged()).toMatchObject({ signs: true, writers: [kept] });
    expect(writers).toHaveBeenCalledTimes(1);
});

test('what a person does hands its judges the halves it was given, and waits for people as long as it may', async () => {
    const GUEST = 'a0000000-0000-4000-8000-000000000008';
    const checks = vi.mocked(authClient.rpc);
    const halves = { batches: [], records: [] };
    const theirs = { ...record, metadataSigner: GUEST, metadataSignature: 'A'.repeat(102) };
    const writers = vi.spyOn(driveApi, 'writers').mockReturnValue(new Promise(() => {}));
    const wait = { ...newWait(), left: 20 };
    await given.options!.verify!(AREA, [theirs as never], true, { halves, wait });
    expect(checks.mock.lastCall![1]).toMatchObject({ halves, signs: true });
    // What goes on by the check has none made without an answer about somebody it is about, whom nobody here knows.
    const by = (id: string, longer = true) => [
        { kind: 'node' as const, id: record.id, people: [{ id, longer }] },
    ];
    const made = checks.mock.calls.length;
    const whole = (records: ReturnType<typeof by>) =>
        given.options!.verify!(AREA, [theirs as never], true, { halves, wait, whole: records });
    await expect(whole(by(GUEST))).rejects.toThrow(RECORD_UNSURE);
    expect(checks.mock.calls).toHaveLength(made);
    await whole(by(GUEST, false));
    await whole(by('somebody-else'));
    const named = [{ kind: 'node' as const, id: 'other', people: [{ id: GUEST, longer: true }] }];
    expect(await given.options!.rotationTrust!(true, named, wait)).toMatchObject({
        unanswered: [GUEST],
    });
    expect(writers).toHaveBeenCalledTimes(1);
    // A listing is given none.
    await given.options!.verify!(AREA, [record as never]);
    expect(checks.mock.lastCall![1]).not.toHaveProperty('halves');
});

test('a check for files waiting to go in opens the folder, which no page or index may have done', async () => {
    check.finds = { ...state, write: 'writable' };
    const open = vi.spyOn(client, 'open');
    open.mockRejectedValueOnce(new Error('The server didn’t answer.'));
    await expect(refusedNow(AREA, () => true)).rejects.toBeInstanceOf(NotYet);
    open.mockResolvedValueOnce({} as never);
    expect(await refusedNow(AREA, () => true)).toEqual({ refused: null });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith(USER);
});

test('keys still changing are no refusal yet; a folder that is read only here is one', async () => {
    const open = vi.spyOn(client, 'open').mockResolvedValue({} as never);
    check.finds = { ...state, write: 'keys-changed' };
    await expect(refusedNow(AREA, () => true)).rejects.toBeInstanceOf(NotYet);
    // One whose key this device can't open at all is refused too, and never opened for it.
    check.finds = { ...state, write: 'read-only', opened: null };
    expect((await refusedNow(AREA, () => true))?.refused).toEqual(expect.any(String));
    expect(open).not.toHaveBeenCalled();
    check.finds = { ...state, write: 'read-only' };
    expect((await refusedNow(AREA, () => true))?.refused).toBe('This folder is read only here.');
});

test('what somebody looked at is judged by the family as each accepted check leaves it, and asked about once', async () => {
    const halves = vi.spyOn(driveApi, 'signatureHalves');
    halves.mockResolvedValue({ batches: [], records: [] });
    const plans = {
        ...record,
        metadataSignature: 'A'.repeat(102),
        integrity: PENDING,
    } as DriveNode;
    const verdict = () => shownIntegrity(lookedAt.look(plans)?.answer?.checks ?? null)?.metadata;
    const close = lookedAt.show(plans);
    await vi.waitFor(() => expect(verdict()).toBe('verified'));
    // Whoever wrote it has left since.
    vi.mocked(authClient.rpc).mockImplementation((async () => ({
        loaded: true,
        nodes: [{ id: record.id, metadata: 'former-member', via: 'roster', versions: [] }],
    })) as never);
    familySynced(GROUP, { status: 'accepted', areas: [state] } as never);
    await vi.waitFor(() => expect(verdict()).toBe('former-member'));
    expect(halves).toHaveBeenCalledTimes(1);
    close();
});

test('a folder goes on as accepted through a check without an answer, and closes with an end', () => {
    const accepted = { status: 'accepted', areas: [{ ...state, write: 'writable' }] } as never;
    const stands = () => given.options!.confirms!();
    familySynced(GROUP, accepted);
    familySynced(GROUP, { status: 'failed', error: 'offline', unanswered: true });
    expect(stands()).toBe(true);
    familySynced(GROUP, { status: 'failed', error: 'x' });
    expect(stands()).toBe(false);
    // Nor does the next check without an answer open it again.
    familySynced(GROUP, { status: 'failed', error: 'offline', unanswered: true });
    expect(stands()).toBe(false);
    familySynced(GROUP, accepted);
    expect(stands()).toBe(true);
});

test('a family that ends while its folder opens has nothing of it built after that', async () => {
    familySynced(GROUP, { status: 'accepted', areas: [state] } as never);
    vi.spyOn(client, 'open').mockImplementation((async () => {
        familySynced(GROUP, { status: 'failed', error: 'not signed' });
    }) as never);
    const built = vi.spyOn(client, 'buildCatalogue').mockResolvedValue(undefined);
    await expect(openArea(USER, GROUP, state)).rejects.toThrow(FAMILY_NOT_ACCEPTED);
    expect(built).not.toHaveBeenCalled();
});

test.each<[string, Partial<AreaState>]>([
    ['its key no longer opens', { opened: null }],
    ['its top folder isn’t there', { view: { ...state.view, root: null } }],
])(
    'a folder still in the family isn’t opened once a newer check finds that %s',
    async (_, found) => {
        const finds = (area: AreaState) =>
            familySynced(GROUP, { status: 'accepted', areas: [area] } as never);
        finds(state);
        const open = vi.spyOn(client, 'open').mockImplementation((async () => {
            finds({ ...state, ...found });
        }) as never);
        const built = vi.spyOn(client, 'buildCatalogue').mockResolvedValue(undefined);
        await expect(openArea(USER, GROUP, state)).rejects.toThrow(FAMILY_NOT_ACCEPTED);
        expect(open).toHaveBeenCalledTimes(1);
        // Asked again, its client isn't even tried: it may still hold what it opened before.
        await expect(openArea(USER, GROUP, state)).rejects.toThrow(FAMILY_NOT_ACCEPTED);
        expect(open).toHaveBeenCalledTimes(1);
        expect(built).not.toHaveBeenCalled();
    },
);

test('folders waiting to be opened for search: one deleted meanwhile isn’t, and the rest are', async () => {
    vi.spyOn(authClient.store, 'getState').mockReturnValue({ unlockedUserId: USER } as never);
    const phase = vi.spyOn(driveClient, 'catalogueState', 'get');
    const own = (now: string) => phase.mockReturnValue({ phase: now } as never);
    let ready = () => {};
    vi.spyOn(driveClient, 'subscribeCatalogue').mockImplementation((heard) => {
        ready = heard as () => void;
        return () => {};
    });
    own('opening');
    const second = { ...state, workspaceId: AREA_2 };
    familySynced(GROUP, { status: 'accepted', areas: [state, second] } as never);
    const opens = [client, areaClient(USER, GROUP, second)].map((of) => {
        vi.spyOn(of, 'buildCatalogue').mockResolvedValue(undefined);
        return vi.spyOn(of, 'open').mockResolvedValue({} as never);
    });
    const pass = openForSearch(USER, GROUP, 'Berg', [state, second], 1);
    familySynced(GROUP, { status: 'accepted', areas: [second] } as never);
    own('ready');
    ready();
    await pass;
    expect(opens.map((open) => open.mock.calls.length)).toEqual([0, 1]);
});

/* As a removal sent again at a start does: unseen, what somebody shared ends with the next key change. */
test('what is shared is seen before any check has said how the family stands, and not once one closed it', async () => {
    client = areaClient(USER, GROUP, { ...state, write: 'writable' });
    const keep = vi.fn();
    const seen = vi.spyOn(client, 'seenFamilyShares').mockResolvedValue({ rosterVersion: 5, keep });
    vi.spyOn(groupsApi, 'group').mockResolvedValue({ head: { version: 5 }, members: [] } as never);
    const view = { members: [], rosterVersion: 5 } as never;
    forgetWords();
    await seeFamilyShares(USER, GROUP, view);
    expect(keep).toHaveBeenCalledTimes(1);
    familySynced(GROUP, { status: 'failed', error: 'not signed' });
    await seeFamilyShares(USER, GROUP, view);
    expect(seen).toHaveBeenCalledTimes(1);
});

test('a sign-out while the family is checked opens nothing after it', async () => {
    const open = vi.spyOn(client, 'open').mockResolvedValue({} as never);
    let signedIn = true;
    check.finds = { ...state, write: 'writable' };
    const checking = refusedNow(AREA, () => signedIn);
    signedIn = false;
    await checking;
    expect(open).not.toHaveBeenCalled();
});

/* Fails if a family found over while it was being checked has its folder’s keys changed by what that check began with. */
test('a check an end overtook starts no key change', async () => {
    const changing = (id: string) => ({
        ...state,
        rootListed: true,
        view: {
            ...state.view,
            root: { id: 'root', keyEpoch: 2 },
            rotation: { id, nodeId: 'root', targetEpoch: 2 },
        },
    });
    check.finds = changing('first');
    await refreshKeyChange({ workspaceId: AREA });
    expect(walked).toHaveBeenCalledTimes(1);
    // By the walks' own clock: none asks again within a few seconds.
    const later = performance.now() + 60_000;
    vi.spyOn(performance, 'now').mockReturnValue(later);
    check.finds = changing('second');
    const ends = vi.fn(() => familySynced(GROUP, { status: 'wiped' }));
    check.meanwhile = ends;
    await refreshKeyChange({ workspaceId: AREA });
    expect(ends).toHaveBeenCalledTimes(1);
    expect(walked).toHaveBeenCalledTimes(1);
});
