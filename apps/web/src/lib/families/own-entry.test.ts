// @vitest-environment node
import { createIdentity, type IdentityEnvelopeV2 } from '@hushos/crypto/identity';
import {
    publicIdentityOf,
    upgradeToV3,
    type AnyIdentityEnvelope,
} from '@hushos/crypto/identity-v3';
import { publicKeyBytes } from '@hushos/crypto/fingerprint';
import type { RosterMember } from '@hushos/crypto/groups';
import { expect, test, vi } from 'vitest';

/* Whether an account still holds the keys a family's list names, with real identities. */
const USER = 'b2b2b2b2-0000-4000-8000-000000000001';
const served = vi.hoisted(() => ({ identity: null as unknown, history: [] as unknown[] }));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        identity: async () => ({ identity: served.identity }),
        identityHistory: async () => ({ identities: served.history }),
    },
}));
const { holdsEntry } = await import('./own-entry');

test('its present keys and its earlier ones are held; those it had before starting over aren’t', async () => {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const first = (await createIdentity(root, USER)) as IdentityEnvelopeV2;
    const upgraded = (await upgradeToV3(root, USER, first)).identity;
    const other = await createIdentity(crypto.getRandomValues(new Uint8Array(32)), USER);
    const digest = async (key: string) =>
        Buffer.from(await crypto.subtle.digest('SHA-256', publicKeyBytes(key))).toString(
            'base64url',
        );
    const entry = async (envelope: AnyIdentityEnvelope): Promise<RosterMember> => {
        const keys = publicIdentityOf(envelope);
        return {
            userId: USER,
            keyVersion: keys.keyVersion,
            encryptionPublicKey: keys.encryptionPublicKey,
            signingPublicKey: keys.signingPublicKey,
            mlDsaPublicKeyDigest: await digest(keys.mlDsaPublicKey!),
            kemPublicKeyDigest: await digest(keys.kemPublicKey!),
            status: 'active',
            roles: ['members'],
            sinceVersion: 1,
        };
    };
    served.identity = upgraded;
    served.history = [first];
    expect(await holdsEntry(await entry(upgraded))).toBe(true);
    expect(await holdsEntry(await entry(first))).toBe(true);
    expect(await holdsEntry(await entry(other))).toBe(false);
});
