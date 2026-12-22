import { ml_kem1024, ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { describe, expect, test } from 'vitest';
import { kemDecapsulate, kemEncapsulate, kemKeypair } from './pq';
import { kem1024Decapsulate, kem1024Encapsulate, kem1024Keypair } from './pq-v3';
import acvp from '../../../../crates/hushos-core/fixtures/ml-kem-acvp.json';

/*
 * NIST's FIPS 203 ACVP vectors for ML-KEM-768 and ML-KEM-1024
 * (usnistgov/ACVP-Server, a subset; the fixture names the commit and files). The
 * Rust core checks the same file in crates/hushos-core/src/primitives/kem_acvp.rs:
 * two libraries that agree with each other could still share a mistake.
 */
const hex = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));

describe.each([
    {
        name: 'ML-KEM-768',
        cases: acvp.sets['768'],
        library: ml_kem768,
        keypair: kemKeypair,
        encapsulate: kemEncapsulate,
        decapsulate: kemDecapsulate,
    },
    {
        name: 'ML-KEM-1024',
        cases: acvp.sets['1024'],
        library: ml_kem1024,
        keypair: kem1024Keypair,
        encapsulate: kem1024Encapsulate,
        decapsulate: kem1024Decapsulate,
    },
])('$name ACVP', ({ cases, library, keypair, encapsulate, decapsulate }) => {
    test('key generation from d and z gives the published keys', () => {
        expect(cases.keyGen.length).toBeGreaterThanOrEqual(3);
        for (const vector of cases.keyGen) {
            const { publicKey, secretKey } = keypair(hex(vector.d + vector.z));
            expect(publicKey, `tcId ${vector.tcId}`).toEqual(hex(vector.ek));
            expect(secretKey, `tcId ${vector.tcId}`).toEqual(hex(vector.dk));
        }
    });

    test('encapsulation with the given randomness gives the published ciphertext and secret', () => {
        expect(cases.encapsulation.length).toBeGreaterThanOrEqual(3);
        for (const vector of cases.encapsulation) {
            const { cipherText, sharedSecret } = library.encapsulate(hex(vector.ek), hex(vector.m));
            expect(cipherText, `tcId ${vector.tcId}`).toEqual(hex(vector.c));
            expect(sharedSecret, `tcId ${vector.tcId}`).toEqual(hex(vector.k));
        }
    });

    test('decapsulation gives the published secret, for a modified ciphertext too', () => {
        const reasons = new Set(cases.decapsulation.map((vector) => vector.reason));
        expect(reasons).toEqual(new Set(['valid decapsulation', 'modified ciphertext']));
        for (const vector of cases.decapsulation)
            expect(decapsulate(hex(vector.c), hex(vector.dk)), `tcId ${vector.tcId}`).toEqual(
                hex(vector.k),
            );
    });

    test('a key is used only if it passes the standard’s checks', () => {
        const takes = (use: () => unknown) => {
            try {
                use();
                return true;
            } catch {
                return false;
            }
        };
        const both = new Set([true, false]);
        expect(new Set(cases.encapsulationKeyCheck.map((at) => at.testPassed))).toEqual(both);
        expect(new Set(cases.decapsulationKeyCheck.map((at) => at.testPassed))).toEqual(both);
        for (const vector of cases.encapsulationKeyCheck)
            expect(
                takes(() => encapsulate(hex(vector.ek))),
                `tcId ${vector.tcId}: ${vector.reason}`,
            ).toBe(vector.testPassed);
        const ciphertext = hex(cases.decapsulation[0]!.c);
        for (const vector of cases.decapsulationKeyCheck)
            expect(
                takes(() => decapsulate(ciphertext, hex(vector.dk))),
                `tcId ${vector.tcId}: ${vector.reason}`,
            ).toBe(vector.testPassed);
    });
});
