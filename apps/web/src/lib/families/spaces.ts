import type { WaitingTold } from '@hushos/drive/api';
import type { GroupView, GroupWriter, SharingPolicy } from '@hushos/crypto';
import type { NodeView, WorkspaceView } from '@hushos/drive/api';
import {
    createDriveClient,
    createIndexedDbMirror,
    RotationUnopenedError,
    type DriveClient,
} from '@hushos/drive/client';
import { namedInNodes } from '@hushos/drive/named-records';
import { RECORD_UNSURE, RecordShort, type Pin } from '@hushos/drive/trust';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { deviceSession } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving } from '@/lib/auth/auth-view';
import {
    contactPins,
    familyCheckedOnAccount,
    guardRevision,
    marksKeyReady,
    identityInUse,
    openIdentity,
    renewIdentity,
    trustedSigners,
} from '@/lib/trust/contacts';
import { asFirstUse } from '@/lib/groups/family-checks';
import { linksSeen } from '@/lib/drive/links-seen';
import {
    driveClient,
    driveKeys,
    dropDeviceSpace,
    familyChecked,
    familyFoldersChanged,
    familyFoldersOpening,
    forgetSpace,
    lookedAt,
    onSpacesClosed,
    pruneSpaces,
    registerSpace,
    saidKept,
} from '@/lib/drive/drive';
import { folderWalkLock } from '@/lib/drive/folder-walk-lock';
import { FAMILY_NOT_ACCEPTED, FOLDER_GONE } from '@/lib/drive/space-registry';
import { NotYet } from '@/lib/drive/transfers/held-files';
import { driveApi, writeGate } from '@/lib/drive/drive-api';
import { familyContext, type FamilyDetail } from '@/lib/families/families';
import {
    familyClosed,
    onFamilySynced,
    standing,
    standingFolder,
    stands,
} from '@/lib/families/families-keys';
import { canManage } from '@/lib/families/families-shell';
import type { DeviceFamily } from '@/lib/families/device-family-state';
import { familyIndexed, forgetFamilyIndex } from '@/lib/families/family-index-state';
import { countFinishedRotation } from '@/lib/drive/rotation';
import { unopenedWords, type UnopenedWords } from '@/lib/drive/unopened-items';
import { restoredSeen } from '@/lib/drive/restored';
import { restoreTransfers, transfers } from '@/lib/drive/transfers/transfers';
import { sayWaiting } from '@/lib/drive/wait-notice';
import { groupsApi } from '@/lib/groups/api';
import { provideRotations } from '@/lib/groups/client';
import { errorCopy } from '@/lib/groups/copy';
import { stageChange } from '@/lib/groups/outbox';
import { closesFamily } from '@/lib/groups/refused';
import { createRotationSource } from '@/lib/groups/rotations';
import {
    endingWords,
    familyRosters,
    familySharing,
    onSharesEnding,
    readMark,
} from '@/lib/families/family-sharing';
import { seeSharesWith } from '@/lib/families/see-shares';
import { AREA_MIRROR_PREFIX } from '@/lib/groups/store';
import {
    checkGroup,
    syncGroup,
    syncLocked,
    waitsForKeyChange,
    writeRefusal,
    changeRefusal,
    type AreaState,
} from '@/lib/groups/sync';
import {
    familyWalks,
    stillRunning,
    waitsForList,
    waitsForUpdate,
    walkToEnd,
    type WalkTarget,
} from '@/lib/groups/walks';
import { followOnce } from '@/lib/families/area-follow';
import { createKeptKeys, longerNamed } from '@/lib/groups/kept-keys';
import { groupWriters } from '@/lib/groups/writers';

/*
 * Family folders in Drive (groups 1c step 6; the 1c plan, section 2 "Drive
 * integration"). Each family folder has a Drive client of its own: opened
 * from route 25's area view after the family's sync opened its key in the
 * worker (groupOpenArea) and listed its root, with its own tree mirror
 * (`hushos-drive-mirror:<workspace>`) and catalogue, and with every record
 * judged by the family's member list (groupVerify) instead of this person's
 * pins alone. Registered with lib/drive/drive, so code holding a node reaches the
 * client that lists and writes it.
 *
 * This module, and the families layer under it, load with the family space
 * pages only.
 */

type Area = {
    userId: string;
    groupId: string;
    state: AreaState;
    client: DriveClient;
    /*
     * Whether another tab deleted the folder's mirror (the family wiped, or a sign-out): not made
     * again here until a sync says this account is still in the family.
     */
    gone: { mirror: boolean };
};
const areas = new Map<string, Area>();

/* Route 25's area view as the Drive client opens a workspace. */
function viewOf(state: AreaState): WorkspaceView {
    return {
        workspaceId: state.workspaceId,
        changeSeq: state.view.changeSeq,
        // Opened by the family's sync, never from a workspace grant here.
        grant: null,
        root: state.view.root as NodeView | null,
        rotation: state.view.rotation,
    };
}

/*
 * The writers each verdict needs, kept while this person's pins stay the same
 * object (a words check or a removal replaces it) and for a minute at most,
 * since a member may replace their keys. Without the members' keys, their
 * request having failed, for seconds only, so a page of listings doesn't ask
 * again row by row. `sure`: a check something is signed by asks again at once.
 * What this device's guard notes of their keys goes in too, so they are kept
 * only while the guard stays as it was, and for those seconds only where it
 * couldn't be read: then what a member wrote reads as it would without a note.
 */
