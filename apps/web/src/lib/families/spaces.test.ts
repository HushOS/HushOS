import 'fake-indexeddb/auto';
import type * as driveClientModule from '@hushos/drive/client';
import type { DriveNode } from '@hushos/drive/client';
import { RECORD_UNSURE } from '@hushos/drive/trust';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as contactsModule from '@/lib/trust/contacts';
import type * as syncModule from '@/lib/groups/sync';
import type { AreaState } from '@/lib/groups/sync';
import { AREA, GROUP, USER, harness, noAnswer } from '@/lib/groups/test-harness';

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
/* The folder as the family's next check finds it. */
const check = vi.hoisted(() => ({ finds: null as unknown }));
vi.mock('@/lib/groups/sync', async (original) => ({
    ...(await original<typeof syncModule>()),
    syncGroup: async () => ({ status: 'accepted', areas: [check.finds] }),
}));
const { authClient } = await import('@/lib/auth/auth-client');
const { refusedNow } = await import('@/lib/drive/drive');
const { NotYet } = await import('@/lib/drive/transfers/held-files');
const { areaClient, pruneAreas } = await import('./spaces');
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

test('a sign-out while the family is checked opens nothing after it', async () => {
    const open = vi.spyOn(client, 'open').mockResolvedValue({} as never);
    let signedIn = true;
    check.finds = { ...state, write: 'writable' };
    const checking = refusedNow(AREA, () => signedIn);
    signedIn = false;
    await checking;
    expect(open).not.toHaveBeenCalled();
});
