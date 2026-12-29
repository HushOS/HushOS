import { toast } from '@/components/ui/toast';
import { deviceSession } from '@/lib/account/device-session';
import { draftEnds } from '@/lib/editor/draft-ends';
import { authClient } from '@/lib/auth/auth-client';
import {
    compareAndSetSettings,
    familyGuardStore,
    openIdentity,
    readSettingsForFamilies,
} from '@/lib/trust/contacts';
import { onThisDevice } from '@/lib/platform/no-answer';
import { servedIdentities } from '@/lib/trust/served-identities';
import { groupsApi } from './api';
import { forgetCopies } from './forget-copies';
import { familyGuardOf, groupWriteLock, type GroupContext, type RotationSource } from './context';
import {
    createIndexedDbGroupStore,
    createUnavailableGroupStore,
    areaMirrors,
    type GroupStore,
} from './store';

/*
 * The families data layer as the app runs it: the real routes, the crypto
 * worker behind the auth client, IndexedDB, the settings document and Web
 * Locks. One context per unlocked account; the rotation source arrives with
 * the family folder clients (plan steps 6 and 7).
 */

let store: GroupStore | undefined;
function deviceStore() {
    store ??=
        typeof indexedDB === 'undefined'
            ? createUnavailableGroupStore()
            : createIndexedDbGroupStore(undefined, deviceSession);
    return store;
}

let rotations: RotationSource | null = null;

/* Every lock and unlock moves this on (GroupContext.session). */
let unlocks = 0;
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId !== previous.unlockedUserId) unlocks++;
});
export function provideRotations(source: RotationSource | null) {
    rotations = source;
}

export function groupContext(userId: string): GroupContext {
    const requireUnlocked = () => {
        if (authClient.store.getState().unlockedUserId !== userId)
            throw new Error('Unlock your account first.');
    };
    // This browser's storage, each failure of its own marked as such: it says nothing of a family.
    return {
        userId,
        api: groupsApi,
        rpc: (operation, input) => {
            requireUnlocked();
            return authClient.rpc(operation, input);
        },
        store: onThisDevice(deviceStore()),
        settings: {
            read: (options) => readSettingsForFamilies(userId, options),
            write: (version, settings) => compareAndSetSettings(userId, version, settings),
        },
        guard: onThisDevice(familyGuardOf(familyGuardStore, userId)),
        session: () => unlocks,
        lock: groupWriteLock,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => new Date(),
        identities: () => servedIdentities(authClient),
        openIdentity: () => openIdentity(userId, true),
        // Loaded with the first wipe only: it brings the uploads with it.
        forgetFolders: async (workspaceIds) =>
            (await import('./forget-folders')).forgetFolders(userId, workspaceIds),
        forgetCopies,
        mirrored: areaMirrors,
        drafts: onThisDevice({
            read: () => draftEnds().read(userId),
            hold: (...held) => draftEnds().hold(userId, ...held),
            holds: () => draftEnds().holds(userId),
            letGo: (groupId) => draftEnds().letGo(userId, groupId),
            end: (workspaceIds, stay) => draftEnds().end(userId, workspaceIds, stay),
        } satisfies GroupContext['drafts']),
        get rotations() {
            return rotations;
        },
        // What stopped for good waits to be read: they're still in the family.
        removalEnded: (words, removed) =>
            void toast.add(
                removed
                    ? { type: 'success', title: words }
                    : { type: 'error', title: words, timeout: 0 },
            ),
    };
}
