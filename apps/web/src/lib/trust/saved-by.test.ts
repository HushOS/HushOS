import type { DriveNode } from '@hushos/drive/client';
import { beforeEach, expect, test, vi } from 'vitest';

/* Whose name goes into "changed or damaged after … saved it": of somebody whose signature checked, and nobody else. */
const [ME, MAYA, ANNA, STRANGER] = [1, 2, 3, 4].map(
    (n) => `a0000000-0000-4000-8000-00000000000${n}`,
) as [string, string, string, string];
const held = vi.hoisted(() => ({
    pins: [] as { userId: string; trustedVia?: string }[],
    family: null as { groupId: string } | null,
    asked: 0,
}));
vi.mock('@/lib/auth/auth-view', () => ({
    unlockedNow: () => 'a0000000-0000-4000-8000-000000000001',
}));
vi.mock('@/lib/trust/contacts', () => ({
    contactPins: async () => Object.fromEntries(held.pins.map((pin) => [pin.userId, pin])),
}));
vi.mock('@/lib/drive/drive', () => ({ familySpaceOf: () => held.family }));
vi.mock('@/lib/groups/api', () => ({
    groupsApi: {
        group: async () => {
            held.asked++;
            return { members: [{ userId: ANNA, name: 'Anna Berg', email: 'anna@example.com' }] };
        },
    },
}));
const { savedBy } = await import('./saved-by');
const { fileAsOf } = await import('./looked-at');
beforeEach(() => Object.assign(held, { pins: [], family: null, asked: 0 }));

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
