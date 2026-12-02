import { PlusIcon } from 'lucide-react';
import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type PointerEvent as ReactPointerEvent,
    type ReactNode,
    type RefObject,
} from 'react';
import type { DataGridHandle } from 'react-data-grid';
import { cn } from '@/lib/utils';
import { boundaryAt, boundaryStart, dropPlace, edgeScroll } from '@/lib/editor/table-place';

/*
 * What the Table tab's row numbers and column letters do under a pointer (docs/editing-design.md, "As
 * built: tables"): a + on the line between two of them adds a row or a column there, and one dragged
 * goes where its line shows. All of it is drawn over the grid, so nothing in the grid moves, and
 * worked out from the grid's own layout (its scroll, its columns' widths) at each event. The menus do
 * the same for a keyboard and for touch, where nothing hovers (table-grid.tsx).
 */

export type Axis = 'row' | 'column';

/* A row's height, and the header's, in pixels. */
export const ROW_HEIGHT = 32;

/* The +, and how near a line the pointer brings it up. */
const PLUS = 18;
const NEAR = 11;
/* How far a mouse moves before a press is a drag, and a finger before it is scrolling. */
const SLOP = 4;
const TOUCH_SLOP = 10;
/* How long a finger rests on a row number or a column letter before it drags it, in milliseconds. */
const HOLD = 400;

/*
 * The grid as it is laid out now, in pixels of the box drawn over it. Per axis: where each row or
 * column ends from `origin` (the first one's start, scrolled), the stretch of the box they show in
 * (`from` to `to`: past the header, past the row numbers), and what a line of theirs runs across.
 */
export function layoutOf(grid: HTMLElement, rows: number) {
    const [gutter = 0, ...widths] = getComputedStyle(grid)
        .gridTemplateColumns.split(' ')
        .map(parseFloat);
    let width = 0;
    const columnEnds = widths.map((track) => (width += track));
    const { clientLeft: left, clientTop: top } = grid;
    const [right, bottom] = [left + grid.clientWidth, top + grid.clientHeight];
    const [header, numbers] = [top + ROW_HEIGHT, left + gutter];
    const [firstRow, firstColumn] = [header - grid.scrollTop, numbers - grid.scrollLeft];
    return {
        row: {
            ends: { length: rows, at: (row: number) => (row + 1) * ROW_HEIGHT },
            origin: firstRow,
            from: header,
            to: bottom,
            across: [left, Math.min(right, firstColumn + width)] as const,
        },
        column: {
            ends: columnEnds,
            origin: firstColumn,
            from: numbers,
            to: right,
            across: [top, Math.min(bottom, firstRow + rows * ROW_HEIGHT)] as const,
        },
    };
}

/* A row number or column letter's place in the table, from its button (table-grid.tsx). */
export const handleProps = (axis: Axis, index: number) => ({
    'data-table-handle': axis,
    'data-index': index,
});
const handleOf = (target: EventTarget) => {
    const handle =
        target instanceof Element ? target.closest<HTMLElement>('[data-table-handle]') : null;
    return (
        handle && {
            handle,
            axis: handle.dataset.tableHandle as Axis,
            index: Number(handle.dataset.index),
        }
    );
};

/* What is drawn over the grid: a line where a row or column would go, the +, the one being dragged. */
type Shown = {
    axis: Axis;
    /* The boundary the + adds at, or null while dragging. */
    insert: number | null;
    /* Where the line is along the axis, what it runs across, and whether it is drawn. */
    line: number | null;
    across: readonly [number, number];
    plus: number | null;
    /* The row or column being dragged, what of it shows. */
    band: readonly [number, number] | null;
};

type Drag = { axis: Axis; from: number; x: number; y: number; to: number | null };

