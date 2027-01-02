import { addPageUrl } from '@hushos/drive/add-links-client';
import { DriveApiError, type AddLinkView } from '@hushos/drive/api';
import { isBehind } from '@hushos/drive/write-gate';
import { queryOptions } from '@tanstack/react-query';
import { sessionNow } from '@/lib/account/device-session';
import {
    clientFor,
    displayName,
    driveKeys,
    groupOfSpace,
    spaceEntries,
    stillWanted,
} from '@/lib/drive/drive';
import type { AddLinkAnswers } from '@/lib/groups/api';

/*
 * The links that let people add files to a family's folders, over all of them, for whoever manages the family:
 * what becomes of one once whoever made it has gone (docs/editable-links-design.md 19).
 */

/* A link with its title as this device opens it: null where it doesn't, as with a password. */
export type FamilyLink = {
    link: AddLinkView;
    title: string | null;
    workspaceId: string;
    /* What its folder is called here; null while this device hasn't seen it. */
    folder: string | null;
    /* Its folder is in the Trash, or in one that is: no new link is made there. */
    trashed: boolean;
};
export type LinkChoice = 'keep' | 'address' | 'stop';
/* What a new address needs beside the folder, its end date and its space. */
export type NewAddress = { title: string; password: string | null };

/* The family's folders that are open here. Another one's links wait for a device that has it. */
export const foldersOf = (groupId: string) =>
    spaceEntries()
        .map(({ workspaceId }) => workspaceId)
        .filter((workspaceId) => groupOfSpace(workspaceId) === groupId)
        .sort();

async function linksIn(userId: string, workspaceId: string): Promise<FamilyLink[]> {
    const client = clientFor(workspaceId);
    // Registered by a page that only lists the family's folders, it isn't open yet.
    await client.open(userId);
    const links = await client.driveLinks(workspaceId);
    const titles = await client
        .addLinkTitles(links.map((link) => ({ workspaceId, link })))
        .catch(() => links.map(() => null));
    return links.map((link, at) => {
        const node = client.catalogued(link.nodeId);
        const over = node ? [node, ...client.ancestorsOf(node.id)] : [];
        return {
            link,
            title: titles[at] ?? null,
            workspaceId,
            folder: node && displayName(node),
            trashed: over.some(({ trashedAt }) => Boolean(trashedAt)),
        };
    });
}

/* Under the other links, which a refresh of them doesn't reach: `refreshLinks` does both. */
export const familyLinksKey = [...driveKeys.all, 'links', 'family'] as const;
/* A folder that gives no answer keeps none of the others' links out. */
export const familyLinksQueryOptions = (
    userId: string,
    groupId: string,
    folders: readonly string[],
) =>
    queryOptions({
        queryKey: [...familyLinksKey, groupId, ...folders],
        queryFn: async () => {
            const all = await Promise.allSettled(folders.map((id) => linksIn(userId, id)));
            return all.flatMap((one) => (one.status === 'fulfilled' ? one.value : []));
        },
        staleTime: 0,
    });

const ended = (error: unknown) => error instanceof DriveApiError && error.status === 404;
const moved = (error: unknown) =>
    error instanceof DriveApiError && ['stale', 'link-changed'].includes(error.code ?? '');

/*
 * Keeps a link by the choice this person was shown: `kept`, by them or meanwhile by somebody else, `gone` where
 * it has ended since, or the link with what is asked of it now, which is another choice than the one shown.
 */
export async function keepLink(
    workspaceId: string,
    link: AddLinkView,
): Promise<'kept' | 'gone' | AddLinkView> {
    const client = clientFor(workspaceId);
    try {
        await client.keepAddLink(workspaceId, link, stillWanted(sessionNow(), workspaceId));
        return 'kept';
    } catch (error) {
        if (ended(error)) return 'gone';
        if (!moved(error)) throw error;
        const now = (await client.driveLinks(workspaceId)).find(({ id }) => id === link.id);
        return !now ? 'gone' : now.choice ? now : 'kept';
    }
}

/* The link as it is now, for a step that was shown an older one; null once it has ended. */
export async function linkNow(workspaceId: string, { id }: AddLinkView) {
    const client = clientFor(workspaceId);
    const link = (await client.driveLinks(workspaceId)).find((one) => one.id === id);
    if (!link) return null;
    const [title = null] = await client.addLinkTitles([{ workspaceId, link }]);
    return { link, title };
}
/* Whether a new address was refused because the link isn't as it was shown any more. */
export const wasChanged = moved;

/* How long new addresses wait for the folder's new keys in all, and how often one is asked for as they come in. */
const KEYS_WAIT_MS = 120_000;
const RENEW_TRIES = 5;
const keysBy = () => Date.now() + KEYS_WAIT_MS;
/*
 * Another link on the same folder in its place, which ends with this; its address, to hand out. Made once the
 * folder has its new keys: after a removal this device is still giving it those, and each of its steps may
 * hold back what is made meanwhile, which then never left the device. Not past `until`.
 */
