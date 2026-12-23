import type { DriveNode, ShareMount } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { NotificationsAsk } from '@/components/account/notifications-ask';
import { useDrive } from '@/components/drive/drive-shell';
import {
    CornerCheck,
    ROW_FOCUS,
    ROW_FOCUS_WITHIN,
    type Modifiers,
} from '@/components/drive/file-list';
import { FileMark } from '@/components/drive/file-mark';
import type { useListActions } from '@/components/drive/list-actions';
import { NodeContextMenu, NodeMoreMenu, type MenuEntry } from '@/components/drive/node-actions';
import { SectionTitle } from '@/components/drive/section-title';
import { UnverifiedMark, useSignerNames } from '@/components/drive/sharing/unverified-mark';
import { Preview } from '@/components/drive/viewers/preview';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Badge } from '@/components/ui/badge';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import {
    addedByOthers,
    driveKeys,
    familySpaceOf,
    formatAgo,
    groupOfSpace,
    sharedQueryOptions,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import { nodeTarget, type Added } from '@/lib/drive/everywhere';
import { familyQueryOptions } from '@/lib/families/families-shell';
import { useClosesWithShare } from '@/lib/drive/share-ended';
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

const keyOf = (node: DriveNode) => `${node.workspaceId}:${node.id}`;

/*
 * What From others lists, for the page to select along with its own rows: `nodes` are those that
 * may be acted on, never a share that didn't open or a row the server has yet to settle. `hidden`:
 * what the page has just trashed. `enabled`: off on a page without the section.
 */
export function useFromOthers(enabled: boolean, hidden: (node: DriveNode) => boolean) {
    const { userId } = useDrive();
    const shares = useQuery({ ...sharedQueryOptions, enabled });
    const catalogues = useCataloguesVersion();
    const added = useMemo(
        () =>
            enabled
                ? addedByOthers((node) => {
                      if (hidden(node)) return null;
                      const writer = nameWriter(node)?.id.toLowerCase() ?? null;
                      return writer === userId.toLowerCase() ? null : writer;
                  }, ROWS)
                : [],
        // The version stands in for the catalogues' contents, which it follows.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [enabled, hidden, catalogues, userId],
    );
    const mounts = enabled ? shares.data : undefined;
    const rows = useMemo(
        () =>
            [
                ...(mounts ?? []).map((share): Row => ({ at: share.createdAt, share })),
                ...added.map((entry): Row => ({ at: entry.at, added: entry })),
            ]
                .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
                .slice(0, ROWS),
        [mounts, added],
    );
    const nodes = useMemo(
        () =>
            rows.flatMap((row) =>
                'share' in row
                    ? row.share.error
                        ? []
                        : [row.share.node]
                    : row.added.settled
                      ? [row.added.node]
                      : [],
            ),
        [rows],
    );
    // Kept once a share has ended: what is open over it still has to say so.
    const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
    if (mounts?.some((share) => !seen.has(keyOf(share.node))))
        setSeen(new Set([...seen, ...mounts.map((share) => keyOf(share.node))]));
    const [previewing, setPreviewing] = useState<DriveNode | null>(null);
    return {
        rows,
        nodes,
        /* Something is shared with this account, listed here or not. */
        any: (mounts?.length ?? 0) > 0,
        /* The top of a share received. In a family folder open here, it is that folder's item. */
        isShare: (node: DriveNode) =>
            seen.has(keyOf(node)) && groupOfSpace(node.workspaceId) === null,
        isEditor: (node: DriveNode) =>
            mounts?.some((share) => share.role === 'editor' && keyOf(share.node) === keyOf(node)) ??
            false,
        /* The shared file open in the viewer over the page. */
        previewing,
        setPreviewing,
    };
}

/*
 * One list by date of two kinds of row, a share received and a family folder's item, selected and
 * acted on with the rest of the page (`list`: each by its own place, list-actions.tsx). Mounted
 * with no rows too: what was open when the last share ended still has to say so.
 */
export function FromOthers({
    others,
    list,
    now,
    onLayer,
    selected,
    focusShown,
    revealed,
    entriesFor,
    onSelect,
    onToggle,
    onOpen,
}: {
    others: ReturnType<typeof useFromOthers>;
    list: Pick<ReturnType<typeof useListActions>, 'about' | 'close' | 'download' | 'openInfo'>;
    now: number;
    /* Something of these rows is open over the page, whose own shortcuts then rest. */
    onLayer: (open: boolean) => void;
    selected: ReadonlySet<string>;
    focusShown: (id: string) => boolean;
    /* The empty check shows without a hover: a touch screen with a selection under way. */
    revealed: boolean;
    entriesFor: (node: DriveNode) => MenuEntry[][];
    onSelect: (id: string, event?: Modifiers) => void;
    onToggle: (id: string) => void;
    onOpen: (node: DriveNode) => void;
}) {
    const { userId, rootId } = useDrive();
    const queryClient = useQueryClient();
    const { rows, isShare, previewing, setPreviewing } = others;
    const shares = rows.flatMap((row) => ('share' in row ? [row.share] : []));
    const added = rows.flatMap((row) => ('added' in row ? [row.added.node] : []));
    const [menuOpen, setMenuOpen] = useState(false);

    /* The shares the open dialogs are about. */
    const about = list.about.filter(isShare);
    // Renamed or coloured from here: the shares are read again, as on the Shared page.
    const dialogOpen = about.length > 0;
    const dialogWasOpen = useRef(false);
    useEffect(() => {
        if (dialogWasOpen.current && !dialogOpen)
            void queryClient.invalidateQueries({ queryKey: driveKeys.shared });
        dialogWasOpen.current = dialogOpen;
    }, [dialogOpen, queryClient]);
    useClosesWithShare(previewing ? [previewing, ...about] : about, () => {
        setPreviewing(null);
        list.close();
    });
    const layer = menuOpen || previewing !== null;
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

    /* What a row shows of the page's selection. */
    const stateOf = (node: DriveNode) => ({
        selected: selected.has(node.id),
        focusShown: focusShown(node.id),
        revealed,
        onSelect: (event?: Modifiers) => onSelect(node.id, event),
        onToggle: () => onToggle(node.id),
        onOpen: () => onOpen(node),
        onMenu: setMenuOpen,
    });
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
            <Link to="/app/drive/f/$folderId" params={{ folderId: node.id }} {...NAME_LINK}>
                {node.name}
            </Link>
        ) : (
            <button
                type="button"
                data-row-name
                className={cn('cursor-pointer text-left', NAME, 'outline-none')}
                // It has no page of its own for another tab, so with a modifier it selects.
                onClick={(event) =>
                    event.metaKey || event.ctrlKey || event.shiftKey
                        ? onSelect(node.id, event)
                        : onOpen(node)
                }
                onDoubleClick={(event) => event.stopPropagation()}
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
                entries={opened ? entriesFor(node) : null}
                {...stateOf(node)}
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
                    <Link {...(target ?? { to: '/app/family/folders' })} {...NAME_LINK}>
                        {node.name}
                    </Link>
                }
                mark={<UnverifiedMark node={node} variant="icon" />}
                person={who ? { name: who, seed: writer.id } : null}
                words={who ? `${firstName(who)} added it to ${place}` : `Added to ${place}`}
                when={capital(formatAgo(at, now))}
                entries={entriesFor(node)}
                inert={!settled}
                {...stateOf(node)}
            />
        );
    };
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
            <ul aria-labelledby="from-others" className="flex flex-col border-t border-rule">
                {rows.map((row) => ('share' in row ? sharedRow(row.share) : addedRow(row.added)))}
            </ul>
            <Preview
                files={shares.flatMap((share) =>
                    share.node.kind === 'file' && !share.error ? [share.node] : [],
                )}
                current={previewing}
                onChange={setPreviewing}
                onDownload={(node) => list.download([node])}
                onInfo={list.openInfo}
            />
            {others.any && <NotificationsAsk key={userId} userId={userId} />}
        </section>
    );
}

