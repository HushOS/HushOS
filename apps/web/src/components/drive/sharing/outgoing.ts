import type { AddLinkView, LinkView, ShareView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { formatDay } from '@/lib/drive/drive';

/*
 * What this person shares, one entry per item: everyone they share it with and every link they made
 * to it, for Shared's By me, and the words that say so. Only what this person shared: a folder above
 * it, or someone else in the family, may open it to more, so nothing here says who can open it.
 */
export type OutgoingShare = ShareView & { node: DriveNode };
export type OutgoingLink = LinkView & { node: DriveNode };
/* One that lets people add files, which opens the folder to nobody. */
export type OutgoingAddLink = AddLinkView & { node: DriveNode; title: string | null };
export type Outgoing = {
    node: DriveNode;
    shares: OutgoingShare[];
    links: OutgoingLink[];
    adding: OutgoingAddLink[];
    /* When the first of them was made. */
    since: string;
};

/* The one shared last first, by its newest share or link; its people and links in the order they were added. */
export function outgoingItems(mine: {
    shares: OutgoingShare[];
    links: OutgoingLink[];
    adding?: OutgoingAddLink[];
}) {
    const items = new Map<string, Outgoing & { latest: number }>();
    const entry = (node: DriveNode, createdAt: string) => {
        const made = Date.parse(createdAt);
        const at = items.get(node.id) ?? {
            node,
            shares: [],
            links: [],
            adding: [],
            since: createdAt,
            latest: made,
        };
        if (made < Date.parse(at.since)) at.since = createdAt;
        at.latest = Math.max(at.latest, made);
        items.set(node.id, at);
        return at;
    };
    const byAge = <T extends { createdAt: string }>(list: readonly T[]) =>
        [...list].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const share of byAge(mine.shares)) entry(share.node, share.createdAt).shares.push(share);
    for (const link of byAge(mine.links)) entry(link.node, link.createdAt).links.push(link);
    for (const link of byAge(mine.adding ?? [])) entry(link.node, link.createdAt).adding.push(link);
    return [...items.values()]
        .sort((a, b) => b.latest - a.latest)
        .map(({ latest: _latest, ...item }): Outgoing => item);
}

const first = (name: string) => name.trim().split(/\s+/)[0] ?? name;
/*
 * How a row names each of an item's people: by first name, or whole where two of them share one.
 * Counted once for the item, which may have a thousand of them.
 */
export function shortNames(shares: readonly OutgoingShare[]) {
    const known = new Map<string, number>();
    for (const { grantee } of shares) {
        const name = first(grantee.name);
        known.set(name, (known.get(name) ?? 0) + 1);
    }
    return ({ grantee }: OutgoingShare) => {
        const name = first(grantee.name);
        return (known.get(name) ?? 0) > 1 ? grantee.name : name;
    };
}

/* Whether a link still opens: one past its end is only there to be turned off. */
export const opensStill = (link: Pick<LinkView, 'expiresAt'>, now = Date.now()) =>
    !link.expiresAt || Date.parse(link.expiresAt) > now;

/* "until 31 Jan", when the last of them ends; nothing while one has no end. */
function until(links: readonly Pick<LinkView, 'expiresAt'>[]) {
    const ends = links.map((link) => link.expiresAt);
    if (ends.includes(null)) return '';
    const last = ends.reduce((a, b) => (Date.parse(b!) > Date.parse(a!) ? b : a));
    return ` until ${formatDay(last!)}`;
}

const inWords = (names: string[]) =>
    names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/*
 * Whom an item is shared with, to follow "Shared with": "Sam and Ana to view, Lee to edit, and
 * anyone with the link until 31 Jan". Past `most` people the first two are named and the rest
 * counted, so the words still reach their end, where the links are. A link that asks for a password
 * is said apart from one that opens to anyone, and one past its end isn't said. Null when nothing
 * is left but links that ended.
 */
export function sharedWith(
    { shares, links }: Pick<Outgoing, 'shares' | 'links'>,
    { most = 4, now = Date.now() }: { most?: number; now?: number } = {},
) {
    const nameOf = shortNames(shares);
    const names = (list: readonly OutgoingShare[]) => inWords(list.map(nameOf));
    const viewers = shares.filter((share) => share.role !== 'editor');
    const editors = shares.filter((share) => share.role === 'editor');
    const live = links.filter((link) => opensStill(link, now));
    const open = live.filter((link) => !link.hasPassword);
    const locked = live.filter((link) => link.hasPassword);
    const parts = [
        ...(shares.length > most
            ? [`${shares.slice(0, 2).map(nameOf).join(', ')} and ${shares.length - 2} others`]
            : [
                  ...(viewers.length ? [`${names(viewers)} to view`] : []),
                  ...(editors.length ? [`${names(editors)} to edit`] : []),
              ]),
        ...(open.length ? [`anyone with the link${until(open)}`] : []),
        ...(locked.length
            ? [
                  open.length
                      ? `anyone with the password for another link${until(locked)}`
                      : `anyone with the link and its password${until(locked)}`,
              ]
            : []),
    ];
    if (parts.length < 2) return parts[0] ?? null;
    return `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
}

/*
 * What an item's row says: `shared` follows "Shared with", `links` is a sentence of its own. A link
 * to add files shares nothing, so it is never in the first; beside one to view, both are said there
 * at once: "Links to view, and to add files until 22 Jan". Null where there is nothing to say.
 */
export function outgoingWords(
    { shares, links, adding }: Pick<Outgoing, 'shares' | 'links' | 'adding'>,
    { most, now = Date.now() }: { most?: number; now?: number } = {},
) {
    const live = links.filter((link) => opensStill(link, now));
    const adds = adding.filter((link) => opensStill(link, now));
    const [viewed, added] = [byPassword(live), byPassword(adds)];
    if (!adds.length || !live.length) {
        const words = [
            ...(added.open.length
                ? [`anyone with the link can add files${until(added.open)}`]
                : []),
            ...(added.locked.length
                ? [
                      added.open.length
                          ? `anyone with the password for another link${until(added.locked)}`
                          : `anyone with the link and its password can add files${until(added.locked)}`,
                  ]
                : []),
        ];
        return {
            shared: sharedWith({ shares, links }, { most, now }),
            links: words.length ? words.join(', and ').replace(/^a/, 'A') : null,
        };
    }
    const words = [
        ...(viewed.open.length ? [`to view${until(viewed.open)}`] : []),
        ...(viewed.locked.length ? [`to view with a password${until(viewed.locked)}`] : []),
        ...(added.open.length ? [`to add files${until(added.open)}`] : []),
        ...(added.locked.length ? [`to add files with a password${until(added.locked)}`] : []),
    ];
    return {
        shared: sharedWith({ shares, links: [] }, { most, now }),
        links: `Links ${words.slice(0, -1).join(', ')}, and ${words.at(-1)}`,
    };
}
/* A link that asks for a password is never said to open to anyone. */
const byPassword = <L extends { hasPassword: boolean }>(links: readonly L[]) => ({
    open: links.filter((link) => !link.hasPassword),
    locked: links.filter((link) => link.hasPassword),
});