const WRITERS_FOR_MS = 60_000;
const UNLOADED_FOR_MS = 10_000;
type Judges = { writers: GroupWriter[]; loaded: boolean };
const writers = new Map<
    string,
    {
        contacts: Record<string, Pin>;
        /* The guard's revision the notes are of; null while they are read, which itself may write to it. */
        guard: number | null;
        at: number;
        unloaded: boolean;
        judges: Promise<Judges>;
    }
>();
async function judgesFor(userId: string, groupId: string, sure = false) {
    const contacts = await contactPins(userId);
    const held = writers.get(groupId);
    const keptFor = held?.unloaded ? (sure ? 0 : UNLOADED_FOR_MS) : WRITERS_FOR_MS;
    const asBefore = held?.guard === null || held?.guard === guardRevision();
    if (held && held.contacts === contacts && asBefore && Date.now() - held.at < keptFor)
        return held.judges;
    let unread = false;
    const kept = { contacts, guard: null as number | null, at: Date.now(), unloaded: false };
    const judges = trustedSigners(userId)
        .catch(() => ((unread = true), {}))
        .then((noted) => {
            kept.guard = guardRevision();
            return groupWriters(familyContext(userId), groupId, contacts, noted);
        });
    const entry = Object.assign(kept, { judges });
    writers.set(groupId, entry);
    judges.then(
        // From when it failed, however long the request took to.
        ({ loaded }) =>
            (loaded && !unread) || Object.assign(kept, { unloaded: true, at: Date.now() }),
        () => writers.get(groupId) === entry && writers.delete(groupId),
    );
    return judges;
}
const writersFor = async (userId: string, groupId: string) =>
    (await judgesFor(userId, groupId)).writers;
/* And of whoever these records name that the family's route has no keys of. */
const keptKeys = createKeptKeys((...asked) => driveApi.writers(...asked));

/*
 * The client of one family folder, made once and kept up to date with the
 * family's latest sync: its view (root, change sequence, running key change)
 * and what this device may do there.
 */
export function areaClient(userId: string, groupId: string, state: AreaState): DriveClient {
    const workspaceId = state.workspaceId;
    const held = areas.get(workspaceId);
    if (held && held.userId === userId && held.groupId === groupId) {
        follow(held, state);
        // Registered again: a sync may have pruned it meanwhile, and the folder is back.
        register(held);
        return held.client;
    }
    if (held) forgetSpace(workspaceId);
    const gone = { mirror: false };
    const client = createDriveClient(authClient.rpc, driveApi, {
        writeGate,
        // What a pull leaves under a check accepted here may be drawn at the next launch before its
        // own (device-family.ts); read as it begins and as it ends.
        confirms: () =>
            areas.get(workspaceId)?.state.write === 'writable' && searchable(groupId, workspaceId),
        onWait: sayWaiting,
        onKept: saidKept,
        trustAt: () => lookedAt.trustAt(),
        openSettingsKey: (account, create) => marksKeyReady(account, create, null),
        linksSeen: linksSeen(() => authClient.store.getState().unlockedUserId),
        mirror:
            typeof indexedDB === 'undefined'
                ? undefined
                : createIndexedDbMirror(AREA_MIRROR_PREFIX + workspaceId, {
                      mayMake: () => deviceSession.open() && !gone.mirror,
                      deleted: () => void (gone.mirror = true),
                  }),
        view: async () => {
            const current = areas.get(workspaceId);
            if (!current) throw new Error('Open the family again, then try again.');
            return viewOf(current.state);
        },
        // Every record as the family's member list says (design 2.8); a check that throws is
        // the client's to read as `unchecked`, or to refuse on (`sure`), so one without the list throws.
        verify: async (at, nodes, sure, { halves, wait, whole = [] } = {}) => {
            const judges = await judgesFor(userId, groupId, sure);
            const { writers, unanswered } = await keptKeys.add(
                judges.writers,
                at,
                namedInNodes(nodes),
                { me: userId, signs: sure === true, wait },
            );
            // Before anything is checked, which goes by whom this person knows.
            if (longerNamed(whole).some((id) => unanswered.includes(id))) throw new RecordShort();
            const { loaded, nodes: checked } = await authClient.rpc('groupVerify', {
                groupId,
                workspaceId: at,
                writers,
                nodes,
                ...(halves ? { halves } : {}),
                signs: sure === true,
            });
            // Without the members' keys even `verified` may be by a key its writer has replaced.
            if (sure && !(loaded && judges.loaded)) throw new Error(RECORD_UNSURE);
            // A family taken on first use vouches for nobody's keys (2.6): its word reads `seen`.
            // Settings that can't be read count as first use: an under-claim, never an over-claim.
            const vouched = await familyCheckedOnAccount(userId, groupId).catch(() => false);
            return vouched ? checked : asFirstUse(checked, groupId);
        },
        // Personal keys for writers the family's member list does not speak for.
        signers: async () => trustedSigners(userId),
        // Copies and key-change walks re-sign records only as the family judges them (1c step
        // 7); the worker refuses either in a family folder without it.
        rotationTrust: async (judging, records = [], wait) => {
            const judges = await judgesFor(userId, groupId, judging);
            if (judging && !judges.loaded) throw new Error(RECORD_UNSURE);
            const by = { me: userId, signs: true, wait };
            const { writers, unanswered } = await keptKeys.add(
                judges.writers,
                workspaceId,
                records,
                by,
            );
            return {
                groupId,
                staged: null,
                writers,
                ...(unanswered.length ? { unanswered } : {}),
            };
        },
        // Shares and links here carry records, and the folder keeps a list of them (design 2, 3).
        familyShares: familySharing(userId, groupId, () => refreshFamily(userId, groupId)),
        openIdentity: (id) => openIdentity(id),
        renewIdentity: (id) => renewIdentity(id),
        identityInUse: (id) => identityInUse(id),
        manages: () => areas.get(workspaceId)?.state.manager === true,
    });
    const area = { userId, groupId, state, client, gone };
    areas.set(workspaceId, area);
    register(area);
    return client;
}
/* The folder as the latest sync left it. A key change begun or over is one uploads draw new epochs after. */
function follow(area: Area, state: AreaState) {
    const was = area.state.view;
    const now = state.view;
    if (
        was.workspaceKeyVersion !== now.workspaceKeyVersion ||
        was.rotation?.id !== now.rotation?.id
    )
        transfers.dropEpochs(state.workspaceId);
    area.state = state;
}
function register(area: Area) {
    const workspaceId = area.state.workspaceId;
    registerSpace(workspaceId, {
        groupId: area.groupId,
        client: area.client,
        place: () => ({
            family: familyNames.get(area.groupId) ?? null,
            folder: areas.get(workspaceId)?.state.name ?? null,
        }),
        searchable: () => searchable(area.groupId, workspaceId),
        refuseWrite: (folder) => writeRefusal(areas.get(workspaceId)?.state, folder),
        waitsForKeyChange: (folder) => waitsForKeyChange(areas.get(workspaceId)?.state, folder),
        refuseChange: () => changeRefusal(areas.get(workspaceId)?.state),
        refreshKeyChange: () => refreshFamily(area.userId, area.groupId),
        checkNow: async (wanted) => {
            await checkFamily(area.userId, area.groupId);
            const state = areas.get(workspaceId)?.state;
            if (!standing(area.groupId) || !state) return;
            // The server and the member list disagree, as they do while a key change is being made:
            // that is for the next check to settle.
            if (state.write === 'keys-changed') throw new NotYet(changeRefusal(state)!);
            // Registered by a sync, maybe long before a page or the search index opens it.
            // A lock or a sign-out while it was checked: nothing opens for a session that is over.
            if (!wanted() || !searchable(area.groupId, workspaceId)) return;
            await area.client.open(area.userId).catch((error: unknown) => {
                throw new NotYet(errorCopy(error));
            });
        },
        mayShareNow: async () => {
            const now = await syncGroup(familyContext(area.userId), area.groupId);
            return now.status === 'accepted' && maySharePer(now.view, area.userId);
        },
        goneNow: async () => {
            const now = await syncGroup(familyContext(area.userId), area.groupId);
            if (now.status !== 'accepted') throw new Error(FAMILY_NOT_ACCEPTED);
            const { members } = now.view;
            const named = (userId: string) =>
                members.find((member) => member.userId.toLowerCase() === userId.toLowerCase());
            const me = named(area.userId);
            if (!me || !canManage(me.roles)) throw new Error(FAMILY_NOT_ACCEPTED);
            return (userId) => !named(userId);
        },
    });
}

