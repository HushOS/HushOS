import type { DriveNode, ShareMount } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { NotificationsAsk } from '@/components/account/notifications-ask';
import { useDrive } from '@/components/drive/drive-shell';
import { FileMark } from '@/components/drive/file-mark';
import { useListActions } from '@/components/drive/list-actions';
import { NodeMoreMenu, type MenuEntry } from '@/components/drive/node-actions';
import { SectionTitle } from '@/components/drive/section-title';
import { UnverifiedMark, useSignerNames } from '@/components/drive/sharing/unverified-mark';
import { Preview } from '@/components/drive/viewers/preview';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Badge } from '@/components/ui/badge';
import {
    addedByOthers,
    driveKeys,
    familySpaceOf,
    formatAgo,
    sharedQueryOptions,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import { downloadNodes } from '@/lib/drive/transfers/downloads';
import { nodeTarget, type Added } from '@/lib/drive/everywhere';
import { useClosesWithShare } from '@/lib/drive/share-ended';
import { familyQueryOptions } from '@/lib/families/families-shell';
import { nameWriter, writerName } from '@/lib/trust/integrity-lines';

/*
 * Home's From others: the latest things other people shared with this person or added to their
 * family's folders, and who. From the shares this device already asks for and the family folders'
 * catalogues, so it comes after Recent and never holds it up; with nothing to show it isn't there.
 * The question about notifications sits under it, once something has been shared.
 */
const ROWS = 5;

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/*
 * Who shared it, once their signature checked: null for a share that didn't open, and for a family's
 * whose maker's record doesn't hold. The server alone says who those are from, and the Shared page
 * says why they wait.
 */
function sharedBy(share: ShareMount) {
    if (share.error || share.fromFamily?.verified === false) return null;
    return {
        name: share.fromFamily?.sharer ?? share.granter.name,
        seed: share.family?.sharedBy?.id ?? share.granter.id,
    };
}

type Row = { at: string } & ({ share: ShareMount } | { added: Added });

/* `onLayer`: something of these rows is open over the page, whose own shortcuts then rest. */
export function FromOthers({ now, onLayer }: { now: number; onLayer: (open: boolean) => void }) {
    const { userId } = useDrive();
    const shares = useQuery(sharedQueryOptions);
    // Here, not with the rows: the last share ending takes those away before they could say so.
    const [previewing, setPreviewing] = useState<DriveNode | null>(null);
    useClosesWithShare(
        previewing,
        useCallback(() => setPreviewing(null), []),
    );
    const catalogues = useCataloguesVersion();
    const added = useMemo(
        () =>
            addedByOthers((node) => {
                const writer = nameWriter(node)?.id.toLowerCase() ?? null;
                return writer === userId.toLowerCase() ? null : writer;
            }, ROWS),
        // The version stands in for the catalogues' contents, which it follows.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [catalogues, userId],
    );
    const rows = [
        ...(shares.data ?? []).map((share): Row => ({ at: share.createdAt, share })),
        ...added.map((entry): Row => ({ at: entry.at, added: entry })),
    ]
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .slice(0, ROWS);
    if (rows.length === 0) return null;
    return (
        <section aria-labelledby="from-others" className="flex shrink-0 flex-col pb-6">
            <SectionTitle
                id="from-others"
                action={
                    <Link
                        to="/app/shared"
                        className="text-link text-[13px] font-semibold whitespace-nowrap"
                    >
                        All shared
                    </Link>
                }
            >
                From others
            </SectionTitle>
            <Rows
                rows={rows}
                now={now}
                onLayer={onLayer}
                previewing={previewing}
                setPreviewing={setPreviewing}
            />
            {(shares.data?.length ?? 0) > 0 && <NotificationsAsk key={userId} userId={userId} />}
        </section>
    );
}

/*
 * One list by date of two kinds of row, each with menus of its own: what may be done to a share
 * received differs from what a family folder's item allows (list-actions.tsx).
 */
function Rows({
    rows,
    now,
    onLayer,
    previewing,
    setPreviewing,
}: {
    rows: Row[];
    now: number;
    onLayer: (open: boolean) => void;
    previewing: DriveNode | null;
    setPreviewing: (node: DriveNode | null) => void;
}) {
    const { userId, rootId } = useDrive();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const shares = rows.flatMap((row) => ('share' in row ? [row.share] : []));
    const added = rows.flatMap((row) => ('added' in row ? [row.added.node] : []));
    const [menuOpen, setMenuOpen] = useState(false);

    const editors = new Set(
        shares
            .filter((share) => share.role === 'editor')
            .map((share) => `${share.node.workspaceId}:${share.node.id}`),
    );
    const openShared = (node: DriveNode) =>
        node.kind === 'folder'
            ? void navigate({ to: '/app/drive/f/$folderId', params: { folderId: node.id } })
            : setPreviewing(node);
    const forShares = useListActions({
        onOpen: openShared,
        received: { editor: (node) => editors.has(`${node.workspaceId}:${node.id}`) },
    });
    // Renamed or coloured from here: the shares are read again, as on the Shared page.
    const dialogWasOpen = useRef(false);
    useEffect(() => {
        if (dialogWasOpen.current && !forShares.open)
            void queryClient.invalidateQueries({ queryKey: driveKeys.shared });
        dialogWasOpen.current = forShares.open;
    }, [forShares.open, queryClient]);

    const forAdded = useListActions({
        onOpen: (node) => {
            const target = nodeTarget(node, { rootId, family: true });
            if (target) void navigate(target);
        },
    });
    const layer = menuOpen || previewing !== null || forShares.open || forAdded.open;
    useEffect(() => {
        if (!layer) return;
        onLayer(true);
        // Closed, or gone with the page's rows.
        return () => onLayer(false);
    }, [layer, onLayer]);
    // The names the family's list gives its members, for someone who isn't a contact.
    const groupId = added[0] ? (familySpaceOf(added[0])?.groupId ?? '') : '';
    const detail = useQuery({ ...familyQueryOptions(userId, groupId), enabled: groupId !== '' });
    const names = useSignerNames(userId, added.length > 0);
    const members = Object.fromEntries(
        (detail.data?.members ?? []).map((member) => [
            member.userId.toLowerCase(),
            { name: member.name, email: member.email ?? null },
        ]),
    );

    const sharedRow = (share: ShareMount) => {
        const { node } = share;
        // Not opened yet (someone to check, an account that changed): the Shared page says why.
        const opened = !share.error;
        const person = sharedBy(share);
        const word = node.kind === 'folder' ? 'Shared folder' : 'Shared file';
        const name = !opened ? (
            <Link to="/app/shared" className={NAME}>
                {word}
            </Link>
        ) : node.kind === 'folder' ? (
            <Link to="/app/drive/f/$folderId" params={{ folderId: node.id }} className={NAME}>
                {node.name}
            </Link>
        ) : (
            <button
                type="button"
                className={cn('cursor-pointer text-left', NAME)}
                onClick={() => openShared(node)}
            >
                {node.name}
            </button>
        );
        // A family's share is judged by its maker's record; anything else by its writers'.
        const mark = !opened ? null : share.fromFamily ? (
            !share.fromFamily.verified && <Badge variant="warning">Unverified</Badge>
        ) : (
            <UnverifiedMark node={node} variant="icon" />
        );
        return (
            <OtherRow
                key={share.id}
                node={node}
                name={name}
                mark={mark}
                person={person}
                words={
                    person ? `${firstName(person.name)} shared this with you` : 'Shared with you'
                }
                when={capital(formatAgo(share.createdAt, now))}
                entries={opened ? forShares.entriesFor(node) : null}
                onMenu={setMenuOpen}
            />
        );
    };
    const addedRow = ({ node, at, settled }: Added) => {
        const space = familySpaceOf(node);
        const writer = nameWriter(node);
        const family = { name: space?.family ?? '', members };
        const who = writer && writerName(writer, { ...names, family });
        const place = space?.folder ?? space?.family ?? 'your family';
        const target = nodeTarget(node, { rootId, family: true });
        return (
            <OtherRow
                key={node.id}
                node={node}
                name={
                    <Link {...(target ?? { to: '/app/family/folders' })} className={NAME}>
                        {node.name}
                    </Link>
                }
                mark={<UnverifiedMark node={node} variant="icon" />}
                person={who ? { name: who, seed: writer.id } : null}
                words={who ? `${firstName(who)} added it to ${place}` : `Added to ${place}`}
                when={capital(formatAgo(at, now))}
                entries={forAdded.entriesFor(node)}
                onMenu={setMenuOpen}
                inert={!settled}
            />
        );
    };
    return (
        <>
            <ul aria-labelledby="from-others" className="flex flex-col border-t border-rule">
                {rows.map((row) => ('share' in row ? sharedRow(row.share) : addedRow(row.added)))}
            </ul>
            {forShares.dialogs}
            {forAdded.dialogs}
            <Preview
                files={shares.flatMap((share) =>
                    share.node.kind === 'file' && !share.error ? [share.node] : [],
                )}
                current={previewing}
                onChange={setPreviewing}
                onDownload={(node) => downloadNodes([node])}
                onInfo={forShares.openInfo}
            />
        </>
    );
}

const NAME = 'block truncate text-[14px] font-medium hover:underline md:text-[15px]';

function OtherRow({
    node,
    name,
    mark,
    person,
    words,
    when,
    entries,
    onMenu,
    inert = false,
}: {
    node: DriveNode;
    name: ReactNode;
    mark: ReactNode;
    person: { name: string; seed: string } | null;
    words: string;
    when: string;
    /* Its menu; null for a share not opened yet. */
    entries: MenuEntry[][] | null;
    onMenu: (open: boolean) => void;
    /* Drawn from the device's copy, not yet the server's: nothing acts on it. */
    inert?: boolean;
}) {
    return (
        <li
            data-from-others={node.id}
            inert={inert}
            aria-busy={inert || undefined}
            className="grid min-h-14 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-x-3 border-b border-rule py-1 pr-3 pl-5 hover:bg-hover sm:pr-5 sm:pl-8 md:grid-cols-[2.25rem_minmax(0,1fr)_minmax(0,1fr)_7rem_auto] md:gap-x-4"
        >
            <FileMark node={node} size="list" />
            <span className="flex min-w-0 flex-col">
                <span className="flex min-w-0 items-center gap-1">
                    {name}
                    {mark}
                </span>
                <span className="truncate text-[13px] text-muted-foreground md:hidden">
                    {words} · {when}
                </span>
            </span>
            <span className="flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground max-md:hidden">
                {person && <PersonAvatar name={person.name} seed={person.seed} size={24} />}
                <span className="truncate" title={words}>
                    {words}
                </span>
            </span>
            <span className="text-right text-[13px] text-muted-foreground tabular-nums max-md:hidden">
                {when}
            </span>
            {entries ? (
                <NodeMoreMenu name={node.name} entries={entries} onOpenChange={onMenu} />
            ) : (
                <span className="size-9" />
            )}
        </li>
    );
}
