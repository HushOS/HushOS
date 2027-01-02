/*
 * Which Drive client a workspace belongs to (lib/drive/drive.ts holds the app's
 * one). Family folders each have a client of their own (lib/families/spaces.ts),
 * registered by workspace with the family they are in; anything never
 * registered is this account's own Drive (shares included).
 *
 * It fails closed: a family folder that was registered and then forgotten (a
 * sync no longer lists it, the family was wiped) keeps a tombstone, and asking
 * for its client throws rather than falling back to the personal client, which
 * would judge the folder's records by personal rules and could sign a former
 * member's record as this person's own. Kept free of imports so it is tested
 * on its own.
 */

export type WriteTarget = {
    id: string;
    keyEpoch: number;
    workspaceId: string;
    /* The parent epoch the node's envelope is under, and its parent: what a key change's walk reads. */
    parentKeyEpoch?: number;
    parentId?: string | null;
};

export const FOLDER_GONE = 'This family folder isn’t open here any more. Open the family again.';
/* A family folder whose family's latest sync this device did not accept (a fork, a refusal, a key that no longer opens). */
export const FAMILY_NOT_ACCEPTED =
    'HushOS couldn’t check this family, so nothing here can be changed. Open the family again.';

/* A family folder only drawn from the device so far: nothing in it is changed until its family's check answers. */
export const FAMILY_BEING_CHECKED = 'HushOS is still checking this family. Try again in a moment.';

type Forgetter = (workspaceId: string, knows: (nodeId: string) => boolean) => void;
type Entry<C> = {
    groupId: string;
    client: C;
    /* Why nothing may be added to `folder` now, or null. */
    refuseWrite: (folder: WriteTarget) => string | null;
    /* Whether that refusal is only a key change that has not reached `folder` yet: adds wait. */
    waitsForKeyChange?: (folder: WriteTarget) => boolean;
    /* Why nothing in the folder may be changed now (trashed, deleted forever), or null while it is writable. */
    refuseChange?: () => string | null;
    /*
     * The family synced again, for an upload waiting out a key change (or one
     * the server refused for it, 409 rotating): the folder's client learns of
     * the run and of its end, and this device's walk joins when it should.
     */
    refreshKeyChange?: () => Promise<void>;
    /*
     * The family checked now, whose answer the rest of this entry then says, and the folder's client
     * open after a yes, as its page opens it, unless nobody waits for it any more (`wanted`). Throws
     * when no answer came, or none that settles it.
     */
    checkNow?: (wanted: () => boolean) => Promise<void>;
    /* Whether the family lets this person share from its folders, by its member list asked for now. */
    mayShareNow?: () => Promise<boolean>;
    /*
     * Who isn't in the family any more, by its member list asked for now. Throws where no list was
     * accepted, and where it doesn't have this person manage the family.
     */
    goneNow?: () => Promise<(userId: string) => boolean>;
    /*
     * Where the folder is, as a search hit or a Recent row says it: the family's name and the
     * folder's own, in place of "My files" (lib/drive/everywhere.ts). Null where not known yet.
     */
    place?: () => { family: string | null; folder: string | null };
    /*
     * Whether search and Recent may read the folder's catalogue now: only while the family's
     * latest sync accepted it and opened the folder's key (lib/families/spaces.ts). A family that
     * syncs as a fork, or a folder whose key no longer opens, keeps its client but is never shown.
     */
    searchable?: () => boolean;
};

/*
 * A family folder whose family's latest sync was not accepted here keeps its client, and the state
 * its last accepted sync left, but nothing in it is changed until a sync is accepted again: its
 * write state alone would still say writable. An entry that says nothing about it is taken at its word.
 */
function unaccepted(entry: { searchable?: () => boolean }) {
    return entry.searchable !== undefined && !entry.searchable();
}

