import type { DriveClient, UnopenedItem } from '@hushos/drive/client';
import { deviceSession } from '@/lib/account/device-session';

/*
 * What is said when a key change can't finish because of items that don't open
 * (RotationUnopenedError): which, and the way out that works today. A name can be given again.
 * Anything else has to go: an earlier version on its own, otherwise the item, deleted forever
 * (in the Trash it still holds the change open). Only those who can do it are told: the owner of a
 * personal drive, or a family's managers.
 */
export type UnopenedWords = { title: string; description: string };

type Names = Pick<DriveClient, 'catalogued' | 'listFolder'>;

/* An item's name here, as this device or else the server's listing of it has it; null when it doesn't open. */
async function nameOf(client: Names, id: string | null, parentId?: string | null) {
    if (!id) return null;
    const known = client.catalogued(id);
    if (known && !known.openError) return known.name;
    try {
        const listed = await client.listFolder(parentId ?? id);
        const row = parentId ? listed.children.find((child) => child.id === id) : listed.folder;
        return row && !row.openError ? row.name : null;
    } catch {
        return null;
    }
}

export async function unopenedWords(
    client: Names,
    items: readonly UnopenedItem[],
    /* `within`: the item whose keys change. */
    change: { within: string | null; family: boolean },
): Promise<UnopenedWords> {
    const named = items.filter((item) => item.what === 'name');
    const earlier = items.filter((item) => item.what === 'earlier-version');
    // One kind at a time, what loses least first: never a word that would have a good file deleted.
    const group = named.length ? named : earlier.length ? earlier : items;
    // Whether the keys change because someone was stopped, or because HushOS put right what someone's
    // move broke (kept-items.ts), nothing here says: the words are true of both.
    const secured = change.family ? null : await nameOf(client, change.within);
    const finish = secured
        ? `so HushOS can finish securing “${secured}”.`
        : 'so HushOS can finish.';
    const first = group.length < items.length ? ' first,' : '';
    const [item] = group as [UnopenedItem];
    const one = group.length === 1;
    const parents = new Set(group.map((each) => each.parentId));
    const folder = await nameOf(client, parents.size === 1 ? item.parentId : change.within);
    const where = folder ? ` in “${folder}”` : '';
    const some = one ? `An item${where}` : `${group.length} items${where}`;
    if (group === named)
        return {
            title: one ? `${some} has an unreadable name` : `${some} have unreadable names`,
            // A family folder takes no new name until its keys have changed, which this holds up.
            description: change.family
                ? 'HushOS can’t finish until it can be read.'
                : `Rename ${one ? 'it' : 'them'}${first} ${finish}`,
        };
    if (group === earlier) {
        const file = one ? await nameOf(client, item.id, item.parentId) : null;
        return {
            title: one
                ? `An earlier version of ${file ? `“${file}”` : `a file${where}`} doesn’t open`
                : `${group.length} files${where} have an earlier version that doesn’t open`,
            description: `Delete ${one ? 'that version' : 'those versions'}${first} ${finish}`,
        };
    }
    return {
        title: one ? `${some} doesn’t open` : `${some} don’t open`,
        description: `Delete ${one ? 'it' : 'them'} forever ${finish}`,
    };
}

/*
 * Which items this account was last told of on this browser, `hushos.unopened-said:<userId>`: a
 * digest of their ids, so the same ones aren't said at every opening. In the clear while locked,
 * and deleted at sign-out (lib/account/device-data.ts).
 */
const SAID = 'hushos.unopened-said:';
/* Accounts told in this tab: a sign-out in another may have cleared the storage before this one heard of it. */
const toldHere = new Set<string>();
deviceSession.onSignedOut(() => {
    try {
        for (const userId of toldHere) localStorage.removeItem(SAID + userId);
    } catch {
        // No storage to clear.
    }
    toldHere.clear();
});

/* Whether these items are news to this account here; they aren't from now on. `stands`: the session that asks still does. */
export async function newlyUnopened(
    userId: string,
    items: readonly UnopenedItem[],
    stands: () => boolean,
) {
    const ids = items.map((item) => `${item.id}:${item.what}`).sort();
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids.join('\n')));
    const digest = Array.from(new Uint8Array(bytes), (byte) =>
        byte.toString(16).padStart(2, '0'),
    ).join('');
    if (!stands()) return false;
    try {
        if (localStorage.getItem(SAID + userId) === digest) return false;
        toldHere.add(userId);
        localStorage.setItem(SAID + userId, digest);
    } catch {
        // Storage refused: said at each opening rather than never.
    }
    return true;
}
