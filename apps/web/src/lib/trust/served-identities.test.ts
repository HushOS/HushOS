// @vitest-environment node
import type { AnyIdentityEnvelope } from '@hushos/crypto/identity-v3';
import { beforeEach, expect, test, vi } from 'vitest';
import { account } from '@/lib/groups/worker-testkit';

/*
 * This account's identity and its earlier ones are two answers of the server, and another device can
 * replace the keys between them. The worker refuses a pair out of order, and that failure locks the
 * account (packages/auth client.test.ts); one with an earlier identity missing leaves what was
 * sealed to it shut. The real worker opens what is read here.
 */

const USER = 'a1a1a1a1-0000-4000-8000-000000000002';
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
    identity: vi.fn(),
    identityHistory: vi.fn(),
    settings: vi.fn(),
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        ...auth,
        store: { subscribe: () => () => {}, getState: () => ({ unlockedUserId: USER }) },
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({ onStaleIdentity: () => {} }));

const { openIdentity } = await import('./contacts');
const { groupContext } = await import('@/lib/groups/client');

const opened = () =>
    auth.rpc.mock.calls
        .filter(([operation]) => operation === 'identityOpen')
        .map(([, input]) => [
            input.identity.keyVersion,
            input.history.map((earlier: AnyIdentityEnvelope) => earlier.keyVersion),
        ]);
let first: AnyIdentityEnvelope;
let second: AnyIdentityEnvelope;
beforeEach(async () => {
    vi.resetAllMocks();
    kept.clear();
    const alice = await account(USER);
    const device = await alice.device();
    first = alice.now.identity;
    second = (await device.call('identitySucceed', { userId: USER, identity: first })).identity;
    auth.rpc.mockImplementation((operation, input) => device.call(operation, input));
    // The settings key keeps this device's marks for the account.
    auth.settings.mockResolvedValue({
        settings: null,
        settingsKey: alice.stored.key,
        settingsVersion: 0,
    });
    auth.identity.mockResolvedValue({ identity: second });
    auth.identityHistory.mockResolvedValue({ identities: [first] });
});

test('keys replaced between the two answers are asked for once more, and opened as they fit', async () => {
    auth.identity.mockResolvedValueOnce({ identity: first });
    expect((await openIdentity(USER, true)).keyVersion).toBe(2);
    auth.identityHistory.mockResolvedValueOnce({ identities: [] });
    expect((await openIdentity(USER, true)).keyVersion).toBe(2);
    expect(opened()).toEqual([
        [2, [1]],
        [2, [1]],
    ]);
    // What fits is taken as it is.
    expect(auth.identity).toHaveBeenCalledTimes(4);
    await openIdentity(USER, true);
    expect(auth.identity).toHaveBeenCalledTimes(5);
});

test('a pair that still doesn’t fit is no answer, and never the worker’s to judge', async () => {
    auth.identity.mockResolvedValue({ identity: first });
    await expect(openIdentity(USER, true)).rejects.toMatchObject({
        status: 0,
        message: 'Couldn’t reach HushOS. Check your connection and try again.',
    });
    expect(opened()).toEqual([]);
});

test('what a family’s list is signed with is read the same way', async () => {
    auth.identity.mockResolvedValueOnce({ identity: first });
    const { identity, history } = await groupContext(USER).identities();
    expect([identity.keyVersion, history.map((earlier) => earlier.keyVersion)]).toEqual([2, [1]]);
});

test('an account whose first keys carry a later number opens with none before them', async () => {
    auth.identityHistory.mockResolvedValue({ identities: [] });
    expect((await openIdentity(USER, true)).keyVersion).toBe(2);
    expect(opened()).toEqual([[2, []]]);
});
