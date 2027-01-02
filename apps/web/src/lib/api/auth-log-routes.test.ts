// @vitest-environment node
import { authLogAction, groupLogAction } from '@hushos/logging';
import { expect, test } from 'vitest';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * The log names a request to the auth and the group routes by an allowlist kept in the logging
 * package, away from the routes: one added here and not there would be logged as "unknown".
 */
const UUID = '0b7f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4';
/* The paths served under `prefix`, as requests arrive: each parameter filled in. */
async function served(prefix: RegExp) {
    const routes = (await loadApi()).routes as unknown as ApiRoute[];
    const paths = [...new Set(routes.map((r) => r.path).filter((path) => prefix.test(path)))];
    expect(paths.length).toBeGreaterThan(20);
    return paths.map((path) => path.replace(/:[^/]+/g, UUID));
}

/* The same allowlist decides which /api/auth paths are served at all: one it doesn't know answers 404. */
test('every auth route is logged under its own name, and served', async () => {
    const real = await served(/^\/api\/auth\//);
    expect(real.filter((path) => authLogAction(path) === 'unknown')).toEqual([]);
});

/* Group routes carry group, account, area and invitation ids in their paths: none is logged. */
test('every group route is logged under its own pattern', async () => {
    const real = await served(/^\/api\/(groups|invitations)(\/|$)/);
    expect(real.filter((path) => groupLogAction(path) === 'unknown')).toEqual([]);
    expect(real.map(groupLogAction).filter((action) => action.includes(UUID))).toEqual([]);
    // An id in capitals is one too.
    expect(groupLogAction(`/api/groups/${UUID.toUpperCase()}/rosters`)).toBe('groups/:id/rosters');
});
