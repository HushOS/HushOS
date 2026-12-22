import type { CryptoResults } from '@hushos/crypto';
import { databaseExists } from '@hushos/drive/connection';
import { createDeviceReader } from '@hushos/drive/device-reader';
import { createIndexedDbMirror } from '@hushos/drive/mirror';
import { deviceSession, holdSession } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { dropDeviceSpace, keepDeviceSpace } from '@/lib/drive/drive';
import { FAMILY_BEING_CHECKED } from '@/lib/drive/space-registry';
import { checksAnnounced, onFamilySynced } from '@/lib/families/families-keys';
import { deviceFamily, showDeviceFamily } from '@/lib/families/device-family-state';
import { groupContext } from '@/lib/groups/client';
import type { GroupContext } from '@/lib/groups/context';
import { drawable } from '@/lib/groups/kept-state';
import { AREA_MIRROR_PREFIX, GROUPS_DATABASE } from '@/lib/groups/store';
import { settingsSeen } from '@/lib/trust/rollback-marks';

/*
 * The family's folders drawn from this device's copy before the server is asked
 * (docs/family-fast-open-design.md, section 3), once per unlock. Everything it opens was sealed here
 * after an accepted check: the member list's record, the folders' keys, and the rows a confirmed
 * pull left; the worker holds the record to the family guard, and opens them in a ledger that
 * nothing else reads. The rows are read once, before the family's own check has answered, and never
 * again.
 *
 * It ends with that check: whatever this device doesn't keep on being shown by it goes at once, and
 * a folder the check accepted once its own client has the folder open (`deviceFolderDone`). A check
 * that got no answer changes nothing. What can't be read, for any reason, isn't drawn: the pages
 * wait for the server, as they do without a copy.
 */

type Rpc = GroupContext['rpc'];

export async function drawFromDevice(userId: string) {
    const ctx = groupContext(userId);
    const same = holdSession(deviceSession, () => authClient.store.getState().unlockedUserId);
    const before = checksAnnounced();
    // The family's own check may answer at any await below: by then it speaks, not this.
    const mayDraw = (groupId: string) =>
        same() && (checksAnnounced().get(groupId) ?? 0) === (before.get(groupId) ?? 0);
    // Never made by asking: most accounts are in no family.
    if (typeof indexedDB === 'undefined' || !(await databaseExists(GROUPS_DATABASE))) return;
    // Reading the marks opens the settings key kept beside them, which the family guard is under.
    await settingsSeen(userId);
    for (const { groupId, record, areas } of await drawable(ctx)) {
        const guard = await ctx.guard.read(groupId);
        if (!guard || !mayDraw(groupId)) continue;
        const opened = await ctx.rpc('groupOpenDevice', { userId, groupId, record, guard, areas });
        const folders = await Promise.all(
            opened.areas.map((area) => folderFrom(ctx.rpc, groupId, area.workspaceId)),
        );
        const drawn = folders.flatMap((folder) => folder ?? []);
        // One family at most (docs/families-shared-pool.md decision 2).
        if (drawn.length && mayDraw(groupId)) {
            for (const { workspaceId, client } of drawn)
                keepDeviceSpace(workspaceId, { groupId, client });
            showDeviceFamily({
                userId,
                groupId,
                family: opened.areas[0]!.family,
                folders: drawn.map(({ workspaceId, rootId, name }) => ({
                    workspaceId,
                    rootId,
                    name,
                })),
            });
            return;
        }
        for (const { client } of drawn) client.close();
        close(ctx.rpc, groupId);
    }
}

/* One folder's reader and its name; null where this device holds no confirmed copy, or it doesn't open. */
async function folderFrom(rpc: Rpc, groupId: string, workspaceId: string) {
    const rows = await createIndexedDbMirror(AREA_MIRROR_PREFIX + workspaceId)
        .confirmed(workspaceId)
        .catch(() => null);
    if (!rows) return null;
    const reader = createDeviceReader(
        workspaceId,
        rows,
        (nodes): Promise<CryptoResults['driveOpenNodes']> =>
            rpc('groupReadDevice', { groupId, workspaceId, nodes }),
        FAMILY_BEING_CHECKED,
    );
    const top = await reader.top().catch(() => null);
    if (!top) return null;
    const client = Object.assign(Object.create(reader) as typeof reader, {
        // However it is let go of (lib/drive/space-registry.ts), its key and its name go too.
        close() {
            reader.close();
            close(rpc, groupId, workspaceId);
            const shown = deviceFamily();
            const folders = shown?.folders.filter((folder) => folder.workspaceId !== workspaceId);
            if (shown?.groupId === groupId)
                showDeviceFamily(folders!.length ? { ...shown, folders: folders! } : null);
        },
    });
    return { workspaceId, client, rootId: top.id, name: top.name };
}
/* The worker's part; locked, it holds none any more. */
function close(rpc: Rpc, groupId: string, workspaceId?: string) {
    // `rpc` throws at once, not later, when the account is locked.
    void (async () => rpc('groupCloseDevice', { groupId, workspaceId }))().catch(() => {});
}

/* The folder's own client has it open, from what the server confirmed. */
export const deviceFolderDone = dropDeviceSpace;

onFamilySynced((groupId, result) => {
    const shown = deviceFamily();
    if (!shown || shown.groupId !== groupId) return;
    // No answer: nothing is known to have changed.
    if (result.status === 'failed' && !result.refused) return;
    for (const { workspaceId } of shown.folders)
        if (
            result.status !== 'accepted' ||
            !result.areas.some((area) => area.workspaceId === workspaceId && area.opened)
        )
            dropDeviceSpace(workspaceId);
});