/*
 * A family folder for whoever means to open or change it, asked of what stands for its family at that
 * moment (families-keys.ts) and of nothing carried from before: throws, in words for the person, once an
 * answer closed the family or let the folder go. As its client has it, where that is newer.
 */
function folderNow(userId: string, groupId: string, workspaceId: string) {
    if (!standing(groupId)) throw new Error(FAMILY_NOT_ACCEPTED);
    const state = standingFolder(groupId, workspaceId);
    if (!state) throw new Error(FOLDER_GONE);
    return heldArea(userId, groupId, workspaceId)?.state ?? state;
}
/*
 * Every folder's client, as the family stands: for a page of it, whose check may have been told before
 * this module was loaded to hear it. From then on they follow by themselves (`onFamilySynced`).
 */
export function followFamily(userId: string, groupId: string) {
    const folders = standing(groupId)?.areas.map((area) => area.workspaceId);
    if (!folders) return;
    for (const id of folders) areaClient(userId, groupId, folderNow(userId, groupId, id));
    pruneAreas(groupId, folders);
}

/* The same for whoever opens it: its key opened here too, and its top folder is there, as search asks. */
function openableNow(userId: string, groupId: string, workspaceId: string) {
    const state = folderNow(userId, groupId, workspaceId);
    if (!state.opened || !state.view.root) throw new Error(FAMILY_NOT_ACCEPTED);
    return state;
}

/*
 * Opens a family folder's client (the workspace view, the identity), then, in
 * the background, what an open Drive keeps going: the catalogue from its own
 * mirror and the uploads this device left unfinished in it. The one way in:
 * whoever asks, and however old the list they ask from, only what stands opens.
 */
export async function openArea(
    userId: string,
    groupId: string,
    { workspaceId }: Pick<AreaState, 'workspaceId'>,
) {
    const client = areaClient(userId, groupId, openableNow(userId, groupId, workspaceId));
    const opened = await client.open(userId);
    // The family may have ended while it opened, or a newer check found its key no longer opens.
    openableNow(userId, groupId, workspaceId);
    void client
        .buildCatalogue(workspaceId)
        .then(() => {
            if (client.catalogueState.phase === 'ready') dropDeviceSpace(workspaceId);
        })
        .catch(() => {});
    void restoreTransfers(workspaceId);
    return { client, ...opened };
}

/*
 * The same without asking, for a page's first frame: only a folder whose client is open here, of a
 * family whose latest check was accepted with this folder in it. Undefined for any other, which
 * `openArea` has to answer for.
 */
