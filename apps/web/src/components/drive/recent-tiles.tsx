import type { DriveNode, RecentNode } from '@hushos/drive/client';
import { cn } from 'cn';
import type { MouseEvent, ReactNode } from 'react';
import {
    CornerCheck,
    TILE_FOCUS,
    TILE_FOCUS_WITHIN,
    useQuiet,
    type Modifiers,
} from '@/components/drive/file-list';
import { useHoldFirstPaint } from '@/components/drive/first-paint';
import { FrozenLine, useFrozen } from '@/components/drive/frozen-line';
import { NodeContextMenu, type MenuEntry } from '@/components/drive/node-actions';
import { NodeFace } from '@/components/drive/node-face';
import { RestoredLine, useRestoredLine } from '@/components/drive/restored-line';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { formatAgo } from '@/lib/drive/drive';
import { isPendingRow, markPendingShown } from '@/lib/drive/pending-rows';

/*
 * Home's Recent: what changed last as one row of pictures, as many as fit side by side (two rows
 * where only two or three do). A tile behaves as a tile of a folder's grid does.
 */

/* How many tiles stand side by side in a list `rem` wide, and how many Home shows. */
export function tileLayout(rem: number | null) {
    if (rem === null || rem >= 60) return { columns: 5, shown: 5 };
    if (rem >= 47) return { columns: 4, shown: 4 };
    return rem >= 35 ? { columns: 3, shown: 6 } : { columns: 2, shown: 4 };
}
export const MOST_TILES = 6;

/* 12px from the edge on a phone and 24px from there: a tile's 8px of tint hangs out, its picture on the page's gutter. */
const GRID = 'grid gap-x-1 gap-y-2 px-3 pb-6 sm:gap-x-1.5 sm:px-6';
const columnsOf = (columns: number) => ({
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
});

/*
 * When a tile's item changed, in words. "Added" while its last change is its arrival: an upload
 * is finished a moment after it is made.
 */
const ARRIVAL_MS = 2 * 60_000;
export function whenWords(node: Pick<RecentNode, 'createdAt' | 'recentAt'>, now: number) {
    const arrived = Date.parse(node.recentAt) - Date.parse(node.createdAt) < ARRIVAL_MS;
    return `${arrived ? 'Added' : 'Changed'} ${formatAgo(node.recentAt, now)}`;
}

export function RecentTiles({
    rows,
    columns,
    now,
    selected,
    focusShown,
    revealed,
    unsettled,
    isEntering,
    entriesFor,
    name,
    onSelect,
    onToggle,
    onOpen,
    onMenu,
}: {
    rows: RecentNode[];
    columns: number;
    now: number;
    selected: ReadonlySet<string>;
    focusShown: (id: string) => boolean;
    /* The empty check shows without a hover: a touch screen with a selection under way. */
    revealed: boolean;
    /* Drawn, not yet the server's: nothing acts on them. */
    unsettled: ReadonlySet<string>;
    /* Arriving in the row now (lib/drive/entrance.ts). */
    isEntering: (id: string) => boolean;
    entriesFor: (node: DriveNode) => MenuEntry[][];
    name: (node: DriveNode) => ReactNode;
    onSelect: (id: string, event?: Modifiers) => void;
    onToggle: (id: string) => void;
    onOpen: (node: DriveNode) => void;
    /* A tile's right-click menu is open: the page's own shortcuts rest. */
    onMenu: (open: boolean) => void;
}) {
    return (
        <ul aria-label="Recent" className={GRID} style={columnsOf(columns)}>
            {rows.map((node) => {
                const pending = isPendingRow(node.id);
                const inert = unsettled.has(node.id);
                const isSelected = selected.has(node.id);
                return (
                    <ContextMenu key={node.id} onOpenChange={onMenu}>
                        <ContextMenuTrigger
                            render={
                                <li
                                    inert={inert}
                                    aria-busy={inert || undefined}
                                    ref={pending ? markPendingShown : undefined}
                                    // A pending tile is no node yet (lib/drive/pending-rows.ts).
                                    data-node-id={pending ? undefined : node.id}
                                    data-pending-row={pending ? node.id : undefined}
                                    data-selected={isSelected || undefined}
                                    data-reveal={isEntering(node.id) ? '' : undefined}
                                />
                            }
                            onContextMenu={(event) => {
                                event.stopPropagation();
                                if (!isSelected) onSelect(node.id);
                            }}
                            className={cn(
                                'group/row relative flex min-w-0 cursor-default flex-col rounded-xl p-2 select-none',
                                TILE_FOCUS_WITHIN,
                                isSelected
                                    ? 'bg-accent ring-2 ring-primary ring-inset'
                                    : 'hover:bg-hover',
                                focusShown(node.id) && TILE_FOCUS,
                            )}
                        >
                            <Tile
                                node={node}
                                now={now}
                                pending={pending}
                                selected={isSelected}
                                name={name(node)}
                                onSelect={(event) => onSelect(node.id, event)}
                                onOpen={() => onOpen(node)}
                            />
                            <CornerCheck
                                name={node.name}
                                checked={isSelected}
                                revealed={revealed}
                                onToggle={() => onToggle(node.id)}
                                className="top-3.5 left-3.5 size-5 shadow-md"
                                iconClassName="size-3"
                            />
                            <UnverifiedMark
                                node={node}
                                variant="icon"
                                className="absolute top-3.5 right-3.5 bg-card shadow-md hover:bg-card"
                            />
                        </ContextMenuTrigger>
                        <NodeContextMenu entries={entriesFor(node)} />
                    </ContextMenu>
                );
            })}
        </ul>
    );
}