const NAME = 'block truncate text-[14px] font-medium hover:underline md:text-[15px]';
/* A name that is a link: its row draws the outline while it has the keys, as a list's row does. */
const NAME_LINK = {
    className: cn(NAME, 'outline-none'),
    draggable: false,
    'data-row-name': '',
    // The first click has opened it.
    onDoubleClick: (event: MouseEvent) => event.stopPropagation(),
} as const;

function OtherRow({
    node,
    name,
    mark,
    person,
    words,
    when,
    entries,
    inert = false,
    selected,
    focusShown,
    revealed,
    onSelect,
    onToggle,
    onOpen,
    onMenu,
}: {
    node: DriveNode;
    name: ReactNode;
    mark: ReactNode;
    person: { name: string; seed: string } | null;
    words: string;
    when: string;
    /* Its menu; null for a share not opened yet, which nothing selects or acts on. */
    entries: MenuEntry[][] | null;
    /* Drawn from the device's copy, not yet the server's: nothing acts on it. */
    inert?: boolean;
    selected: boolean;
    focusShown: boolean;
    revealed: boolean;
    onSelect: (event?: Modifiers) => void;
    onToggle: () => void;
    onOpen: () => void;
    onMenu: (open: boolean) => void;
}) {
    const fileMark = <FileMark node={node} size="list" />;
    return (
        <ContextMenu disabled={!entries} onOpenChange={onMenu}>
            <ContextMenuTrigger
                render={
                    <li
                        data-from-others={node.id}
                        data-node-id={entries ? node.id : undefined}
                        data-selected={(entries && selected) || undefined}
                        inert={inert}
                        aria-busy={inert || undefined}
                    />
                }
                onDoubleClick={entries ? onOpen : undefined}
                onContextMenu={(event) => {
                    if (!entries) return;
                    event.stopPropagation();
                    if (!selected) onSelect();
                }}
                className={cn(
                    'group/row grid min-h-14 cursor-default grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-x-3 border-b border-rule py-1 pr-3 pl-5 select-none sm:pr-5 sm:pl-8 md:grid-cols-[2.25rem_minmax(0,1fr)_minmax(0,1fr)_7rem_auto] md:gap-x-4',
                    ROW_FOCUS_WITHIN,
                    entries && selected ? 'bg-accent' : 'hover:bg-hover',
                    focusShown && ROW_FOCUS,
                )}
            >
                {entries ? (
                    <button
                        type="button"
                        tabIndex={-1}
                        data-row-thumb
                        className="relative size-9 cursor-default outline-none"
                        onClick={onSelect}
                    >
                        {fileMark}
                        <CornerCheck
                            name={node.name}
                            checked={selected}
                            revealed={revealed}
                            onToggle={onToggle}
                            className="-right-0.5 -bottom-0.5 size-4 ring-2 ring-panel"
                            iconClassName="size-2.5"
                        />
                    </button>
                ) : (
                    fileMark
                )}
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
            </ContextMenuTrigger>
            {entries && <NodeContextMenu entries={entries} />}
        </ContextMenu>
    );
}
