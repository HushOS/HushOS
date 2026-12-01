import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import type { TagRegistry } from '@hushos/drive/client';

/*
 * Where a tag list lives and how it is written (docs/folder-capabilities.md, Tags). My files has
 * one, this account's own; each family folder has one, the family's, sealed under that folder's
 * key and written through its own client. Kept free of imports beyond types and one constant,
 * so it is tested on its own.
 */

/* What a tag list is read and written through: a Drive client, the personal one or a family folder's. */
export type TagClient = {
    tags(fresh?: boolean): Promise<TagRegistry>;
    saveTags(next: TagRegistry): Promise<TagRegistry>;
};

/* The worker's answer for a list sealed under a key this device no longer reads the folder with. */
const DOCUMENT_NOT_CURRENT = 'This document is not sealed under the folder’s current key.';
/* A family folder's client that is gone, or was never opened here: never the personal one in its place. */
export const TAGS_FOLDER_NOT_OPEN = 'Open the family folder again, then try again.';

/*
 * Refused because a key change has not reached this device yet: the worker would not seal under a
 * key the member list has replaced, or read back a list a newer key re-sealed; or the server took
 * no list sealed under a key other than the folder's current one (409 `key-changed`, a first list
 * written by a device still on the old key). Syncing the family opens the new key, after which
 * the same write goes through.
 */
function waitsOnKeyChange(error: unknown) {
    if (!(error instanceof Error)) return false;
    if ((error as { code?: unknown }).code === 'key-changed') return true;
    return error.message === KEY_CHANGE_PENDING || error.message === DOCUMENT_NOT_CURRENT;
}

export function createTagPlaces(deps: {
    /* The client a workspace's items are listed and written by. */
    clientFor: (workspaceId: string | null) => TagClient;
    /* The family a family folder's workspace is in; null for one never registered here. */
    groupOf: (workspaceId: string) => string | null;
    /*
     * Why nothing in a family folder may be changed now, null while it may be; `undefined` for a
     * workspace never registered (lib/drive/space-registry.ts refuseChange).
     */
    refuseChange: (workspaceId: string) => string | null | undefined;
    /* Syncs the folder's family, so its client learns of a key change and the worker opens it. */
    refresh: (workspaceId: string) => Promise<void>;
}) {
    /*
     * A family folder's client, or a refusal: one never registered here (or forgotten since) has
     * no client, and the personal one must never stand in for it, which would read My files' tags
     * as the family's or write the family's over them.
     */
    function familyClient(workspaceId: string) {
        if (deps.groupOf(workspaceId) === null) {
            const refused = deps.refuseChange(workspaceId);
            throw new Error(refused ?? TAGS_FOLDER_NOT_OPEN);
        }
        return deps.clientFor(workspaceId);
    }
    /* Before any request: refused where this device may not write in the family folder. */
    function gate(workspaceId: string) {
        const refused = deps.refuseChange(workspaceId);
        if (refused) throw new Error(refused);
        return familyClient(workspaceId);
    }
    return {
        /* A place's tag list: `null` is My files. */
        async read(workspaceId: string | null, fresh = false) {
            if (workspaceId === null) return deps.clientFor(null).tags(fresh);
            return familyClient(workspaceId).tags(fresh);
        },
        /*
         * Saves a place's tag list. In a family folder the write is gated as every other change
         * there is, and waits out a key change once: the family synced, the gate asked again,
         * the same list written (a stale write merges as it always does, in the client).
         */
        async save(workspaceId: string | null, next: TagRegistry) {
            if (workspaceId === null) return deps.clientFor(null).saveTags(next);
            const client = gate(workspaceId);
            try {
                return await client.saveTags(next);
            } catch (error) {
                if (!waitsOnKeyChange(error)) throw error;
                await deps.refresh(workspaceId);
                return gate(workspaceId).saveTags(next);
            }
        },
    };
}
