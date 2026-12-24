import type { LinkView, ShareView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ManageAddLinks } from '@/components/drive/sharing/add-link-off';
import { answerSince, ASK_AGAIN, dataSince } from '@/components/drive/sharing/fresh';
import { Button } from '@/components/ui/button';
import { clientFor, driveKeys, folderQueryOptions } from '@/lib/drive/drive';

/*
 * Every share and link that reaches an item in a family folder: its own and those on every folder
 * above it, from the folder's data, which every member sees (docs/family-sharing-design.md 5). Each
 * query that has no answer, failed or offline, is in `missing`: what it would have said is unknown,
 * never nobody. `loading` while one is still on its way. `since`: only answers from then on count,
 * asked for again however recent the kept ones are (answerSince), and one that fails names nobody
 * from before.
 */
export function useFamilyGrants(node: DriveNode, since = 0) {
    const client = () => clientFor(node.workspaceId);
    const fresh = since > 0 ? ASK_AGAIN : {};
    const listing = useQuery({
        ...folderQueryOptions(node.parentId ?? node.id, node.workspaceId),
        ...fresh,
        enabled: node.parentId !== null,
    });
    const kept = <T,>(query: Parameters<typeof answerSince>[0] & { data: T | undefined }) =>
        since > 0 ? dataSince(query, since) : query.data;
    // Top folder first, the item last. Until its folder is listed, the item alone.
    const path =
        node.parentId !== null && listing.data && kept(listing)
            ? [...listing.data.ancestors, listing.data.folder, node]
            : [node];
    const shares = useQueries({
        queries: path.map((at) => ({
            queryKey: [...driveKeys.all, 'shares', at.id],
            queryFn: async () => client().nodeShares(at),
            staleTime: 15_000,
            ...fresh,
        })),
    });
    const links = useQueries({
        queries: path.map((at) => ({
            queryKey: [...driveKeys.all, 'links', at.id],
            queryFn: async () => client().nodeLinks(at),
            staleTime: 15_000,
            ...fresh,
        })),
    });
    const asked = [...(node.parentId !== null ? [listing] : []), ...shares, ...links];
    const missing = asked.filter((query) => answerSince(query, since) === 'missing');
    return {
        path: path.map((at, index) => ({
            node: at,
            shares: (shares[index] && kept(shares[index])) ?? [],
            links: (links[index] && kept(links[index])) ?? [],
        })),
        loading: asked.some((query) => answerSince(query, since) === 'loading'),
        missing: missing.length > 0,
        retry: () => {
            for (const query of missing) void query.refetch();
        },
    };
}

/*
 * Who can open an item in a family folder (docs/family-sharing-design.md 5):
 * the family, and everyone it is shared with outside it, which every member
 * sees, since it is the family's item. A share or link on a folder above it
 * reaches it too, so the folders on its path are asked as well; a link past
 * its end date opens nothing and is left out. Change who can open is there
 * only for someone the family's setting lets share; without it, links that let people add files are
 * still managed from here.
 */
export function FamilyAccess({
    node,
    family,
    onShare,
}: {
    node: DriveNode;
    family: string;
    onShare?: (node: DriveNode) => void;
}) {
    // When Info opened: an end date that passes while it is open shows at the next opening.
    const [now] = useState(() => Date.now());
    // What is missing leaves people out: the list says so, with a way to ask again, never
    // "Everyone in <family>" alone as if nobody outside could open it.
    const grants = useFamilyGrants(node);
    const lines = whoCanOpen(family, grants.path, node.id, now);
    return (
        <div className="flex flex-col gap-1.5 rounded-xl bg-muted px-3.5 py-3" data-family-access>
            <span className="text-[13px] text-muted-foreground">Who can open</span>
            <ul className="flex flex-col gap-0.5 text-sm">
                {lines.map((line) => (
                    <li key={line}>{line}</li>
                ))}
            </ul>
            {grants.missing && (
                <div className="flex flex-col items-start gap-1.5" role="alert">
                    <span className="text-[13px] text-muted-foreground">
                        Couldn’t load everyone who can open this.
                    </span>
                    <Button variant="outline" size="sm" onClick={grants.retry}>
                        Try again
                    </Button>
                </div>
            )}
            {!onShare && node.kind === 'folder' && <ManageAddLinks node={node} />}
            {onShare && (
                <button
                    type="button"
                    onClick={() => onShare(node)}
                    className="cursor-pointer self-start text-[13px] font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                >
                    Change who can open
                </button>
            )}
        </div>
    );
}

/*
 * The lines of Who can open, from the grants on each folder of the item's path
 * and the item's own: each person once, by the nearest grant, saying which
 * folder it comes through when it isn't the item's own; and the link line
 * only while a link that hasn't ended is there.
 */
function whoCanOpen(
    family: string,
    path: { node: DriveNode; shares: ShareView[]; links: LinkView[] }[],
    itemId: string,
    now: number,
) {
    const people = new Map<string, string>();
    let linked = false;
    for (const at of [...path].reverse()) {
        const through = at.node.id === itemId ? '' : `, through “${at.node.name}”`;
        for (const share of at.shares)
            if (!people.has(share.grantee.id))
                people.set(share.grantee.id, `${share.grantee.name}${through}`);
        if (at.links.some((link) => !link.expiresAt || Date.parse(link.expiresAt) > now))
            linked = true;
    }
    return [
        `Everyone in ${family}`,
        ...people.values(),
        ...(linked ? ['Anyone with the link'] : []),
    ];
}
