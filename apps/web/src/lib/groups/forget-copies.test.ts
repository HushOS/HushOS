// @vitest-environment node
import 'fake-indexeddb/auto';
import { afterEach, expect, test, vi } from 'vitest';
import type * as Store from './store';

/*
 * A family's folder that was deleted: what this browser could make again of it goes too, before the folder
 * is no longer remembered as one to clear (sync.ts forgetRetired), whether or not Photos was ever open.
 */

const session = { open: () => true, generation: () => 0, signedOut: () => {} };
vi.mock('@/lib/account/device-session', () => ({ deviceSession: session }));
const mirrors = vi.hoisted(() => ({ deleted: [] as string[][] }));
vi.mock('./store', async (original) => ({
    ...(await original<typeof Store>()),
    deleteAreaMirrors: async (ids: string[]) => void mirrors.deleted.push(ids),
}));
vi.mock('./api', () => ({ groupsApi: {} }));
vi.mock('@/components/ui/toast', () => ({ toast: {} }));
vi.mock('@/lib/trust/contacts', () => ({ familyGuardStore: {} }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe: () => {} } } }));
const { photoThumbnails } = await import('@/lib/photos/thumbnail-store');
const { groupContext } = await import('./client');
/* As the app's own checks of a family call it. */
const forgetCopies = (ids: string[]) => groupContext('me').forgetCopies(ids);
afterEach(() => vi.restoreAllMocks());

const keep = async (versionId: string, workspaceId: string) =>
    (await photoThumbnails.writing())([{ versionId, workspaceId, bytes: new Uint8Array(4) }]);

test('its small pictures go with its mirror, and no other folder’s', async () => {
    await keep('gone', 'retired');
    await keep('stays', 'house');
    await forgetCopies(['retired']);
    expect([...(await photoThumbnails.read(['gone', 'stays'])).keys()]).toEqual(['stays']);
    expect(mirrors.deleted).toEqual([['retired']]);
});

test('pictures that couldn’t be deleted leave the folder to be cleared again', async () => {
    vi.spyOn(photoThumbnails, 'forget').mockRejectedValue(new Error('The disk is busy.'));
    await expect(forgetCopies(['retired'])).rejects.toThrow('The disk is busy.');
});