export async function renewLink(
    workspaceId: string,
    link: AddLinkView,
    chosen: NewAddress,
    until = keysBy(),
) {
    const client = clientFor(workspaceId);
    const wanted = stillWanted(sessionNow(), workspaceId);
    const renew = async (tries = 1): ReturnType<typeof client.renewAddLink> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => {
            const over = () => reject(new Error('This folder is still being updated. Try again.'));
            timer = setTimeout(over, Math.max(0, until - Date.now()));
        });
        await Promise.race([client.keysSettled(workspaceId), late]).finally(() =>
            clearTimeout(timer),
        );
        try {
            await client.awaitFeed(workspaceId);
            return await client.renewAddLink(workspaceId, link, chosen, wanted);
        } catch (error) {
            if (!isBehind(error) || tries === RENEW_TRIES) throw error;
            return renew(tries + 1);
        }
    };
    const made = await renew();
    return {
        link: made.link,
        address: addPageUrl(window.location.origin, made.token, made.secret),
    };
}

/* What was chosen for a link before its maker's removal. */
export type Chosen = { entry: FamilyLink; choice: LinkChoice; address: NewAddress };

/* What goes with the removal: a link that is to have a new address isn't named, so it takes nothing until then. */
export function answersOf(chosen: readonly Chosen[]): AddLinkAnswers {
    const idsOf = (choice: LinkChoice) =>
        chosen
            .filter((one) => one.choice === choice)
            .map(({ entry }) => entry.link.id)
            // The server takes no more in one call; the others wait on the family page.
            .slice(0, 500);
    return { keep: idsOf('keep'), stop: idsOf('stop') };
}

/*
 * Keeps a link or turns it off, by the choice it was read with: one that waits for another by now is refused
 * (`moved`), and nothing is done to it unseen. False for one that can't be kept any more.
 */
async function settle(workspaceId: string, link: AddLinkView, choice: 'keep' | 'stop') {
    if (!link.choice) return true;
    if (choice === 'keep' && link.choice.after === 'lost') return false;
    const client = clientFor(workspaceId);
    try {
        if (choice === 'stop') await client.stopAddLink(workspaceId, link);
        else await client.keepAddLink(workspaceId, link, stillWanted(sessionNow(), workspaceId));
    } catch (error) {
        if (!ended(error)) throw error;
    }
    return true;
}

/*
 * What was chosen and isn't so yet, once whoever made the links is out: the new addresses, and where they left
 * by themselves just before, all of it. A link another manager has settled since is left as it is.
 */
export async function settleChosen(chosen: readonly Chosen[]) {
    const made: { entry: FamilyLink; address: string }[] = [];
    const failed: Chosen[] = [];
    const until = keysBy();
    // Read once: whatever another manager or device does after that, the server holds each answer against.
    const lists = new Map<string, Promise<AddLinkView[]>>();
    const read = (workspaceId: string) => clientFor(workspaceId).driveLinks(workspaceId);
    const listOf = (workspaceId: string) => {
        if (!lists.has(workspaceId)) lists.set(workspaceId, read(workspaceId));
        return lists.get(workspaceId)!;
    };
    const waiting = (links: readonly AddLinkView[], { link }: FamilyLink) =>
        links.find(({ id, choice }) => id === link.id && choice);
    for (const one of chosen) {
        const { workspaceId, link } = one.entry;
        try {
            const now = waiting(await listOf(workspaceId), one.entry);
            if (!now) continue;
            if (one.choice === 'address') {
                // As it was when it was chosen: one changed since is asked about again.
                const shown = { ...link, choice: now.choice };
                const { address } = await renewLink(workspaceId, shown, one.address, until);
                made.push({ entry: one.entry, address });
            } else if (!(await settle(workspaceId, now, one.choice))) failed.push(one);
        } catch (error) {
            if (ended(error)) continue;
            const now = moved(error) && (await read(workspaceId).catch(() => null));
            if (now && !waiting(now, one.entry)) continue;
            failed.push(one);
        }
    }
    return { made, failed };
}

/*
 * The same for a removal that ended with nobody waiting on it, or by another's: what was kept and turned off in
 * it, by the links' ids (GroupContext). One folder that gives no answer, or isn't open here yet, holds up none of
 * the others: those are returned, for the next time.
 */
export async function settleAnswers(
    workspaceIds: readonly string[],
    { keep, stop }: AddLinkAnswers,
) {
    const open: string[] = [];
    for (const workspaceId of workspaceIds)
        try {
            if (!groupOfSpace(workspaceId)) throw new Error('This folder isn’t open yet.');
            for (const link of await clientFor(workspaceId).driveLinks(workspaceId)) {
                const choice = stop.includes(link.id) ? 'stop' : keep.includes(link.id) && 'keep';
                if (!choice) continue;
                // Another device settled that one meanwhile, or it asks for something else: left as it is.
                await settle(workspaceId, link, choice).catch((error: unknown) => {
                    if (!moved(error)) throw error;
                });
            }
        } catch {
            open.push(workspaceId);
        }
    return open;
}