export function createSpaceRegistry<C extends { close(): void; knows(nodeId: string): boolean }>(
    personal: () => C,
) {
    const entries = new Map<string, Entry<C>>();
    const gone = new Set<string>();
    /*
     * Family folders drawn from this device's copy before their family's check answers
     * (lib/families/device-families.ts): each is a client that lists what the device kept and does
     * nothing else. The folder's own client takes over as it registers; this one goes on answering
     * for what that has yet to open, until it is dropped.
     */
    const devices = new Map<string, { groupId: string; client: C }>();
    const closers = new Set<() => void>();
    /* Families whose latest check got no answer: what is shown of them stays, and their Trash takes no write. */
    const unanswered = new Set<string>();
    /* How often each family, or a folder of it, was let go of or refused here: what began before one is over. */
    const turns = new Map<string, number>();
    const turn = (groupId: string) => void turns.set(groupId, (turns.get(groupId) ?? 0) + 1);
    /*
     * Told when a client is registered, replaced or forgotten, or what may be shown of one changed: search
     * and Recent follow (lib/drive/everywhere.ts), and whatever else shows what it read (`hold`).
     */
    const watchers = new Set<() => void>();
    /*
     * Told which folder's client is going, and which nodes it knows while it still does, for what
     * was read through it and kept elsewhere in memory.
     */
    const forgetters = new Set<Forgetter>();
    const changed = () => {
        for (const watcher of watchers) watcher();
    };
    function dropDevice(workspaceId: string) {
        const device = devices.get(workspaceId);
        if (!device) return;
        devices.delete(workspaceId);
        device.client.close();
        changed();
    }
    function forget(workspaceId: string) {
        dropDevice(workspaceId);
        const entry = entries.get(workspaceId);
        if (!entry) return;
        entries.delete(workspaceId);
        gone.add(workspaceId);
        // Whatever one of them throws, the rest still hear it, and the client closes: left open, it
        // would go on reading and writing a folder this device let go of.
        const failed: unknown[] = [];
        for (const forgetter of forgetters)
            try {
                forgetter(workspaceId, (nodeId) => entry.client.knows(nodeId));
            } catch (error) {
                failed.push(error);
            }
        entry.client.close();
        turn(entry.groupId);
        changed();
        if (failed.length) console.error('Not all that was read of a folder went.', failed[0]);
    }
    const refuseChange = (workspaceId: string): string | null | undefined => {
        if (gone.has(workspaceId)) return FOLDER_GONE;
        const entry = entries.get(workspaceId);
        if (!entry) return devices.has(workspaceId) ? FAMILY_BEING_CHECKED : undefined;
        if (unaccepted(entry)) return FAMILY_NOT_ACCEPTED;
        return entry.refuseChange ? entry.refuseChange() : null;
    };
    const clientHere = (workspaceId: string | null | undefined): C | null => {
        if (!workspaceId) return personal();
        const entry = entries.get(workspaceId);
        if (entry) return entry.client;
        return gone.has(workspaceId) ? null : (devices.get(workspaceId)?.client ?? personal());
    };
    // Plain functions, never `this`: callers take them off the registry one by one.
    return {
        register: (workspaceId: string, entry: Entry<C>) => {
            gone.delete(workspaceId);
            const held = entries.get(workspaceId);
            entries.set(workspaceId, entry);
            if (held?.client !== entry.client) changed();
        },
        /* A folder drawn from the device: never one let go of here since. */
        keepDevice: (workspaceId: string, device: { groupId: string; client: C }) => {
            if (gone.has(workspaceId)) return device.client.close();
            devices.get(workspaceId)?.client.close();
            devices.set(workspaceId, device);
            changed();
        },
        dropDevice,
        /* The client that lists the device's copy of the folder, while there is one. */
        deviceFor: (workspaceId: string | null | undefined): C | null =>
            (workspaceId && devices.get(workspaceId)?.client) || null,
        has: (workspaceId: string) => {
            return entries.has(workspaceId) || gone.has(workspaceId) || devices.has(workspaceId);
        },
        /* The family a folder's workspace is in, or null for this account's own Drive and shares. */
        groupOf: (workspaceId: string): string | null => {
            return (entries.get(workspaceId) ?? devices.get(workspaceId))?.groupId ?? null;
        },
        /*
         * For what reads a file and shows what it found: whether what was read since may be shown now. Not
         * once its family folder was forgotten here, whatever was opened in its place, nor while its
         * family isn't accepted, nor what a share opened once its folder is a family's here. Always for
         * this account's own Drive, and for a share until then.
         */
        hold: (workspaceId: string) => {
            const held = entries.get(workspaceId);
            return () => {
                if (gone.has(workspaceId)) return false;
                const entry = entries.get(workspaceId);
                if (!held) return !entry;
                return entry?.client === held.client && !unaccepted(entry);
            };
        },
        /*
         * Whether what is open over an item of a workspace may stay: not once its family folder was let
         * go of here, nor while its family isn't accepted. A folder that only opens now takes nothing
         * away, as it does from what was read before (`hold`).
         */
        stands: (workspaceId: string) => {
            const entry = entries.get(workspaceId);
            return !gone.has(workspaceId) && !(entry && unaccepted(entry));
        },
        /* The client of the workspace a node lives in; throws for a family folder forgotten here. */
        clientFor: (workspaceId: string | null | undefined): C => {
            const client = clientHere(workspaceId);
            if (!client) throw new Error(FOLDER_GONE);
            return client;
        },
        /*
         * The same for what draws: null for a family folder forgotten here. A page over one is drawn
         * once more before it closes, and a throw while drawing takes the whole app down with it.
         */
        clientHere,
        /* The client that has listed a node, when only its id is at hand. */
        clientOfNode: (nodeId: string): C => {
            for (const { client } of entries.values()) if (client.knows(nodeId)) return client;
            return personal();
        },
        refuseWrite: (folder: WriteTarget) => {
            if (gone.has(folder.workspaceId)) return FOLDER_GONE;
            const entry = entries.get(folder.workspaceId);
            if (!entry) return devices.has(folder.workspaceId) ? FAMILY_BEING_CHECKED : null;
            return unaccepted(entry) ? FAMILY_NOT_ACCEPTED : entry.refuseWrite(folder);
        },
        /*
         * Why nothing in a family folder may be changed now, `undefined` for a workspace never
         * registered here (this account's own Drive, a share, or a family folder not opened yet).
         */
        refuseChange,
        /* The same where only an explicit yes counts: a workspace never registered here has given none. */
        refuseUnlessTold: (workspaceId: string): string | null => {
            const refused = refuseChange(workspaceId);
            return refused === undefined ? FAMILY_BEING_CHECKED : refused;
        },
        /*
         * The same by a check of the family made now, for what a person gave a folder whose page was
         * still waiting for one: null for a folder no client is registered for yet, which is asked
         * again in a moment. A check that got no answer, or says no more than "not yet", throws.
         */
        refusedNow: async (
            workspaceId: string,
            wanted: () => boolean,
        ): Promise<{ refused: string | null } | null> => {
            await entries.get(workspaceId)?.checkNow?.(wanted);
            if (!entries.has(workspaceId) && !gone.has(workspaceId)) return null;
            return { refused: refuseChange(workspaceId) ?? null };
        },
        /*
         * The same for a write from the Trash, which can't be undone: refused too while the family's
         * latest check got no answer, though what it last found still shows.
         */
        refuseTrash: (workspaceId: string) => {
            const refused = refuseChange(workspaceId);
            if (refused) return refused;
            const groupId = entries.get(workspaceId)?.groupId;
            return groupId && unanswered.has(groupId) ? FAMILY_NOT_ACCEPTED : refused;
        },
        /* What a family's check came to; `null` for a pass that failed before it asked about any. */
        checked: (groupId: string | null, answer: 'accepted' | 'refused' | 'unanswered') => {
            if (answer === 'unanswered') {
                if (groupId !== null) unanswered.add(groupId);
                else for (const entry of entries.values()) unanswered.add(entry.groupId);
            } else if (groupId !== null) {
                unanswered.delete(groupId);
                if (answer === 'refused') turn(groupId);
            }
        },
        /* The family as it stands now: another number once it, or a folder of it, was let go of or refused. */
        turnOf: (groupId: string) => turns.get(groupId) ?? 0,
        /* Whether this person may share what is in a workspace, asked afresh: always outside a family. */
        mayShareNow: async (workspaceId: string) => {
            if (gone.has(workspaceId)) return false;
            const entry = entries.get(workspaceId);
            if (!entry && devices.has(workspaceId)) return false;
            return (await entry?.mayShareNow?.()) ?? true;
        },
        goneNow: async (workspaceId: string) => {
            const asked = entries.get(workspaceId)?.goneNow;
            if (!asked) throw new Error(FOLDER_GONE);
            return asked();
        },
        waitsForKeyChange: (folder: WriteTarget) => {
            if (gone.has(folder.workspaceId)) return false;
            return entries.get(folder.workspaceId)?.waitsForKeyChange?.(folder) ?? false;
        },
        /*
         * What this device may do in the family folder `node` is in, as that folder's own screen
         * decides it: writable while nothing refuses a change there, waiting while a key change has
         * yet to reach `parent` (the folder it sits in, where its tools' results land; unknown here,
         * it waits). Null for a node in no family folder; a family folder forgotten here is read-only.
         */
        familyAccess: (
            node: { workspaceId: string },
            parent: WriteTarget | undefined,
        ): { writable: boolean; waiting: boolean } | null => {
            if (gone.has(node.workspaceId)) return { writable: false, waiting: false };
            const entry = entries.get(node.workspaceId);
            if (!entry)
                return devices.has(node.workspaceId) ? { writable: false, waiting: false } : null;
            if (unaccepted(entry) || entry.refuseChange?.())
                return { writable: false, waiting: false };
            return {
                writable: true,
                waiting: parent ? (entry.waitsForKeyChange?.(parent) ?? false) : true,
            };
        },
        /* Nothing to learn for one's own Drive, or a family folder forgotten here. */
        refreshKeyChange: async (folder: Pick<WriteTarget, 'workspaceId'>) => {
            await entries.get(folder.workspaceId)?.refreshKeyChange?.();
        },
        /* After a lock or a sign-out: every family client forgets what it opened. */
        closeAll: () => {
            for (const { client } of entries.values()) client.close();
            for (const workspaceId of devices.keys()) dropDevice(workspaceId);
            for (const closer of closers) closer();
        },
        /*
         * Only what goes with them, the clients left as they are: at the start of a sign-out,
         * before the device's stores are deleted (lib/auth/sign-out.ts).
         */
        stopAll: () => {
            for (const closer of closers) closer();
        },
        /* What else goes with them (lib/families/spaces.ts: the key-change walks' retries). */
        onClose: (closer: () => void) => {
            closers.add(closer);
            return () => {
                closers.delete(closer);
            };
        },
        forget,
        onForget: (forgetter: Forgetter) => {
            forgetters.add(forgetter);
            return () => {
                forgetters.delete(forgetter);
            };
        },
        /* A family's folders not in `keep` (all of them for a family gone from this device). */
        prune: (groupId: string, keep: readonly string[]) => {
            for (const [workspaceId, entry] of entries)
                if (entry.groupId === groupId && !keep.includes(workspaceId)) forget(workspaceId);
            for (const [workspaceId, device] of devices)
                if (device.groupId === groupId && !keep.includes(workspaceId)) {
                    gone.add(workspaceId);
                    dropDevice(workspaceId);
                }
        },
        clients: () => {
            return [...entries.values()].map((entry) => entry.client);
        },
        /* Every family folder registered here, with its family and where it is. */
        entries: () => {
            return [...entries].map(([workspaceId, entry]) => ({
                workspaceId,
                groupId: entry.groupId,
                client: entry.client,
                ...(entry.place?.() ?? { family: null, folder: null }),
                searchable: entry.searchable?.() ?? false,
            }));
        },
        /* What `searchable` answers for some folder changed. */
        changed,
        subscribe: (watcher: () => void) => {
            watchers.add(watcher);
            return () => {
                watchers.delete(watcher);
            };
        },
    };
}
