import 'fake-indexeddb/auto';
import type * as driveClientModule from '@hushos/drive/client';
import type { DriveNode } from '@hushos/drive/client';
import { RECORD_UNSURE } from '@hushos/drive/trust';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as contactsModule from '@/lib/trust/contacts';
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
vi.mock('@/lib/trust/contacts', async (original) => {
    const contacts = {};
    return {
        ...(await original<typeof contactsModule>()),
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
const { authClient } = await import('@/lib/auth/auth-client');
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
