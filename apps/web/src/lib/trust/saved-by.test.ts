import type { DriveNode } from '@hushos/drive/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as LookedAt from './looked-at';

/* Whose name goes into "changed or damaged after … saved it": of somebody whose signature checked, and nobody else. */
const [ME, MAYA, ANNA, STRANGER] = [1, 2, 3, 4].map(
    (n) => `a0000000-0000-4000-8000-00000000000${n}`,
) as [string, string, string, string];
const held = vi.hoisted(() => ({
    pins: [] as { userId: string; trustedVia?: string }[],
    family: null as { groupId: string } | null,
    asked: 0,
    lookedAt: undefined as ReturnType<typeof LookedAt.createLookedAt> | undefined,
}));
vi.mock('@/lib/auth/auth-view', () => ({
    unlockedNow: () => 'a0000000-0000-4000-8000-000000000001',
}));
vi.mock('@/lib/trust/contacts', () => ({
    contactPins: async () => Object.fromEntries(held.pins.map((pin) => [pin.userId, pin])),
}));
vi.mock('@/lib/drive/drive', () => ({
    familySpaceOf: () => held.family,
    get lookedAt() {
        return held.lookedAt;
    },
}));
vi.mock('@/lib/groups/api', () => ({
    groupsApi: {
        group: async () => {
            held.asked++;
            return { members: [{ userId: ANNA, name: 'Anna Berg', email: 'anna@example.com' }] };
        },
    },
}));
const { savedBy } = await import('./saved-by');
const { createLookedAt, fileAsOf } = await import('./looked-at');
beforeEach(() => Object.assign(held, { pins: [], family: null, asked: 0 }));
afterEach(() => void vi.useRealTimers());

const file = (signer: string, version: string | null = 'verified', more: object = {}) =>
    ({
        currentVersion: { signer: { id: signer } },
        integrity: { metadata: 'verified', version, ...more },
    }) as unknown as DriveNode;
const maya = { userId: MAYA, name: 'Maya Lindqvist', email: 'maya@example.com' };

test('this person, a contact by this person’s own name for them, and a member of the family', async () => {
    held.pins = [maya];
    expect(await savedBy(file(ME))).toBe('you');
    expect(await savedBy(file(MAYA))).toBe('Maya');
    expect(held.asked).toBe(0);
    held.family = { groupId: 'g' };
    expect(await savedBy(file(ANNA, 'seen'))).toContain('Anna Berg');
});
test('a contact held on the family’s word is told from others by their address', async () => {
    held.pins = [{ ...maya, trustedVia: 'g' }];
    expect(await savedBy(file(MAYA))).toBe('Maya Lindqvist (maya@example.com)');
});
test('nobody, where the signature didn’t check or the one who made it can’t be named', async () => {
    held.pins = [maya];
    for (const said of ['mismatch', 'unsigned', 'unchecked', 'suspect', null])
        expect(await savedBy(file(MAYA, said)), String(said)).toBeNull();
    expect(await savedBy(file(STRANGER))).toBeNull();
    held.family = { groupId: 'g' };
    expect(await savedBy(file(STRANGER))).toBeNull();
});
test('after a key change the writer it kept, and nobody where the change doesn’t vouch for one', async () => {
    held.pins = [maya];
    const rekeyed = (bound: boolean) => ({
        rekeyed: { metadata: null, version: { bound, writer: { id: MAYA } } },
    });
    expect(await savedBy(file(STRANGER, 'verified', rekeyed(true)))).toBe('Maya');
    expect(await savedBy(file(MAYA, 'verified', rekeyed(false)))).toBeNull();
});
test('an earlier version by its own check, never by that of the version there is now', async () => {
    held.pins = [maya];
    const now = file(ME, 'verified', {
        rekeyed: { metadata: null, version: { bound: true, writer: { id: ME } } },
    });
    const earlier = (integrity: string) =>
        fileAsOf(
            now,
            { signer: { id: MAYA }, keyEpoch: 1, content: null } as never,
            { integrity, rekeyed: null } as never,
        );
    expect(await savedBy(earlier('unsigned'))).toBeNull();
    expect(await savedBy(earlier('verified'))).toBe('Maya');
});

/* A row never says more of a record in version 2 than that it waits: gone by that, nobody would ever be named. */
test('one in version 2 is asked about first, unless the viewer that has it open did, and for ten seconds', async () => {
    vi.useFakeTimers();
    held.pins = [maya];
    const waiting = () =>
        ({
            ...file(MAYA, 'unchecked', { waits: { metadata: null, version: 'unasked' } }),
            id: 'file',
            currentVersion: { id: 'one', signature: 'A'.repeat(102), signer: { id: MAYA } },
        }) as unknown as DriveNode;
    let asked = 0;
    const store = (version: string, came: Promise<void>) => {
        let whole = false;
        asked = 0;
        held.lookedAt = createLookedAt(() => ({
            ask: async () => {
                asked++;
                await came;
                whole = true;
            },
            judge: async () =>
                ({
                    checks: { metadata: 'verified', version: whole ? version : 'unchecked' },
                    whole,
                }) as never,
            whole: () => whole,
        }));
        return held.lookedAt;
    };
    store('verified', Promise.resolve());
    expect(await savedBy(waiting())).toBe('Maya');
    // What came is kept: opened or saved once more, nothing is asked again.
    expect(await savedBy(waiting())).toBe('Maya');
    expect(asked).toBe(1);
    store('bad-signature', Promise.resolve());
    expect(await savedBy(waiting())).toBeNull();
    // Open in the viewer, whose answer is on its way.
    let comes = () => {};
    const viewer = store('verified', new Promise((done) => (comes = done)));
    const closed = viewer.show(waiting());
    const said = savedBy(waiting());
    comes();
    expect(await said).toBe('Maya');
    closed();
    expect(asked).toBe(1);
    // No answer: the words come all the same, without a name.
    store('verified', new Promise((done) => (comes = done)));
    const without = vi.fn();
    void savedBy(waiting()).then(without);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(without).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(without).toHaveBeenCalledWith(null);
    comes();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(without).toHaveBeenCalledOnce();
});
