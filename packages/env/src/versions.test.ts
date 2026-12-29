import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/* A key change without past keys seals every version of a file again, which a file that keeps many would stop. */
/* What else a server needs to start. */
const ELSE = {
    APP_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
    STORAGE_ENDPOINT: 'http://127.0.0.1:3900',
    STORAGE_BUCKET: 'hushos-test',
    STORAGE_ACCESS_KEY_ID: 'test-key',
    STORAGE_SECRET_ACCESS_KEY: 'test-secret',
    EMAIL_ADAPTER: 'log',
    EMAIL_FROM: 'HushOS <test@localhost>',
    BILLING_PROVIDER: 'none',
};
beforeEach(() => {
    vi.resetModules();
    for (const [name, value] of Object.entries(ELSE)) vi.stubEnv(name, value);
});
afterEach(() => {
    vi.unstubAllEnvs();
});
const start = async (keep: string, pastKeys: string) => {
    vi.stubEnv('DRIVE_KEEP_VERSIONS_ENABLED', keep);
    vi.stubEnv('DRIVE_PAST_KEYS_ENABLED', pastKeys);
    return (await import('./server')).validateServerEnv();
};

test('a server doesn’t start with more versions kept and past keys off', async () => {
    await expect(start('true', '')).rejects.toThrow('DRIVE_PAST_KEYS_ENABLED');
    vi.resetModules();
    expect((await start('true', 'true')).DRIVE_KEEP_VERSIONS_ENABLED).toBe(true);
});
test('it keeps no more unless it is told to', async () => {
    expect((await start('', '')).DRIVE_KEEP_VERSIONS_ENABLED).toBe(false);
});