export function TableHandles({
    grid,
    rows,
    disabled,
    version,
    words,
    onInsert,
    onMove,
    onMenu,
    children,
}: {
    grid: RefObject<DataGridHandle | null>;
    rows: number;
    /* Nothing is changed: no +, no drag, no menu. */
    disabled: boolean;
    /* The table drawn: a drag over one that changed is dropped. */
    version: unknown;
    words: Record<Axis, string>;
    onInsert: (axis: Axis, at: number) => void;
    onMove: (axis: Axis, from: number, to: number) => void;
    onMenu: (axis: Axis, index: number, handle: HTMLElement) => void;
    children: ReactNode;
}) {
    const box = useRef<HTMLDivElement>(null);
    const [shown, setShown] = useState<Shown | null>(null);
    const drag = useRef<Drag | null>(null);
    /* Ends the press or drag under way, changing nothing. */
    const stop = useRef<(() => void) | null>(null);
    /* The click that ends a drag opens no menu. */
    const dragged = useRef(false);
    /* The mouse where it last was over the grid: the + follows its line when the grid scrolls under it. */
    const pointer = useRef<{ x: number; y: number; target: EventTarget } | null>(null);

    /* The line of a boundary, or null when it is scrolled out of sight (under the row numbers, the header). */
    const lineAt = (axis: Axis, boundary: number) => {
        const element = grid.current?.element;
        if (!element) return null;
        const part = layoutOf(element, rows)[axis];
        const at = part.origin + boundaryStart(part.ends, boundary);
        return at < part.from - 0.5 || at > part.to + 0.5 ? null : { at, part };
    };

    const hover = () => {
        const element = grid.current?.element;
        const at = pointer.current;
        if (!element || !at || disabled || drag.current) return setShown(null);
        const layout = layoutOf(element, rows);
        const bounds = element.getBoundingClientRect();
        const [x, y] = [at.x - bounds.left, at.y - bounds.top];
        // In the letters a column's line, in the numbers a row's; in the corner, the one it is near.
        const { row, column } = layout;
        let near: Axis | null = null;
        if (x >= column.from) near = y < row.from ? 'column' : null;
        else if (y >= row.from - NEAR) near = 'row';
        else if (x >= column.from - NEAR) near = 'column';
        if (!near) return setShown(null);
        const { ends, origin } = layout[near];
        const along = near === 'row' ? y : x;
        const boundary = boundaryAt(ends, along - origin);
        const line = lineAt(near, boundary);
        if (!line || Math.abs(line.at - along) > NEAR) return setShown(null);
        // On the resize handle, under the +, no line is drawn: a press there changes the width.
        const resizing =
            y > PLUS &&
            at.target instanceof Element &&
            at.target.closest('.rdg-resize-handle') !== null;
        setShown({
            axis: near,
            insert: boundary,
            line: resizing ? null : line.at,
            across: line.part.across,
            plus: Math.min(line.at, line.part.to - PLUS / 2),
            band: null,
        });
    };

    /* Where the drag under way is, and where it would drop now. */
    const follow = () => {
        const element = grid.current?.element;
        const now = drag.current;
        if (!element || !now) return;
        const bounds = element.getBoundingClientRect();
        const part = layoutOf(element, rows)[now.axis];
        const along = now.axis === 'row' ? now.y - bounds.top : now.x - bounds.left;
        const boundary = boundaryAt(
            part.ends,
            Math.min(part.to, Math.max(part.from, along)) - part.origin,
        );
        now.to = dropPlace(now.from, boundary);
        const start = Math.max(part.from, part.origin + boundaryStart(part.ends, now.from));
        const end = Math.min(part.to, part.origin + boundaryStart(part.ends, now.from + 1));
        setShown({
            axis: now.axis,
            insert: null,
            line: now.to === null ? null : (lineAt(now.axis, boundary)?.at ?? null),
            across: part.across,
            plus: null,
            band: end > start ? [start, end] : null,
        });
    };

    // A finger dragging scrolls nothing: refused before the browser starts a scroll of its own.
    const held = useCallback((event: TouchEvent) => {
        if (drag.current && event.cancelable) event.preventDefault();
    }, []);
    useEffect(() => {
        const element = box.current;
        element?.addEventListener('touchmove', held, { passive: false });
        return () => element?.removeEventListener('touchmove', held);
    }, [held]);
    /* A press on a row number or a column letter: a click (its menu), or a drag once it has moved. */
    const press = (event: ReactPointerEvent) => {
        dragged.current = false;
        const on = handleOf(event.target);
        if (disabled || !on || !event.isPrimary || event.button !== 0 || event.ctrlKey) return;
        stop.current?.();
        const touch = event.pointerType === 'touch';
        const { pointerId, clientX, clientY } = event;
        const { axis, index } = on;
        const ending = new AbortController();
        let hold = 0;
        let frame = 0;
        const end = () => {
            ending.abort();
            clearTimeout(hold);
            cancelAnimationFrame(frame);
            stop.current = null;
            if (drag.current) setShown(null);
            drag.current = null;
        };
        stop.current = end;
        const scroll = () => {
            const element = grid.current?.element;
            const now = drag.current;
            if (element && now) {
                const bounds = element.getBoundingClientRect();
                const part = layoutOf(element, rows)[now.axis];
                if (now.axis === 'row')
                    element.scrollTop += edgeScroll(now.y - bounds.top, part.from, part.to);
                else element.scrollLeft += edgeScroll(now.x - bounds.left, part.from, part.to);
            }
            frame = requestAnimationFrame(scroll);
        };
        const begin = (x: number, y: number) => {
            drag.current = { axis, from: index, x, y, to: null };
            dragged.current = true;
            // The pointer stays the drag's wherever it goes, out of the window too.
            box.current?.setPointerCapture(pointerId);
            follow();
            frame = requestAnimationFrame(scroll);
        };
        const { signal } = ending;
        if (touch) {
            hold = window.setTimeout(() => begin(clientX, clientY), HOLD);
            // On the number itself too: scrolled far enough the grid lets go of its row, and the finger's
            // touches still go to it, with no way up to the box.
            event.target.addEventListener('touchmove', held as EventListener, {
                passive: false,
                signal,
            });
        }
        window.addEventListener(
            'pointermove',
            (move) => {
                if (move.pointerId !== pointerId) return;
                // Let go where no pointerup came from: no press is under way any more.
                if (!touch && move.buttons === 0) return end();
                if (drag.current) {
                    Object.assign(drag.current, { x: move.clientX, y: move.clientY });
                    return follow();
                }
                const far = Math.hypot(move.clientX - clientX, move.clientY - clientY);
                // A finger that moves before it has rested is scrolling the grid.
                if (touch && far > TOUCH_SLOP) end();
                else if (!touch && far > SLOP) begin(move.clientX, move.clientY);
            },
            { signal },
        );
        window.addEventListener(
            'pointerup',
            (up) => {
                if (up.pointerId !== pointerId) return;
                // Where it was let go, over the grid as it is scrolled now: the last move or scroll told may be behind.
                if (drag.current) Object.assign(drag.current, { x: up.clientX, y: up.clientY });
                follow();
                const now = drag.current;
                end();
                if (now && now.to !== null) onMove(now.axis, now.from, now.to);
            },
            { signal },
        );
        // Dropped only by the release itself: a gesture the system takes over, a capture lost without one
        // (the drag's, on the box; a number's own ends as the box takes it) and another window all drop nothing.
        const lost = (event: PointerEvent) => {
            if (event.pointerId === pointerId) end();
        };
        window.addEventListener('pointercancel', lost, { signal });
        box.current?.addEventListener(
            'lostpointercapture',
            (event) => {
                if (event.target === event.currentTarget) lost(event);
            },
            { signal },
        );
        window.addEventListener('blur', end, { signal });
        // Escape drops nothing, and is the drag's alone: the dialog under it stays.
        window.addEventListener(
            'keydown',
            (key) => {
                if (!drag.current) return;
                key.preventDefault();
                key.stopImmediatePropagation();
                if (key.key === 'Escape') end();
            },
            { signal, capture: true },
        );
    };

    // The table changed under a drag: nothing is dropped into it. A press alone goes on: the cell being
    // typed into was kept by it.
    useEffect(
        () => () => {
            if (drag.current) stop.current?.();
            setShown(null);
        },
        [version],
    );
    useEffect(() => () => stop.current?.(), [disabled]);

    const vertical = shown?.axis === 'column';
    return (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- the pointer's alone: each row number and column letter is a button with the same menu
        <div
            ref={box}
            className={cn(
                'relative min-h-0 flex-1',
                shown?.insert === null && 'cursor-grabbing select-none',
            )}
            onPointerDown={press}
            onPointerMove={(event) => {
                if (event.pointerType === 'touch' || drag.current) return;
                // A button held is a resize or a selection, never an insert.
                pointer.current = event.buttons
                    ? null
                    : { x: event.clientX, y: event.clientY, target: event.target };
                hover();
            }}
            onPointerLeave={() => {
                pointer.current = null;
                if (!drag.current) setShown(null);
            }}
            onScrollCapture={() => (drag.current ? follow() : pointer.current && hover())}
            onContextMenuCapture={(event) => {
                // A finger held down to drag asks for no menu.
                if (!drag.current) return;
                event.preventDefault();
                event.stopPropagation();
            }}
            onClick={(event) => {
                const on = handleOf(event.target);
                if (!disabled && on && !dragged.current) onMenu(on.axis, on.index, on.handle);
                dragged.current = false;
            }}
        >
            {children}
            {shown && (
                <div className="pointer-events-none absolute inset-0" data-table-marks>
                    {shown.band && (
                        <div
                            data-table-dragged
                            className="absolute bg-primary/12 outline -outline-offset-1 outline-primary/40 hc:outline-primary"
                            style={rect(vertical, shown.band, shown.across)}
                        />
                    )}
                    {shown.line !== null && (
                        <div
                            data-table-line
                            className="absolute rounded-full bg-primary"
                            style={rect(vertical, [shown.line - 1, shown.line + 1], shown.across)}
                        />
                    )}
                    {shown.plus !== null && (
                        <button
                            type="button"
                            // The pointer's alone: a keyboard and a screen reader have the menus.
                            tabIndex={-1}
                            aria-label={words[shown.axis]}
                            className="pointer-events-auto absolute flex items-center justify-center rounded-full border border-field bg-card text-foreground shadow-sm hover:border-primary hover:text-primary"
                            style={{
                                width: PLUS,
                                height: PLUS,
                                [vertical ? 'left' : 'top']: shown.plus - PLUS / 2,
                                [vertical ? 'top' : 'left']: 2,
                            }}
                            // The grid keeps the keyboard, which goes on to what is added.
                            onMouseDown={(event) => event.preventDefault()}
                            // Over the grid and not in it: a wheel on it scrolls the grid all the same.
                            onWheel={(event) => {
                                const step = event.deltaMode === 0 ? 1 : ROW_HEIGHT;
                                grid.current?.element?.scrollBy(
                                    event.deltaX * step,
                                    event.deltaY * step,
                                );
                            }}
                            onClick={(event) => {
                                event.stopPropagation();
                                const at = shown.insert;
                                setShown(null);
                                if (at !== null) onInsert(shown.axis, at);
                            }}
                        >
                            <PlusIcon aria-hidden="true" className="size-3" strokeWidth={2.5} />
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}

/* A stretch along an axis and what it runs across, as a box's style. */
function rect(
    vertical: boolean,
    [start, end]: readonly [number, number],
    [from, to]: readonly [number, number],
) {
    return vertical
        ? { left: start, width: end - start, top: from, height: to - from }
        : { top: start, height: end - start, left: from, width: to - from };
}
