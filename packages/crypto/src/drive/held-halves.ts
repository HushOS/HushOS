import { encode } from '../primitives/keys';

/*
 * That a statement's lattice half held: remembered by the statement and the ML-DSA key it was checked with, and by
 * nothing else, so a record listed again needs neither the half nor the check. Who has that key, and whether it is
 * their present one, is judged anew each time. Only what was good is remembered: a half that wasn't there may still
 * come. A session has one of these, and a lock leaves it behind (session.ts, forgetDriveKeys).
 */
const MOST = 50_000;
export type HeldHalves = ReturnType<typeof createHeldHalves>;

export function createHeldHalves(most = MOST) {
    const good = new Set<string>();
    return {
        /* The one name of a statement and a key. */
        async named(message: Uint8Array, mlDsaPublicKey: Uint8Array) {
            const parts = [new Uint8Array(message), new Uint8Array(mlDsaPublicKey)];
            const both = new Uint8Array(64);
            for (const [at, part] of parts.entries())
                both.set(new Uint8Array(await crypto.subtle.digest('SHA-256', part)), at * 32);
            return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', both)));
        },
        has: (name: string) => {
            const held = good.delete(name);
            // What is asked about is among the newest again.
            if (held) good.add(name);
            return held;
        },
        add(name: string) {
            good.add(name);
            // The one longest not asked about goes first: it only means that the half is asked for once more.
            if (good.size > most) good.delete(good.keys().next().value!);
        },
    };
}