export function openedArea(userId: string, groupId: string, state: AreaState) {
    const area = heldArea(userId, groupId, state.workspaceId);
    if (!area || !state.opened || !searchable(groupId, state.workspaceId)) return undefined;
    const opened = area.client.openedHere();
    return opened && { client: area.client, ...opened };
}
function heldArea(userId: string, groupId: string, workspaceId: string) {
    const area = areas.get(workspaceId);
    return area?.userId === userId && area.groupId === groupId ? area : null;
}

/*
 * A family's folders the server no longer lists for it (or a family gone from
 * this device): their clients go, and a page still holding one gets an error
 * rather than the personal client (lib/drive/space-registry.ts).
 */
export function pruneAreas(groupId: string, keep: readonly string[]) {
    for (const [workspaceId, area] of areas)
        if (area.groupId === groupId && !keep.includes(workspaceId)) areas.delete(workspaceId);
    pruneSpaces(groupId, keep);
    writers.delete(groupId);
}

/* ------------------------------------------------------------------------ */
/* Search and Recent across family folders                                   */
/* ------------------------------------------------------------------------ */

/* Each family's name, as the server gives it: where its folders' items say they are. */
const familyNames = new Map<string, string>();
/* One pass per family at a time, each after the last. */
const indexing = new Map<string, Promise<void>>();
/* How many passes each family has queued or running. */
const opening = new Map<string, number>();

/*
 * Whether search and Recent may read a family folder's catalogue, and anything be changed in it: its
 * family stands with this folder in it (families-keys.ts), and the folder's key opened here, as the
 * family's own pages require.
 */
function searchable(groupId: string, workspaceId: string) {
    if (!standingFolder(groupId, workspaceId)) return false;
    const state = areas.get(workspaceId)?.state;
    return Boolean(state?.opened && state.view.root);
}

/* One's own catalogue built (or given up on): only then do family folders take the worker's time. */
function ownCatalogueSettled() {
    const settled = () =>
        driveClient.catalogueState.phase === 'ready' ||
        driveClient.catalogueState.phase === 'failed';
    if (settled()) return Promise.resolve();
    return new Promise<void>((resolve) => {
        const stop = driveClient.subscribeCatalogue(() => {
            if (!settled()) return;
            stop();
            resolve();
        });
    });
}

/*
 * Search and Recent reach a family folder through its own client's catalogue (lib/drive/everywhere.ts).
 * After a sync of the family, every folder whose keys opened on this device is opened and its
 * catalogue built, one folder at a time, once one's own catalogue is ready: Home and search show
 * one's own files first, and each family folder's merge in as its catalogue builds. Opening one
 * already open, or building a catalogue already built, costs nothing; a folder that fails is
 * tried again at the next sync. Each built folder then follows its change feed in the background
 * (`followAreas`), as one's own Drive does, so a file a member adds shows without its page open.
 */
export function openForSearch(
    userId: string,
    groupId: string,
    family: string,
    states: readonly AreaState[],
    /* This pass's turn (family-index-state.ts familyIndexing): a superseded one says nothing of what it found. */
    turn: number,
) {
    familyNames.set(groupId, family);
    if (typeof indexedDB === 'undefined') {
        familyIndexed(groupId, turn, false);
        return Promise.resolve();
    }
    // Search says it is still getting ready until this pass is through.
    const passes = (opening.get(groupId) ?? 0) + 1;
    opening.set(groupId, passes);
    familyFoldersOpening(groupId, true);
    const run = (indexing.get(groupId) ?? Promise.resolve()).then(async () => {
        await ownCatalogueSettled();
        let whole = true;
        for (const { workspaceId } of states) {
            // Locked or signed out meanwhile: the next unlock's sync starts again.
            if (authClient.store.getState().unlockedUserId !== userId || isLeaving()) return;
            // A later sync let the folder go, or closed the family: never opened from this pass's
            // older view.
            if (!standingFolder(groupId, workspaceId)) continue;
            // As a later sync left it: a key that no longer opens here is not opened for search.
            const state = folderNow(userId, groupId, workspaceId);
            if (!state.opened || !state.view.root) {
                whole = false;
                continue;
            }
            try {
                const { client } = await openArea(userId, groupId, state);
                await client.buildCatalogue(workspaceId);
                whole &&= client.catalogueState.phase === 'ready';
            } catch {
                /* Tried again at the family's next sync. */
                whole = false;
            }
        }
        familyIndexed(groupId, turn, whole);
        followAreas();
    });
    const settled = run
        .catch(() => {})
        .finally(() => {
            const left = (opening.get(groupId) ?? 1) - 1;
            if (left > 0) return void opening.set(groupId, left);
            opening.delete(groupId);
            familyFoldersOpening(groupId, false);
        });
    indexing.set(groupId, settled);
    return run;
}

/*
 * Every family folder with a built catalogue pulls its change feed while the tab is visible,
 * as one's own Drive does (lib/drive/feed.ts), into its catalogue: search and Recent hear of a
 * member's upload without the folder's page open. A folder's page polls the same feed for its
 * listings (useAreaFeed); the catalogue files each change once whoever pulled it. One whose feed
 * answers that it is gone has its family checked again (area-follow.ts), whose answer prunes it.
 */
let following: { timer: number | undefined } | null = null;
function followAreas() {
    if (following || typeof window === 'undefined') return;
    const run: { timer: number | undefined } = { timer: undefined };
    following = run;
    const tick = async () => {
        if (document.visibilityState === 'visible' && !isLeaving())
            // A folder whose feed says it is gone has its family checked again, which prunes it.
            await followOnce(
                [...areas.values()].filter((area) =>
                    searchable(area.groupId, area.state.workspaceId),
                ),
                refreshFamily,
                () => following === run,
            );
        // Stopped meanwhile (a lock, a sign-out): a later sync starts it again.
        if (following === run) run.timer = window.setTimeout(() => void tick(), FEED_INTERVAL_MS);
    };
    run.timer = window.setTimeout(() => void tick(), FEED_INTERVAL_MS);
}

