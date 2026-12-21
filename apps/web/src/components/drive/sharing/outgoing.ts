import type { LinkView, ShareView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { formatDay } from '@/lib/drive/drive';

/*
 * What this person shares, one entry per item: everyone it is shared with and every link to it,
 * for Shared's By me, and the sentence that says who can open it.
 */
export type OutgoingShare = ShareView & { node: DriveNode };
export type OutgoingLink = LinkView & { node: DriveNode };
export type Outgoing = {
    node: DriveNode;
    shares: OutgoingShare[];
    links: OutgoingLink[];
    /* When the first of them was made. */
    since: string;
};

/* The one shared latest first; its people and links in the order they were added. */
export function outgoingItems(mine: { shares: OutgoingShare[]; links: OutgoingLink[] }) {
    const items = new Map<string, Outgoing>();
    const entry = (node: DriveNode, createdAt: string) => {
        const at = items.get(node.id) ?? { node, shares: [], links: [], since: createdAt };
        if (Date.parse(createdAt) < Date.parse(at.since)) at.since = createdAt;
        items.set(node.id, at);
        return at;
    };
    const byAge = <T extends { createdAt: string }>(list: readonly T[]) =>
        [...list].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const share of byAge(mine.shares)) entry(share.node, share.createdAt).shares.push(share);
    for (const link of byAge(mine.links)) entry(link.node, link.createdAt).links.push(link);
    return [...items.values()].sort((a, b) => Date.parse(b.since) - Date.parse(a.since));
}

const first = (name: string) => name.trim().split(/\s+/)[0] ?? name;
/* A person as the row names them: by first name, or whole where two of the item's people share one. */
export function shortName(share: OutgoingShare, shares: readonly OutgoingShare[]) {
    const { name, id } = share.grantee;
    const same = shares.some(
        (other) => other.grantee.id !== id && first(other.grantee.name) === first(name),
    );
    return same ? name : first(name);
}

const inWords = (names: string[]) =>
    names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/*
 * "Sam and Ana can view, Lee can edit, and anyone with the link", or "Anyone with the link, until
 * 31 Jan". Past `most` people the first two are named and the rest counted, so the sentence still
 * reaches its end, where the link is.
 */
export function whoCanOpen({ shares, links }: Pick<Outgoing, 'shares' | 'links'>, most = 4) {
    const names = (list: readonly OutgoingShare[]) =>
        inWords(list.map((share) => shortName(share, shares)));
    const viewers = shares.filter((share) => share.role !== 'editor');
    const editors = shares.filter((share) => share.role === 'editor');
    const parts =
        shares.length > most
            ? [
                  `${shares
                      .slice(0, 2)
                      .map((share) => shortName(share, shares))
                      .join(', ')} and ${shares.length - 2} others can open it`,
              ]
            : [
                  ...(viewers.length ? [`${names(viewers)} can view`] : []),
                  ...(editors.length ? [`${names(editors)} can edit`] : []),
              ];
    if (!links.length) return parts.join(', and ');
    // Open to anyone until the last of them ends; one with no end keeps it open.
    const ends = links.some((link) => !link.expiresAt)
        ? null
        : links.reduce(
              (last, link) =>
                  Date.parse(link.expiresAt!) > Date.parse(last) ? link.expiresAt! : last,
              links[0]!.expiresAt!,
          );
    const until = ends ? `until ${formatDay(ends)}` : '';
    if (!parts.length) return until ? `Anyone with the link, ${until}` : 'Anyone with the link';
    return [...parts, `and anyone with the link${until && ` ${until}`}`].join(', ');
}
