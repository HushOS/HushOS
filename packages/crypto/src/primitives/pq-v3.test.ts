import { describe, expect, test } from 'vitest';
import {
    kem1024Decapsulate,
    kem1024Encapsulate,
    kem1024Keypair,
    mlDsa87Keypair,
    mlDsa87Sign,
    mlDsa87Verify,
} from './pq-v3';

const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const flipped = (bytes: Uint8Array, at = 0) => {
    const copy = bytes.slice();
    copy[at]! ^= 1;
    return copy;
};

describe('ML-KEM-1024', () => {
    test('gives both sides one secret, and another for a changed ciphertext', () => {
        const pair = kem1024Keypair(random(64));
        const { ciphertext, sharedSecret } = kem1024Encapsulate(pair.publicKey);
        expect(kem1024Decapsulate(ciphertext, pair.secretKey)).toEqual(sharedSecret);
        expect(kem1024Decapsulate(flipped(ciphertext), pair.secretKey)).not.toEqual(sharedSecret);
        expect(kem1024Encapsulate(pair.publicKey).sharedSecret).not.toEqual(sharedSecret);
    });

    test('refuses a public key whose coefficients aren’t reduced, and one of another length', () => {
        const { publicKey, secretKey } = kem1024Keypair(random(64));
        // The first coefficient, twelve bits little endian, at the modulus itself: 3329 = 0xd01.
        const unreduced = publicKey.slice();
        unreduced[0] = 0x01;
        unreduced[1] = (unreduced[1]! & 0xf0) | 0x0d;
        expect(() => kem1024Encapsulate(unreduced)).toThrow('Invalid identity key');
        // One below it is a key like any other.
        unreduced[0] = 0x00;
        expect(kem1024Encapsulate(unreduced).ciphertext).toHaveLength(1568);
        expect(() => kem1024Encapsulate(publicKey.subarray(0, 1184))).toThrow('Invalid identity');
        expect(() => kem1024Decapsulate(new Uint8Array(1088), secretKey)).toThrow('envelope');
        expect(() => kem1024Keypair(random(32))).toThrow('seed');
    });
});

describe('ML-DSA-87', () => {
    test('verifies under its own key, context and message, and nothing else', () => {
        const pair = mlDsa87Keypair(random(32));
        const message = new TextEncoder().encode('statement');
        const signature = mlDsa87Sign(message, pair.secretKey, 'hushos/identity/v3');
        const holds = (
            over: Partial<{
                signature: Uint8Array;
                message: Uint8Array;
                key: Uint8Array;
                context: string;
            }>,
        ) =>
            mlDsa87Verify(
                over.signature ?? signature,
                over.message ?? message,
                over.key ?? pair.publicKey,
                over.context ?? 'hushos/identity/v3',
            );
        expect(holds({})).toBe(true);
        expect(holds({ context: 'hushos/identity/v1' })).toBe(false);
        expect(holds({ message: flipped(message) })).toBe(false);
        expect(holds({ key: mlDsa87Keypair(random(32)).publicKey })).toBe(false);
        expect(holds({ key: pair.publicKey.subarray(1) })).toBe(false);
        for (const at of [0, 64, 4626])
            expect(holds({ signature: flipped(signature, at) })).toBe(false);
        expect(holds({ signature: signature.subarray(1) })).toBe(false);
        // Hedged: signed twice, two signatures.
        expect(mlDsa87Sign(message, pair.secretKey, 'hushos/identity/v3')).not.toEqual(signature);
    });
});