/*
 * Any sync of a family, the always-on one included: the folders' clients take
 * the new state (what may be written, the running key change), and those no
 * longer listed go.
 */
onFamilySynced((groupId, result) => {
    // No answer: what is shown stays, and the families' Trash takes no write until one comes.
    if (groupId === null || (result.status === 'failed' && !closesFamily(result))) {
        familyChecked(groupId, 'unanswered');
        return familyFoldersChanged();
    }
    familyChecked(groupId, result.status === 'accepted' ? 'accepted' : 'refused');
    if (result.status === 'wiped') pruneAreas(groupId, []);
    if (result.status !== 'accepted') return familyFoldersChanged();
    for (const state of result.areas) {
        const held = areas.get(state.workspaceId);
        if (held?.groupId !== groupId) continue;
        follow(held, state);
        held.gone.mirror = false;
        // Somebody may have left, or have other keys: what they signed is judged by the family as it is now.
        lookedAt.judgeAgain(state.workspaceId);
    }
    pruneAreas(
        groupId,
        result.areas.map((state) => state.workspaceId),
    );
    // A folder whose key no longer opens here leaves search and Recent with this sync.
    familyFoldersChanged();
});

/* ------------------------------------------------------------------------ */
/* Key changes walking family folders                                        */
/* ------------------------------------------------------------------------ */

/*
 * A family folder's key change (after a removal, a departure marked left, or
 * Replace keys) re-keys its top folder with the member list at once; the
 * rest of the folder is walked here afterwards, batch by batch, every record
 * re-signed as the family judges it (`rotationTrust`). The walk is the
 * server's state (route 25's `rotation`), so it resumes from wherever it got
 * to on the next open, on any device of anyone who manages the family. One
 * tab walks a folder at a time (a Web Lock per folder), and never under the
 * family's write lock, so a member list change that has to finish the same
 * walk first (409 rotating) waits for it instead of racing it.
 */
export type FamilyWalk = {
    groupId: string;
    workspaceId: string;
    /* Items re-keyed so far by this tab. */
    done: number;
    /* Why the last attempt stopped, worded for the person (errorCopy). */
    error: string | null;
    /* What a manager can do about it, when only items that don't open are left (unopened-items.ts). */
    unopened: UnopenedWords | null;
    /* `error` is no failure: items with a share or link wait for the folder's list of shares. */
    waiting?: boolean;
    /*
     * When it is tried again, once it stopped: a time (ms since the epoch), once this device is
     * back online, by a newer version of the app, or null when this tab has no try of its own lined
     * up (the next sync walks it).
     */
    retry: number | 'online' | 'update' | null;
};
const walkState = new Map<string, FamilyWalk>();
let walkSnapshot: FamilyWalk[] = [];
const walkListeners = new Set<() => void>();
function publishWalks() {
    walkSnapshot = [...walkState.values()];
    for (const listener of walkListeners) listener();
}
function subscribeWalks(listener: () => void) {
    walkListeners.add(listener);
    return () => {
        walkListeners.delete(listener);
    };
}
/* The key changes this tab is walking (or last failed to walk) in a family's folders. */
export function useFamilyWalks(groupId: string) {
    const all = useSyncExternalStore(
        subscribeWalks,
        () => walkSnapshot,
        () => walkSnapshot,
    );
    return useMemo(() => all.filter((walk) => walk.groupId === groupId), [all, groupId]);
}

/*
 * Walks the key change running in one family folder to its end, with the family's trust; one
 * that ended meanwhile (another tab, another device) answers 404 and is done. The folder's
 * client comes from the family's latest sync, or from a sync now (the caller holds the family's
 * write lock when it is the outbox finishing a walk a member list change met). Joining a walk
 * this tab runs already, the retries and telling the pages it ended are walks.ts familyWalks'.
 */
// The walk of each folder whose progress the pages show: one cut loose by a lock or a sign-out
// (familyWalks clear) may still settle after a newer one started, and must not write over it.
const walkAttempts = new Map<string, object>();
function walkFolder(
    userId: string,
    groupId: string,
    rotation: WalkTarget,
    progress: (done: number) => void,
): Promise<void> {
    const workspaceId = rotation.workspaceId;
    const attempt = {};
    const mine = () => walkAttempts.get(workspaceId) === attempt;
    const show = (walk: FamilyWalk | null) => {
        if (!mine()) return;
        if (walk) walkState.set(workspaceId, walk);
        else walkState.delete(workspaceId);
        publishWalks();
    };
    const run = folderWalkLock(workspaceId, async () => {
        // This walk's own count from its first step: one that fails before it re-keys anything
        // (the folder not open, a sync refused) shows and reports nothing re-keyed.
        walkAttempts.set(workspaceId, attempt);
        show({ groupId, workspaceId, done: 0, error: null, unopened: null, retry: null });
        let area = areas.get(workspaceId);
        if (!area || area.groupId !== groupId) {
            await syncLocked(familyContext(userId), groupId, { flush: false, unheld: true });
            area = areas.get(workspaceId);
        }
        if (!area || area.groupId !== groupId)
            throw new Error('Open the family’s folders first, then try again.');
        await area.client.open(userId);
        const client = area.client;
        const outcome = await walkToEnd({
            walk: () =>
                client.walkRotation(
                    { nodeId: rotation.nodeId, targetEpoch: rotation.targetEpoch },
                    (done) => {
                        progress(done);
                        show({
                            groupId,
                            workspaceId,
                            done,
                            error: null,
                            unopened: null,
                            retry: null,
                        });
                    },
                    { endUnvouched: rotation.endUnvouched === true },
                ),
            running: async () => stillRunning((await groupsApi.spaces()).spaces, groupId, rotation),
        });
        // Counted only when this tab walked it to its end, never when another finished it.
        if (outcome === 'walked') countFinishedRotation();
    });
    return run.then(
        () => {
            show(null);
            if (mine()) walkAttempts.delete(workspaceId);
        },
        async (error: unknown) => {
            const client = areas.get(workspaceId)?.client;
            const unopened =
                error instanceof RotationUnopenedError && client
                    ? await unopenedWords(client, error.items, {
                          within: rotation.nodeId,
                          family: true,
                      })
                    : null;
            show({
                groupId,
                workspaceId,
                done: walkState.get(workspaceId)?.done ?? 0,
                error: errorCopy(error),
                unopened,
                // Before `scheduled` says when, and for a walk started by hand, of which it never does.
                retry: waitsForUpdate(error) ? 'update' : null,
                ...(waitsForList(error) ? { waiting: true } : {}),
            });
            throw error;
        },
    );
}