function Tile({
    node,
    now,
    pending,
    selected,
    name,
    onSelect,
    onOpen,
}: {
    node: RecentNode;
    now: number;
    pending: boolean;
    selected: boolean;
    name: ReactNode;
    onSelect: (event: MouseEvent) => void;
    onOpen: () => void;
}) {
    const { restored, id: restoredId } = useRestoredLine(node);
    const frozen = useFrozen(node);
    const lineId = frozen ? `frozen-${node.id}` : restoredId;
    return (
        <button
            type="button"
            aria-label={node.name}
            aria-describedby={lineId}
            aria-pressed={selected}
            data-row-name
            className="flex w-full min-w-0 cursor-default flex-col gap-2 text-left outline-none"
            onClick={onSelect}
            onDoubleClick={onOpen}
        >
            <span
                data-tile-face
                className="relative flex aspect-[1.55] w-full items-center justify-center overflow-hidden rounded-lg bg-muted"
            >
                <NodeFace node={node} />
            </span>
            <span className="flex w-full min-w-0 flex-col gap-0.5">
                <span className="truncate text-sm font-semibold">{name}</span>
                {frozen ? (
                    <FrozenLine id={lineId} />
                ) : restored ? (
                    <RestoredLine restored={restored} id={restoredId} short />
                ) : (
                    <span className="truncate text-[13px] text-muted-foreground tabular-nums">
                        {pending ? 'Adding' : whenWords(node, now)}
                    </span>
                )}
            </span>
        </button>
    );
}

/* Placeholder tiles, shaped like the ones that replace them; they hold the first paint as SkeletonRows does. */
export function SkeletonTiles({ columns, shown }: { columns: number; shown: number }) {
    useHoldFirstPaint();
    const quiet = useQuiet();
    return (
        <output aria-label="Loading" className={GRID} style={{ ...columnsOf(columns), ...quiet }}>
            {Array.from({ length: shown }, (_, index) => (
                <span key={index} className="flex flex-col gap-2 p-2">
                    <span className="aspect-[1.55] w-full animate-pulse rounded-lg bg-muted" />
                    <span className="mt-1 h-3 w-3/5 animate-pulse rounded-full bg-muted" />
                    <span className="mt-1 mb-0.5 h-3 w-2/5 animate-pulse rounded-full bg-muted" />
                </span>
            ))}
        </output>
    );
}
