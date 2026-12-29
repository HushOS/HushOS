import { afterEach, expect, test, vi } from 'vitest';

/*
 * Clients offer families only when /drive/capabilities says the server serves
 * groups. The answer must follow GROUPS_ENABLED both ways: a server with the
 * switch off that said `true` would send clients to routes that answer 501,
 * and one with it on that said `false` would hide families that work. The
 * switch is read when the environment loads, so each case loads the domain
 * afresh under its own value.
 */

vi.mock('./storage', () => ({ objectKey: () => '', primaryStore: () => ({}) }));

afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
});

async function capabilitiesWith(value: string | undefined, name = 'GROUPS_ENABLED') {
    vi.stubEnv(name, value);
    vi.resetModules();
    return (await import('./server')).capabilities();
}

test('capabilities report groups unless GROUPS_ENABLED is false, and on by default', async () => {
    expect((await capabilitiesWith('true')).groups).toBe(true);
    expect((await capabilitiesWith('false')).groups).toBe(false);
    expect((await capabilitiesWith(undefined)).groups).toBe(true);
    // Compose and .env files pass an unset value as empty: that is the default too.
    expect((await capabilitiesWith('')).groups).toBe(true);
});

test('capabilities say nothing of Photos until PHOTOS_ENABLED is true: clients show it only then', async () => {
    expect((await capabilitiesWith('true', 'PHOTOS_ENABLED')).photos).toBe(true);
    for (const off of ['false', '', undefined])
        expect(await capabilitiesWith(off, 'PHOTOS_ENABLED')).not.toHaveProperty('photos');
});

test('capabilities say that more versions are kept, and for a time to choose, only on a server that keeps them', async () => {
    expect((await capabilitiesWith('true', 'DRIVE_KEEP_VERSIONS_ENABLED')).keepVersions).toBe(true);
    for (const off of ['false', '', undefined])
        expect(await capabilitiesWith(off, 'DRIVE_KEEP_VERSIONS_ENABLED')).not.toHaveProperty(
            'keepVersions',
        );
});