/*
 * Every key change a sync found walking the family's folders, started in the background, by
 * anyone in the family (the server lets any member walk, so a waiting upload does not depend on
 * a manager's device), each when due: the next walk of the same run waits longer each time, so
 * a run that comes back right after a walk said it finished, or that keeps failing, does not
 * spin walk, sync, walk; one that failed is walked again when its wait is over, on its own
 * timer, whatever the pages render or sync meanwhile; and the family's pages hear each walk end
 * (familyWalkEndings), whoever started it.
 */
const walks = familyWalks({
    walkFolder,
    sync: async (userId, groupId) => {
        const result = await checkFamily(userId, groupId);
        return result.status === 'accepted' && stands(groupId, result) ? result.areas : null;
    },
    unlockedUser: () => authClient.store.getState().unlockedUserId,
    online: () => typeof navigator === 'undefined' || navigator.onLine !== false,
    scheduled: (workspaceId, next) => {
        const walk = walkState.get(workspaceId);
        if (!walk?.error) return;
        walkState.set(workspaceId, {
            ...walk,
            retry: typeof next === 'number' ? Date.now() + next : next,
        });
        publishWalks();
    },
});
/* One check of a family made now, and everyone here told what it came to. */
const checkFamily = (userId: string, groupId: string) => checkGroup(familyContext(userId), groupId);
export function walkArea(userId: string, groupId: string, rotation: WalkTarget): Promise<void> {
    return walks.walk(userId, groupId, rotation);
}
export const walkLeftForUpdate = walks.leftForUpdate;
export function walkPending(
    userId: string,
    groupId: string,
    states: readonly AreaState[],
    options: { manager?: boolean } = {},
) {
    walks.pending(userId, groupId, states, options);
}
/*
 * For an upload waiting out a key change in one of the family's folders, or one the server
 * refused for it (409 rotating) before this device heard of the change: the family synced
 * again, so the folders' clients know of the run (what may be written, and when it is over),
 * and this device walks it too when it has its own reason to (the same rule and backoff as
 * after any sync). The uploads look their folders up again afterwards (packages/drive
 * transfers). One sync per family at a time, and none within a few seconds of the last,
 * however many uploads wait.
 */
function refreshFamily(userId: string, groupId: string): Promise<void> {
    return walks.refresh(userId, groupId);
}
// Locked or signed out (lib/drive/drive closeSpaces): no retry fires for an account whose keys are
// gone (a sync then would reopen the device storage signing out deleted), nothing settling
// later counts, and no stopped walk claims a try this tab no longer has lined up.
onSpacesClosed(() => {
    walks.clear();
    keptKeys.clear();
    forgetFamilyIndex();
    // The folders' catalogues went with their keys: nothing follows them until a sync opens them.
    if (following) clearTimeout(following.timer);
    following = null;
    for (const [workspaceId, walk] of walkState)
        if (walk.error) walkState.set(workspaceId, { ...walk, retry: null });
    publishWalks();
});
if (typeof window !== 'undefined') window.addEventListener('online', () => walks.online());

/*
 * Shares this device left off a folder's list as it put the list right, still live: said once, to
 * the manager whose device did it, and kept on screen until closed. Never anything when none were.
 */
onSharesEnding(({ workspaceId, ending }) => {
    const area = areas.get(workspaceId);
    const names = ending.map(({ nodeId }) => {
        const node = area?.client.catalogued(nodeId);
        return node && !node.openError ? node.name : null;
    });
    const words = endingWords(area?.state.name ?? null, names);
    if (!words) return;
    void import('@/components/ui/toast').then(({ toast }) =>
        toast.add({ type: 'warning', title: words, timeout: 0 }),
    );
});

function unlockedUser() {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId) throw new Error('Unlock your account first.');
    return userId;
}

/*
 * The lists of shares of a family's folders open here, seen by this device (see-shares.ts): through
 * each folder's own client as it stands, never opened again for it.
 */
