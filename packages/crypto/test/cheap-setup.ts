import type * as HashWasm from 'hash-wasm';
import { vi } from 'vitest';
import { KEY_STRETCHING } from '../src/protocol';

/*
 * A setup file for suites that check what the server does with a password or a backup code, several a
 * test, not how long a guess takes: both are stretched at next to nothing. Both ends of a test stretch
 * alike, so a right one stays right and a wrong one wrong. It changes the constant and the library in
 * the test's own process; the code itself has no way to ask for less. This package's own suites run
 * at the real costs, and hold them (drive/links.test.ts, account/two-step.test.ts).
 */
Object.assign(KEY_STRETCHING['argon2id-custom'], { memory: 8, iterations: 1, parallelism: 1 });
vi.mock('hash-wasm', async (importOriginal) => {
    const real = await importOriginal<typeof HashWasm>();
    const cheap = { memorySize: 8, iterations: 1, parallelism: 1 };
    return {
        ...real,
        argon2id: (options: Parameters<typeof HashWasm.argon2id>[0]) =>
            real.argon2id({ ...options, ...cheap }),
    };
});
