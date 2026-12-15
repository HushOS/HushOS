import type { DriveClient } from '@hushos/drive/client';
import { afterEach, expect, test, vi } from 'vitest';

/*
 * Whose drive a folder is in decides how an upload there is checked and whose storage a refusal is
 * about. Taken for a share, a family folder's upload would lose its key-change wait and its family's
 * checks; taken for one's own, a share's would be offered this person's own Trash to make room.
 */

const { driveClient, forgetSpace, inShare, registerSpace } = await import('./drive');

afterEach(() => {
    forgetSpace('family-ws');
    vi.restoreAllMocks();
});

test('only a workspace that is neither one’s own nor a family folder’s is someone else’s drive', () => {
    const own = vi.spyOn(driveClient, 'drawnWorkspace', 'get');
    own.mockReturnValue({ workspaceId: 'my-ws' } as DriveClient['drawnWorkspace']);
    registerSpace('family-ws', {
        client: { close() {}, knows: () => false } as unknown as DriveClient,
        groupId: 'g1',
        refuseWrite: () => null,
    });
    expect(inShare({ workspaceId: 'my-ws' })).toBe(false);
    expect(inShare({ workspaceId: 'family-ws' })).toBe(false);
    expect(inShare({ workspaceId: 'mayas-ws' })).toBe(true);
    // Forgotten here (the family was left): still the family's, refused as that, never a share.
    forgetSpace('family-ws');
    expect(inShare({ workspaceId: 'family-ws' })).toBe(false);
    // Locked: nothing is known, so nothing is taken for someone else's.
    own.mockReturnValue(undefined);
    expect(inShare({ workspaceId: 'mayas-ws' })).toBe(false);
});