export function seeFamilyShares(
    userId: string,
    groupId: string,
    view: Pick<GroupView, 'members' | 'rosterVersion'>,
    holds?: () => boolean,
): Promise<'seen' | 'left'> {
    return seeSharesWith(view, {
        holds,
        group: () => groupsApi.group(groupId),
        folders: () => [...areas.keys()],
        folder: (workspaceId) => {
            const area = areas.get(workspaceId);
            if (!area || area.userId !== userId || area.groupId !== groupId) return null;
            // Asked too by a removal sent again at a start, before any check has said how the family
            // stands: a folder the worker opened as writable will do, unless an answer closed the family.
            return area.state.write === 'writable' && !familyClosed(groupId) ? area.client : null;
        },
    });
}

/*
 * What the families data layer builds a roster call's rotations from, and how
 * it finishes a walk a call met (409 rotating): this module's folder clients.
 * Provided once this module loads, with the family pages.
 */
provideRotations({
    ...createRotationSource({
        areaRoot: (groupId, workspaceId) => groupsApi.areaRoot(groupId, workspaceId),
        allocateEpochs: (workspaceId, count) => driveApi.allocateEpochs(workspaceId, count),
        document: (workspaceId, kind) => driveApi.document(workspaceId, kind),
        writers: (groupId) => writersFor(unlockedUser(), groupId),
        // A walk of the folder already under way here is joined as it is: one that stopped for the
        // list goes again, ending what the list can't vouch for.
        walk: async (groupId, rotation) => {
            const userId = unlockedUser();
            try {
                await walkArea(userId, groupId, { ...rotation, endUnvouched: false });
            } catch (error) {
                if (!rotation.endUnvouched || !waitsForList(error)) throw error;
                await walkArea(userId, groupId, rotation);
            }
        },
        familyShares: {
            rosters: (groupId) => familyRosters(groupId),
            readMark: (workspaceId) => readMark(unlockedUser(), workspaceId),
            settle: async (workspaceId) => {
                const area = areas.get(workspaceId);
                if (area?.state.write === 'writable')
                    await area.client.settleFamilyList(workspaceId);
            },
        },
    }),
    seeShares: (groupId, view, holds) => seeFamilyShares(unlockedUser(), groupId, view, holds),
    opened: (groupId, states) => {
        const userId = authClient.store.getState().unlockedUserId;
        if (!userId) return;
        for (const state of states) areaClient(userId, groupId, state);
    },
    held: () => [...areas.values()].map((area) => area.groupId),
    wiped: (groupId) => pruneAreas(groupId, []),
});

/*
 * The family folder holding `folderId` where that is known here without asking: its own top folder,
 * or one that folder's client has listed. `states` are the family's folders as its latest check
 * accepted them, so one no longer listed, or another family's, is never the answer.
 */
export function knownAreaOf(
    userId: string,
    groupId: string,
    states: readonly AreaState[],
    folderId: string,
): string | null {
    const direct = states.find((state) => state.view.root?.id === folderId);
    const found =
        direct ??
        states.find((state) =>
            heldArea(userId, groupId, state.workspaceId)?.client.knows(folderId),
        );
    return found?.workspaceId ?? null;
}

/*
 * The family folder holding `folderId`, for a page opened at its address: one
 * known here (`knownAreaOf`), or else each folder of the family asked in turn
 * (a reload or a link). The listing that finds it is kept, so the page does
 * not ask again.
 */
export async function areaOf(
    userId: string,
    groupId: string,
    states: readonly AreaState[],
    folderId: string,
    keep: (listing: Awaited<ReturnType<DriveClient['listFolder']>>) => void,
): Promise<string | null> {
    const known = knownAreaOf(userId, groupId, states, folderId);
    if (known) return known;
    const open = states.filter((state) => state.view.root && state.opened);
    // This device's copies before the server: a listing takes a request for every 500 items, and
    // the page draws nothing, nor has its folder opened first, until it knows whose it is.
    for (const state of open)
        if (
            await areaClient(userId, groupId, folderNow(userId, groupId, state.workspaceId)).keeps(
                state.workspaceId,
                folderId,
            )
        )
            return state.workspaceId;
    for (const state of open) {
        const { client } = await openArea(userId, groupId, state);
        try {
            const listing = await client.listFolder(folderId);
            keep(listing);
            return state.workspaceId;
        } catch (error) {
            if ((error as { status?: number }).status !== 404) throw error;
        }
    }
    return null;
}

/*
 * A new family folder (route 21), for those who manage the family: staged on
 * the member list as its own change, with its key granted to every member,
 * then kept and sent. Its folder and root land with it.
 */
export function createFamilyFolder(userId: string, groupId: string, name: string) {
    return stageChange(familyContext(userId), groupId, { kind: 'area', name });
}

/*
 * Deletes a family folder, for those who manage the family (groups design
 * 2.10): its tombstone on the member list, as its own change, kept and sent.
 * The server stops serving it to everyone and keeps its files 30 days, as
 * the trash does, before they go for good. Nothing brings it back.
 */
export function deleteFamilyFolder(
    userId: string,
    groupId: string,
    workspaceId: string,
    waiting: WaitingTold[],
) {
    return stageChange(
        familyContext(userId),
        groupId,
        { kind: 'retire', workspaceId },
        { waiting },
    );
}

/*
 * Renames a family folder, for those who manage the family: its top folder's record sealed
 * again through the folder's own client, so the record is judged by the family's member list.
 * Which folder is `state`'s; how it is now is what stands for the family. A folder gone, or no
 * longer writable here, is refused before anything is signed. The client is opened without its
 * catalogue: a rename needs only the top folder. Everyone sees the new name at their next sync.
 */
