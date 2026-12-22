import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024, ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { describe, expect, it } from 'vitest';
import shared from '../../../../crates/hushos-core/fixtures/sizes.json';
import { SIZES, base64urlLength } from './sizes';

describe('the table of sizes', () => {
    it('is the Rust core’s, number for number', () => {
        expect(JSON.parse(JSON.stringify(SIZES))).toEqual(shared);
    });

    it('is what the lattice library makes', () => {
        for (const [kem, sizes] of [
            [ml_kem768, SIZES.mlKem[768]],
            [ml_kem1024, SIZES.mlKem[1024]],
        ] as const)
            expect(kem.lengths).toMatchObject({
                seed: sizes.seed,
                publicKey: sizes.publicKey,
                secretKey: sizes.secretKey,
                cipherText: sizes.ciphertext,
            });
        for (const [dsa, sizes] of [
            [ml_dsa65, SIZES.mlDsa[65]],
            [ml_dsa87, SIZES.mlDsa[87]],
        ] as const)
            expect(dsa.lengths).toMatchObject({
                seed: sizes.seed,
                publicKey: sizes.publicKey,
                secretKey: sizes.secretKey,
                signature: sizes.signature,
            });
    });

    it('counts Base64url characters without padding, whatever the remainder', () => {
        for (const bytes of [0, 1, 2, 3, 64, 72, 1184, 3373])
            expect(base64urlLength(bytes)).toBe(Buffer.alloc(bytes).toString('base64url').length);
    });
});
