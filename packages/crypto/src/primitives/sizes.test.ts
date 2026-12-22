import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { describe, expect, it } from 'vitest';
import shared from '../../../../crates/hushos-core/fixtures/sizes.json';
import { SIZES, base64urlLength } from './sizes';

describe('the table of sizes', () => {
    it('is the Rust core’s, number for number', () => {
        expect(JSON.parse(JSON.stringify(SIZES))).toEqual(shared);
    });

    it('is what the lattice library makes', () => {
        expect(ml_kem768.lengths).toMatchObject({
            seed: SIZES.mlKem[768].seed,
            publicKey: SIZES.mlKem[768].publicKey,
            secretKey: SIZES.mlKem[768].secretKey,
            cipherText: SIZES.mlKem[768].ciphertext,
        });
        expect(ml_dsa65.lengths).toMatchObject({
            seed: SIZES.mlDsa[65].seed,
            publicKey: SIZES.mlDsa[65].publicKey,
            secretKey: SIZES.mlDsa[65].secretKey,
            signature: SIZES.mlDsa[65].signature,
        });
    });

    it('counts Base64url characters without padding, whatever the remainder', () => {
        for (const bytes of [0, 1, 2, 3, 64, 72, 1184, 3373])
            expect(base64urlLength(bytes)).toBe(Buffer.alloc(bytes).toString('base64url').length);
    });
});