export async function renameFamilyFolder(
    userId: string,
    groupId: string,
    state: Pick<AreaState, 'workspaceId'> | undefined,
    name: string,
    /* The name the person saw when they started: another manager's rename since is never written over unseen. */
    shown: string,
) {
    if (!state) throw new Error('This folder is no longer in the family.');
    const now = folderNow(userId, groupId, state.workspaceId);
    if (now.write !== 'writable' || !now.view.root)
        throw new Error('This folder can’t be changed on this device right now.');
    if (now.name !== shown)
        throw new Error(
            `It was renamed to “${now.name ?? 'something else'}” meanwhile. Close this and try again.`,
        );
    const client = areaClient(userId, groupId, now);
    await client.open(userId);
    await client.renameTop(now.view.root, name);
}

/* What the family space pages share: the family, its folders as synced, and who is in it. */
export type FamilySpace = {
    userId: string;
    groupId: string;
    family: string;
    areas: AreaState[];
    members: FamilyDetail['members'];
    manager: boolean;
    /*
     * The family's sharing setting as its member list says (docs/family-sharing-design.md 1),
     * whether it lets this person share from its folders, and whether the list carries a
     * setting this version doesn't know (then nobody here changes any).
     */
    sharing: SharingPolicy;
    mayShare: boolean;
    unknownPolicies: boolean;
    recheck: () => void;
    /*
     * The family as this device last kept it, while its check has not answered: its folders are
     * drawn from that, and `areas` is empty. Null once the check is accepted.
     */
    device: DeviceFamily | null;
    /*
     * `areas` are what the app-wide pass found before this page was opened, and the page's own check
     * hasn't answered: the folders are drawn from them, and nothing is offered in them.
     */
    unchecked: boolean;
};
const FamilySpaceContext = createContext<FamilySpace | null>(null);
export const FamilySpaceProvider = FamilySpaceContext.Provider;
export function useFamilySpace() {
    const space = useContext(FamilySpaceContext);
    if (!space) throw new Error('useFamilySpace must be used inside a family space.');
    return space;
}

/*
 * Whether the family's sharing setting lets `userId` share from its folders: as
 * the worker's own check (maySharePolicy), from the member list it accepted.
 */
export function maySharePer(view: Pick<GroupView, 'policies' | 'members'>, userId: string) {
    const entry = view.members.find((member) => member.userId === userId.toLowerCase());
    if (!entry || entry.status !== 'active') return false;
    if (view.policies.sharing === 'everyone') return true;
    return view.policies.sharing === 'managers' && entry.roles.includes('members');
}

/* Members by user id as the server names them, with their address where it gives one. */
export function membersById(members: FamilyDetail['members']) {
    return Object.fromEntries(
        members.map((member) => [
            member.userId.toLowerCase(),
            { name: member.name, email: member.email ?? null },
        ]),
    );
}

const FEED_INTERVAL_MS = 8_000;
/*
 * Where each family folder's feed was read to, by its client: every folder has numbers of its own, and one
 * opened again goes on from here, as what was listed before may still be on screen.
 */
const readTo = new WeakMap<DriveClient, number>();
/*
 * A family folder's listings stay fresh as one's own do (lib/drive/feed.ts): its
 * change feed is polled while the tab is visible, from the change sequence the
 * folder was opened at, a few pages a tick, and every folder a change touches
 * is marked stale. A change to the folder's top folder (a key change re-keys
 * it, with the member list) also checks the family again (`onRootChanged`),
 * so what may be written and the running key change are read afresh.
 */
export function useAreaFeed(
    opened: { client: DriveClient; root: NodeView; changeSeq: number } | null,
    workspaceId: string,
    onRootChanged: () => void,
) {
    const queryClient = useQueryClient();
    const rootChanged = useRef(onRootChanged);
    useEffect(() => {
        rootChanged.current = onRootChanged;
    });
    useEffect(() => {
        if (!opened) return;
        const { client, root } = opened;
        // From where the folder was first opened, never from nothing (that would replay its history).
        if (!readTo.has(client)) readTo.set(client, opened.changeSeq);
        let stopped = false;
        let timer: number | undefined;
        async function poll() {
            for (let more = 0; ; more++) {
                const since = readTo.get(client)!;
                const page = await client.changesSince(workspaceId, since);
                // The server's history was put back from a backup, to before what was read here: on from
                // where it stands now, and no listing stands (as in lib/drive/feed.ts).
                const putBack = page.head < since;
                readTo.set(client, putBack ? page.head : page.nextCursor);
                if (putBack)
                    void queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'folder'] });
                const folders = new Set<string>();
                let rootTouched = putBack;
                for (const change of page.changes) {
                    if (change.kind === 'node') {
                        if (change.node.parentId) folders.add(change.node.parentId);
                        if (change.node.kind === 'folder') folders.add(change.node.id);
                        if (change.node.id === root.id) rootTouched = true;
                    } else if (change.kind === 'tombstone') {
                        if (change.parentId) folders.add(change.parentId);
                        folders.add(change.nodeId);
                        restoredSeen(change.nodeId);
                    }
                }
                for (const id of folders)
                    void queryClient.invalidateQueries({ queryKey: driveKeys.folder(id) });
                if (rootTouched) rootChanged.current();
                if (!page.hasMore || more >= 5 || stopped) break;
            }
        }
        async function tick() {
            if (stopped) return;
            if (document.visibilityState === 'visible')
                await poll().catch(() => {
                    /* Tried again on the next tick. */
                });
            if (!stopped) timer = window.setTimeout(() => void tick(), FEED_INTERVAL_MS);
        }
        timer = window.setTimeout(() => void tick(), FEED_INTERVAL_MS);
        return () => {
            stopped = true;
            window.clearTimeout(timer);
        };
    }, [opened, workspaceId, queryClient]);
}
