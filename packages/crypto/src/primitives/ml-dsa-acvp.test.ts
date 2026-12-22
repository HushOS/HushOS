import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { describe, expect, test } from 'vitest';
import { mlDsaKeypair } from './pq';
import { mlDsa87Keypair } from './pq-v3';
import acvp65 from '../../../../crates/hushos-core/fixtures/ml-dsa-65-acvp.json';
import acvp87 from '../../../../crates/hushos-core/fixtures/ml-dsa-87-acvp.json';

/*
 * NIST's FIPS 204 ACVP vectors for ML-DSA-65 and ML-DSA-87 (usnistgov/ACVP-Server,
 * a subset; each fixture names the commit and files). The Rust core checks the
 * same files in crates/hushos-core/src/primitives/pq.rs: both implementations must
 * pass every case before either library is upgraded (docs/identity-pq-design.md 1).
 */
const hex = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));
type SigGen = {
    tcId: number;
    deterministic: boolean;
    rnd?: string;
    sk: string;
    pk: string;
    context: string;
    message: string;
    signature: string;
};

describe.each([
    { name: 'ML-DSA-65', acvp: acvp65, library: ml_dsa65, keypair: mlDsaKeypair },
    { name: 'ML-DSA-87', acvp: acvp87, library: ml_dsa87, keypair: mlDsa87Keypair },
])('$name ACVP', ({ acvp, library, keypair }) => {
    test('key generation from ξ gives the published public and secret keys', () => {
        expect(acvp.keyGen.length).toBeGreaterThanOrEqual(5);
        for (const vector of acvp.keyGen) {
            const { publicKey, secretKey } = keypair(hex(vector.seed));
            expect(publicKey, `tcId ${vector.tcId}`).toEqual(hex(vector.pk));
            expect(secretKey, `tcId ${vector.tcId}`).toEqual(hex(vector.sk));
        }
    });

    test('signing with a context gives the published signatures, deterministic and with the given rnd', () => {
        const cases: SigGen[] = acvp.sigGen;
        expect(cases.filter((vector) => vector.deterministic).length).toBeGreaterThanOrEqual(4);
        expect(cases.filter((vector) => !vector.deterministic).length).toBeGreaterThanOrEqual(2);
        for (const vector of cases) {
            const context = hex(vector.context);
            const message = hex(vector.message);
            const signature = library.sign(message, hex(vector.sk), {
                context,
                extraEntropy: vector.deterministic ? false : hex(vector.rnd!),
            });
            expect(signature, `tcId ${vector.tcId}`).toEqual(hex(vector.signature));
            expect(library.verify(signature, message, hex(vector.pk), { context })).toBe(true);
        }
    });

    test('verification accepts the valid signatures and refuses every modification, malformed hints included', () => {
        for (const reason of ['hint', 'commitment', 'signature - z', 'modified message', 'valid'])
            expect(
                acvp.sigVer.some((vector) => vector.reason.includes(reason)),
                reason,
            ).toBe(true);
        expect(acvp.sigVer.some((vector) => vector.testPassed)).toBe(true);
        for (const vector of acvp.sigVer) {
            let valid: boolean;
            try {
                valid = library.verify(hex(vector.signature), hex(vector.message), hex(vector.pk), {
                    context: hex(vector.context),
                });
            } catch {
                valid = false;
            }
            expect(valid, `tcId ${vector.tcId}: ${vector.reason}`).toBe(vector.testPassed);
        }
    });
});
