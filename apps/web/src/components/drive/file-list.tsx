import { ArrowDownIcon, ArrowUpIcon, CheckIcon, XIcon, type LucideIcon } from 'lucide-react';
import { cn } from 'cn';
import {
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type ComponentProps,
    type ComponentType,
    type CSSProperties,
    type ReactNode,
    type MouseEvent,
    type RefObject,
} from 'react';
import type { DriveNode } from '@hushos/drive/client';
import { FirstPaintContext, useHoldFirstPaint } from '@/components/drive/first-paint';
import { FrozenLine, useFrozen } from '@/components/drive/frozen-line';
import { onEachPress, useRangeDrag } from '@/components/drive/range-drag';
import { LineWithTags, RestoredLine, useRestoredLine } from '@/components/drive/restored-line';
import { SentLine } from '@/components/drive/sent-line';
import { sentOf } from '@/lib/drive/sent-by';
import type { LookedAt } from '@/lib/trust/looked-at';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/*
 * What Files and Trash share: how a list is selected, the thumbnail that carries
 * the selection, the floating bar that acts on it, and the list's empty and
 * loading states. Both pages read and behave the same, so learning one is
 * learning the other.
 */

/* Whether the primary pointer is a finger: taps then toggle selection instead of replacing it. */
export function useCoarsePointer() {
    return useSyncExternalStore(
        (onChange) => {
            const query = window.matchMedia('(pointer: coarse)');
            query.addEventListener('change', onChange);
            return () => query.removeEventListener('change', onChange);
        },
        () => window.matchMedia('(pointer: coarse)').matches,
        () => false,
    );
}

export type Modifiers = { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean };
/* A box on the screen, as getBoundingClientRect measures. */
export type Box = { left: number; top: number; right: number; bottom: number };
/* The items a box touches, by a list that draws only some of them (virtual-list.tsx). */
export type ItemsIn = (box: Box) => readonly string[];
/* One row of an item: Home draws an item in both its lists twice, and `nth` says which row (0 first). */
type Place = { id: string; nth: number };
const placeIn = (ids: readonly string[], place: Place) => {
    const first = ids.indexOf(place.id);
    const second = place.nth > 0 ? ids.indexOf(place.id, first + 1) : -1;
    return second === -1 ? first : second;
};

const rowsOf = (root: HTMLElement, id: string) =>
    root.querySelectorAll<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
const placeOf = (root: HTMLElement, row: HTMLElement): Place => {
    const id = row.dataset.nodeId!;
    return { id, nth: Math.max(0, [...rowsOf(root, id)].indexOf(row)) };
};

/* Presses that start on these belong to the control under them, never to the list. */
const OWN_PRESS =
    'button, a, input, summary, [data-crumb-drag], [role=menu], [role=dialog], [data-selection-bar], [data-details], section[aria-label=Transfers]';

/*
 * Desktop selection over items marked `data-node-id` inside `root`: a click picks one,
 * Mod-click adds or removes, Shift-click stretches from where the last pick began,
 * a drag draws a box and picks what it touches, unless it began on a control or on a
 * row that drags to move (My files'), a click on empty space lets go. A drag that begins on
 * an item's check picks every item up to the pointer, beside what was selected. On a touch
 * screen every tap adds or removes, as there is no modifier to hold. Arrows move the
 * one picked item; with Shift they stretch. A list that draws only the items near the
 * screen says which a box touches (`itemsIn`); otherwise they are read from the page.
 * `ids` is every row in the order it stands: an item drawn twice is in it twice, selected
 * as one, while a range and the arrows go by the row that was clicked.
 */
export function useListSelection(
    ids: string[],
    root: RefObject<HTMLElement | null>,
    itemsIn?: RefObject<ItemsIn | null>,
    /* Every row in the order drawn, with those that can't be picked yet (an upload on its way). */
    drawnIds: readonly string[] = ids,
) {
    const coarse = useCoarsePointer();
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [anchor, setAnchor] = useState<Place | null>(null);
    const [focused, setFocused] = useState<Place | null>(null);
    /* Whether the arrows put the focus where it is, rather than a click. */
    const [keyed, setKeyed] = useState(false);
    /*
     * Whether a box is being drawn, and its element (MarqueeBox), placed directly: the page
     * renders as the selection changes, not at every move of the pointer.
     */
    const [marquee, setMarquee] = useState(false);
    const marqueeRef = useRef<HTMLDivElement>(null);
    /* The row the arrows just moved to, to scroll to (and focus) once it is drawn. */
    const reveal = useRef<(Place & { takeKeys: boolean }) | null>(null);
    /*
     * The row holding the page's real keyboard focus (its name, its thumbnail, its ⋯ button),
     * whatever the selection says: a long list keeps it drawn, so a scroll never takes the
     * focused element out of the page. Null once the focus leaves the list's rows.
     */
    const [holding, setHolding] = useState<string | null>(null);

    function select(id: string, event?: Modifiers, nth = 0) {
        const toggle = coarse || Boolean(event?.metaKey || event?.ctrlKey);
        setFocused({ id, nth });
        setKeyed(false);
        if (event?.shiftKey && anchor !== null) {
            const from = placeIn(ids, anchor);
            const to = placeIn(ids, { id, nth });
            if (from !== -1 && to !== -1) {
                const [start, end] = from < to ? [from, to] : [to, from];
                setSelected(new Set(ids.slice(start, end + 1)));
                return;
            }
        }
        setAnchor({ id, nth });
        if (toggle)
            setSelected((current) => {
                const next = new Set(current);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
            });
        else setSelected(new Set([id]));
    }
    /* The corner badge's toggle: always adds or removes, whatever the pointer or modifier. */
    function toggle(id: string, nth = 0) {
        setFocused({ id, nth });
        setKeyed(false);
        setAnchor({ id, nth });
        setSelected((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }
    function clear() {
        setSelected(new Set());
        setFocused(null);
    }
    function selectAll() {
        setSelected(new Set(ids));
    }
    function moveFocus(delta: number, extend = false) {
        if (!ids.length) return;
        const index = focused ? placeIn(ids, focused) : -1;
        const at = Math.min(ids.length - 1, Math.max(0, index + delta));
        const next = { id: ids[at]!, nth: ids.indexOf(ids[at]!) === at ? 0 : 1 };
        select(next.id, extend ? { shiftKey: true } : undefined, next.nth);
        setKeyed(true);
        // The keys are on a row's name (Tab) or its thumbnail (a click, in Chromium): they move
        // along with the arrows to the next row's name, so one row has focus and Enter acts there.
        const takeKeys = Boolean(
            document.activeElement?.closest('[data-row-name], [data-row-thumb]') &&
            root.current?.contains(document.activeElement),
        );
        // A long list draws only what is near the screen, so the next row may not be drawn
        // yet: it is once the focus is on it (the list keeps the focused row), and is
        // scrolled to after that render.
        reveal.current = { ...next, takeKeys };
    }
    useLayoutEffect(() => {
        const pending = reveal.current;
        if (!pending) return;
        reveal.current = null;
        const item = root.current && rowsOf(root.current, pending.id)[pending.nth];
        item?.scrollIntoView({ block: 'nearest' });
        if (pending.takeKeys)
            item?.querySelector<HTMLElement>('[data-row-name]')?.focus({ preventScroll: true });
    });
    /*
     * Whether an item wears the focus outline: always once the arrows moved there, as the
     * tint alone says selected, not here; after a click only on an item the click left
     * unselected, so a plain click shows the tint and nothing more.
     */
    function focusShown(id: string, nth = 0) {
        return focused?.id === id && focused.nth === nth && (keyed || !selected.has(id));
    }

    /*
     * The list's focus follows the keys' real focus: Tab onto a row's name makes that row the
     * one the arrows move from, and the outline is then the name's own, not the arrows'.
     * WebKit focuses no button on a click, so there `keyed` alone marks the row.
     */
    useEffect(() => {
        const rowOf = (target: EventTarget | null) => {
            const row =
                target instanceof Element ? target.closest<HTMLElement>('[data-node-id]') : null;
            return row && root.current?.contains(row) ? (row.dataset.nodeId ?? null) : null;
        };
        const follow = (event: FocusEvent) => {
            const name =
                event.target instanceof Element ? event.target.closest('[data-row-name]') : null;
            const row =
                name && root.current?.contains(name)
                    ? name.closest<HTMLElement>('[data-node-id]')
                    : null;
            if (row) setFocused(placeOf(root.current!, row));
            setKeyed(false);
            const holder = rowOf(event.target);
            if (holder) setHolding(holder);
        };
        // Focus leaving the rows (for anything but another row, which focusin records) lets go,
        // but not the window losing focus: back in it, the keys are on the same row.
        const leave = (event: FocusEvent) => {
            if (!document.hasFocus()) return;
            if (rowOf(event.target) && !rowOf(event.relatedTarget)) setHolding(null);
        };
        document.addEventListener('focusin', follow);
        document.addEventListener('focusout', leave);
        return () => {
            document.removeEventListener('focusin', follow);
            document.removeEventListener('focusout', leave);
        };
    }, [root]);

    /* What may be picked as it is now: a row drawn but not in `ids` (Home's, not yet settled) is not. */
    const selectable = useMemo(() => new Set(ids), [ids]);
    const drawnAt = useMemo(() => new Map(drawnIds.map((id, at) => [id, at])), [drawnIds]);

    /*
     * The items from the check pressed up to the pointer, beside what was selected then, going back
     * with it. The places are the rows', as an item drawn twice has two.
     */
    const range = useRef<{ from: Place; base: Set<string> } | null>(null);
    useRangeDrag(root, {
        checks: '[data-node-id] input[type=checkbox]',
        itemAt: (x, y) => {
            // A list scrolled far at once hasn't drawn what is under the pointer yet: it says.
            const [under] = itemsIn?.current?.({ left: x, top: y, right: x, bottom: y }) ?? [];
            let place: Place | null = under === undefined ? null : { id: under, nth: 0 };
            let least = Infinity;
            for (const row of under === undefined && root.current
                ? root.current.querySelectorAll<HTMLElement>('[data-node-id], [data-pending-row]')
                : []) {
                const id = row.dataset.nodeId ?? row.dataset.pendingRow!;
                if (!drawnAt.has(id)) continue;
                const { left, right, top, bottom } = row.getBoundingClientRect();
                const away = Math.hypot(
                    Math.max(left - x, 0, x - right),
                    Math.max(top - y, 0, y - bottom),
                );
                if (away >= least) continue;
                least = away;
                place = row.dataset.nodeId ? placeOf(root.current!, row) : { id, nth: 0 };
            }
            if (place && !selectable.has(place.id)) {
                // Over one that can't be picked: up to the last before it that can, however far off the screen.
                const start = range.current ? (drawnAt.get(range.current.from.id) ?? -1) : -1;
                let at = drawnAt.get(place.id) ?? -1;
                if (start === -1 || at === -1) return null;
                while (at !== start && !selectable.has(drawnIds[at]!)) at += Math.sign(start - at);
                place = { id: drawnIds[at]!, nth: 0 };
            }
            return place && JSON.stringify(place);
        },
        onBegin(item) {
            const from = JSON.parse(item) as Place;
            range.current = { from, base: selected };
            setAnchor(from);
            // Kept drawn while it scrolls away: a finger's drag is its check's.
            setFocused(from);
            setKeyed(false);
        },
        onReach(item) {
            const { from, base } = range.current!;
            const first = placeIn(ids, from);
            const last = placeIn(ids, JSON.parse(item) as Place);
            // One of them left the list meanwhile: what is picked stays.
            if (first === -1 || last === -1) return;
            const [start, end] = first < last ? [first, last] : [last, first];
            setSelected(new Set([...base, ...ids.slice(start, end + 1)]));
        },
        onEnd(item) {
            range.current = null;
            const last = JSON.parse(item) as Place;
            // The arrows go on from there, unless it left the list.
            if (placeIn(ids, last) !== -1) setFocused(last);
        },
    });

    const latest = useRef({ ids, selectable, selected, select });
    useEffect(() => {
        latest.current = { ids, selectable, selected, select };
    });
    useEffect(() => {
        const element = root.current;
        if (!element) return;
        let start: {
            /* On the screen, and in the list, which scrolls under the pointer. */
            x: number;
            y: number;
            left: number;
            top: number;
            additive: boolean;
            base: Set<string>;
            row: Place | null;
            /* A drag from here moves the row. */
            moves: boolean;
            /* Only a drag counts: a click is the thumbnail's, or falls between the column names. */
            dragOnly: boolean;
            /* The second press of a double click: it opens, it never lets go. */
            second: boolean;
            modifiers: Modifiers;
        } | null = null;
        let dragging = false;
        /* Where the pointer is while a box is drawn. */
        let pointer: { x: number; y: number } | null = null;
        let lastClick: { row: string; at: number } | null = null;
        const DOUBLE_CLICK_MS = 400;
        // What was selected before the first press of what may become a double click,
        // so a double click opens and leaves the selection as it found it.
        let beforeDouble: Set<string> | null = null;
        let lastDown: { row: string | null; at: number } | null = null;
        const onDown = (event: globalThis.MouseEvent) => {
            if (event.button !== 0) return;
            const target = event.target as HTMLElement;
            const row = target.closest<HTMLElement>('[data-node-id]');
            const pressed = row?.dataset.nodeId ?? null;
            const repeat =
                lastDown !== null &&
                lastDown.row === pressed &&
                event.timeStamp - lastDown.at < 700;
            if (!repeat) beforeDouble = new Set(latest.current.selected);
            lastDown = { row: pressed, at: event.timeStamp };
            const control = target.closest(OWN_PRESS);
            // The padding round a thumbnail is part of its button, but looks like empty space.
            const padding = target === control && target.matches('[data-row-thumb]');
            if (control && !padding) return;
            const bounds = element.getBoundingClientRect();
            start = {
                x: event.clientX,
                y: event.clientY,
                left: event.clientX - bounds.left,
                top: event.clientY - bounds.top,
                additive: event.metaKey || event.ctrlKey || event.shiftKey,
                base: new Set(latest.current.selected),
                row: row && placeOf(element, row),
                moves: row?.draggable ?? false,
                dragOnly: padding || target.closest('thead') !== null,
                second:
                    pressed !== null &&
                    lastClick?.row === pressed &&
                    event.timeStamp - lastClick.at < DOUBLE_CLICK_MS,
                modifiers: {
                    metaKey: event.metaKey,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                },
            };
            dragging = false;
        };
        const drawn: ItemsIn = (box) =>
            [...element.querySelectorAll<HTMLElement>('[data-node-id]')].flatMap((row) => {
                const rect = row.getBoundingClientRect();
                return rect.left < box.right &&
                    rect.right > box.left &&
                    rect.top < box.bottom &&
                    rect.bottom > box.top
                    ? [row.dataset.nodeId!]
                    : [];
            });
        /* The box from where the press was, wherever that has scrolled to, to the pointer. */
        const draw = () => {
            if (!start || !pointer) return;
            const bounds = element.getBoundingClientRect();
            const from = { x: bounds.left + start.left, y: bounds.top + start.top };
            const box = {
                left: Math.min(from.x, pointer.x),
                top: Math.min(from.y, pointer.y),
                right: Math.max(from.x, pointer.x),
                bottom: Math.max(from.y, pointer.y),
            };
            setMarquee(true);
            element.setAttribute('data-boxing', '');
            if (marqueeRef.current) {
                marqueeRef.current.hidden = false;
                // Drawn inside the list only: past its foot the box would make the page longer.
                Object.assign(marqueeRef.current.style, {
                    left: `${Math.max(0, box.left - bounds.left)}px`,
                    top: `${Math.max(0, box.top - bounds.top)}px`,
                    right: `${Math.max(0, bounds.right - box.right)}px`,
                    bottom: `${Math.max(0, bounds.bottom - box.bottom)}px`,
                });
            }
            const hit = new Set(start.additive ? start.base : []);
            for (const id of (itemsIn?.current ?? drawn)(box))
                if (latest.current.selectable.has(id)) hit.add(id);
            // Most moves cross no further item: the same selection draws nothing again.
            setSelected((current) =>
                current.size === hit.size && [...hit].every((id) => current.has(id))
                    ? current
                    : hit,
            );
        };
        const onMove = (event: PointerEvent) => {
            if (!start || start.moves) return;
            if (!dragging && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4)
                return;
            dragging = true;
            // A finger scrolls.
            if (event.pointerType === 'touch') return;
            pointer = { x: event.clientX, y: event.clientY };
            draw();
            event.preventDefault();
        };
        const onUp = (event: PointerEvent) => {
            if (!start) return;
            if (!dragging && !start.dragOnly && event.type !== 'pointercancel') {
                const id =
                    start.row && latest.current.selectable.has(start.row.id)
                        ? start.row.id
                        : undefined;
                const { metaKey, ctrlKey, shiftKey } = start.modifiers;
                const plain = !metaKey && !ctrlKey && !shiftKey;
                // The blank part of a row: a plain click there on the one selected row lets
                // go of it, since the eye reads that area as empty space and expects a second
                // click to undo; a double click puts the selection back as it found it.
                const letGo =
                    id !== undefined &&
                    plain &&
                    !start.second &&
                    latest.current.selected.size === 1 &&
                    latest.current.selected.has(id);
                lastClick = id && plain ? { row: id, at: event.timeStamp } : null;
                if (letGo || id === undefined) {
                    setSelected(new Set());
                    setFocused(null);
                } else latest.current.select(id, start.modifiers, start.row!.nth);
            }
            start = null;
            dragging = false;
            pointer = null;
            setMarquee(false);
            element.removeAttribute('data-boxing');
            if (marqueeRef.current) marqueeRef.current.hidden = true;
        };
        // The browser decides what a double click is, on the system's own interval:
        // when it says so, the selection goes back to what the first press found.
        const onDouble = () => {
            if (beforeDouble) {
                setSelected(beforeDouble);
                setFocused(null);
            }
        };
        const unpress = onEachPress(element, onDown);
        element.addEventListener('dblclick', onDouble);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        // Whatever scrolls the list: the page on a phone, the app's sheet on a desk.
        window.addEventListener('scroll', draw, { capture: true, passive: true });
        return () => {
            unpress();
            element.removeEventListener('dblclick', onDouble);
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            window.removeEventListener('scroll', draw, { capture: true });
        };
    }, [root, itemsIn]);

    return {
        coarse,
        selected,
        setSelected,
        focused: focused?.id ?? null,
        setFocused,
        marquee,
        marqueeRef,
        select,
        toggle,
        clear,
        selectAll,
        moveFocus,
        focusShown,
        holding,
    };
}

/*
 * Focus on a row or a grid tile: a 2px outline in the focus colour that sits beside the
 * selection's tint and ring instead of giving way to them. A row's is inset; a tile's
 * goes outside it, clear of the selection ring a selected tile already wears. The
 * `_WITHIN` forms draw it while the keys have the item's own name button (Tab into
 * the list), marked `data-row-name`; the plain forms go with `focusShown`.
 */
export const ROW_FOCUS = 'outline-2 outline-solid -outline-offset-2 outline-ring';
export const ROW_FOCUS_WITHIN =
    'has-[[data-row-name]:focus-visible]:outline-2 has-[[data-row-name]:focus-visible]:outline-solid has-[[data-row-name]:focus-visible]:-outline-offset-2 has-[[data-row-name]:focus-visible]:outline-ring';
export const TILE_FOCUS = 'outline-2 outline-solid outline-offset-2 outline-ring';
export const TILE_FOCUS_WITHIN =
    'has-[[data-row-name]:focus-visible]:outline-2 has-[[data-row-name]:focus-visible]:outline-solid has-[[data-row-name]:focus-visible]:outline-offset-2 has-[[data-row-name]:focus-visible]:outline-ring';

/* The box a drag over the list draws. */
export function MarqueeBox({ ref }: { ref: RefObject<HTMLDivElement | null> }) {
    return (
        <div
            ref={ref}
            hidden
            aria-hidden="true"
            data-marquee=""
            className="pointer-events-none absolute z-10 rounded-sm border border-primary bg-primary/10"
        />
    );
}

/*
 * The name cell of a list row: the thumbnail, the name with the Unverified
 * shield right after it, and the item's tags: beside the name in a list wide
 * enough (`tagsClass`, from LIST_COLUMN or useListColumns), where they give up
 * their room before the name does, and otherwise on a line of their own under
 * it, so a long name, a mark and tags never crowd each other or spill into the
 * next column. Rows stay one height: two lines share the space one line and
 * the padding had. A restored item's line is always the second one.
 *
 * The padding with the thumbnail and the name are two targets side by side
 * that both select; only the name's text opens. The thumbnail's is out of the
 * tab order, since the keys move between rows. Only as wide as its content:
 * the blank rest of the cell is row, where a second click lets go.
 */
export function RowName({
    node,
    thumbnail,
    name,
    tags,
    tagsClass = LIST_COLUMN.tags,
    onSelect,
}: {
    node: LookedAt &
        Pick<DriveNode, 'name' | 'metadataSigner'> &
        Partial<Pick<DriveNode, 'frozen' | 'openError' | 'metadata'>>;
    thumbnail: ReactNode;
    name: ReactNode;
    tags?: ReactNode;
    tagsClass?: string;
    onSelect: (event: MouseEvent) => void;
}) {
    const { restored, id: restoredId } = useRestoredLine(node);
    const frozen = useFrozen(node);
    const sent = sentOf(node);
    const lineId = frozen
        ? `frozen-${node.id}`
        : (restoredId ?? (sent ? `sent-${node.id}` : undefined));
    return (
        <span className="inline-flex max-w-full min-w-0 items-stretch">
            <button
                type="button"
                tabIndex={-1}
                data-row-thumb
                className="inline-flex shrink-0 cursor-default items-center py-2 pr-3 pl-5 outline-none sm:pl-8 md:pr-4"
                onClick={onSelect}
            >
                {thumbnail}
            </button>
            <span
                className={cn(
                    'flex min-w-0 flex-col justify-center gap-0.5 py-1 pr-3',
                    !frozen && !restored && !sent && tagsClass,
                )}
            >
                <span className="flex max-w-full min-w-0 items-center gap-0.5">
                    <button
                        type="button"
                        data-row-name
                        aria-describedby={lineId}
                        className="block min-w-0 cursor-default truncate text-left text-[14px] font-medium outline-none md:text-[15px]"
                        onClick={onSelect}
                    >
                        {name}
                    </button>
                    <UnverifiedMark node={node} variant="icon" />
                </span>
                {frozen ? (
                    <FrozenLine id={lineId} />
                ) : restored ? (
                    <LineWithTags tags={tags}>
                        <RestoredLine restored={restored} id={restoredId} />
                    </LineWithTags>
                ) : sent ? (
                    <LineWithTags tags={tags}>
                        <SentLine sent={sent} id={lineId} />
                    </LineWithTags>
                ) : (
                    tags
                )}
            </span>
        </span>
    );
}

/*
 * An item's thumbnail that carries its selection: a selected item wears a check
 * badge on its corner; hovering an unselected row shows an empty badge that adds
 * it to the selection, and on a touch screen every row shows one while anything
 * is selected. The thumbnail never goes away, and there is no checkbox column.
 * Put `group/row` on the row so the hover badge appears.
 */
export function SelectableMark({
    name,
    checked,
    revealed = false,
    onToggle,
    children,
}: {
    name: string;
    checked: boolean;
    /* Show the empty badge without a hover: a touch screen with a selection under way. */
    revealed?: boolean;
    onToggle: () => void;
    children: ReactNode;
}) {
    return (
        <span className="relative flex size-8 shrink-0 items-center justify-center md:size-10">
            {children}
            <CornerCheck
                name={name}
                checked={checked}
                revealed={revealed}
                onToggle={onToggle}
                className="-right-0.5 -bottom-0.5 size-4 ring-2 ring-panel"
                iconClassName="size-2.5"
            />
        </span>
    );
}

/*
 * The check that carries an item's selection, on a thumbnail's corner. It is a real
 * checkbox, kept out of the tab order since the row itself is what the keys move; a
 * click on it always adds or removes, and never reaches the row underneath.
 */
export function CornerCheck({
    name,
    checked,
    revealed,
    onToggle,
    className,
    iconClassName,
}: {
    name: string;
    checked: boolean;
    revealed: boolean;
    onToggle: (event: MouseEvent) => void;
    className: string;
    iconClassName: string;
}) {
    return (
        <span
            className={cn(
                'absolute z-[1] flex items-center justify-center rounded-full',
                checked
                    ? 'bg-primary text-primary-foreground'
                    : cn(
                          'border-[1.5px] border-input bg-card group-hover/row:visible',
                          revealed ? 'visible' : 'invisible',
                      ),
                className,
            )}
        >
            <input
                type="checkbox"
                aria-label={`Select ${name}`}
                checked={checked}
                tabIndex={-1}
                onChange={() => {}}
                onClick={(event) => {
                    event.stopPropagation();
                    if (event.detail > 1) return;
                    onToggle(event);
                }}
                onDoubleClick={(event) => event.stopPropagation()}
                className="absolute -inset-2 cursor-pointer touch-none appearance-none rounded-full outline-none"
            />
            {checked && (
                <CheckIcon
                    className={cn('pointer-events-none', iconClassName)}
                    strokeWidth={3.6}
                    aria-hidden="true"
                />
            )}
        </span>
    );
}

/*
 * The floating bar for whatever is selected: dark, at the foot of the view, the
 * count first and a way out last. It sticks to the bottom of the window while
 * the list scrolls under it, sits at the foot of a short list, and rises above
 * the Transfers panel while that is open. The Info panel ends above it
 * (DetailsPanel), so the bar never covers its last rows. Its labels show where
 * they fit: all of them, then only the main actions' (the `secondary` ones go
 * first), then none, the icons keeping their tooltips.
 */
export function SelectionBar({
    label,
    children,
    onClear,
}: {
    label: ReactNode;
    children: ReactNode;
    onClear?: () => void;
}) {
    return (
        // The bar stays at the foot of the list, where the work is; the transfers panel and
        // toasts step up above it (--selection-lift). Its height is also the page's scroll
        // padding, so a row scrolled to, or focused, lands above the bar rather than under it.
        <div
            ref={(element) => {
                if (!element) return;
                const root = document.documentElement;
                const toolbar = element.querySelector<HTMLElement>('[data-selection-bar]');
                const measure = () => {
                    const bottom = parseFloat(getComputedStyle(element).bottom) || 0;
                    // 12px between the bar and what floats over it. That starts from the window's
                    // foot, and the bar from its pane's, which on a wide window ends a little higher.
                    const top = (toolbar ?? element).getBoundingClientRect().top;
                    const lift = root.clientHeight - top - bottom + 12;
                    root.style.setProperty('--selection-lift', `${Math.round(lift)}px`);
                    root.style.setProperty(
                        '--selection-room',
                        `${element.offsetHeight + bottom}px`,
                    );
                };
                // Measured, not guessed from the width: a bar's actions differ by place (a trash
                // bar, a read-only family folder), so only trying the labels says whether they fit.
                const fitLabels = () => {
                    if (!toolbar) return;
                    for (const labels of ['all', 'main', 'none']) {
                        element.dataset.labels = labels;
                        if (toolbar.scrollWidth <= toolbar.clientWidth) return;
                    }
                };
                fitLabels();
                measure();
                const observer = new ResizeObserver(() => {
                    fitLabels();
                    measure();
                });
                observer.observe(element);
                // The toolbar's own size moves with its words (a count, the font arriving).
                if (toolbar) observer.observe(toolbar);
                return () => {
                    observer.disconnect();
                    root.style.removeProperty('--selection-lift');
                    root.style.removeProperty('--selection-room');
                };
            }}
            // The Info panel keeps this wrapper's height out of its own (DetailsPanel).
            data-selection-room=""
            className="group/selection pointer-events-none sticky bottom-4 z-30 mt-auto flex justify-center px-4 pt-4 sm:bottom-6"
        >
            <div
                role="toolbar"
                aria-label="Selection"
                data-selection-bar=""
                className="pointer-events-auto flex h-12 max-w-full min-w-0 items-center gap-0.5 rounded-xl bg-secondary pr-1.5 pl-4 text-secondary-foreground shadow-xl sm:h-14 sm:pr-2 sm:pl-5"
            >
                <span className="shrink-0 pr-2 text-sm font-semibold whitespace-nowrap tabular-nums sm:pr-3">
                    {label}
                </span>
                {children}
                {onClear && (
                    <SelectionAction
                        icon={XIcon}
                        label="Clear selection"
                        iconOnly
                        onClick={onClear}
                    />
                )}
            </div>
        </div>
    );
}

/*
 * One action in the selection bar: a label beside its icon where the bar has room, the icon
 * alone where it has not, with a tooltip then (and only then) that names it.
 *
 * The tooltip is drawn in the page and placed against the button. The bar once used `title`,
 * which the browser draws outside the page wherever it judges the pointer to be; on Move to
 * Trash, turned `disabled` under a still pointer while it worked, it came up detached at the
 * window's corner. So a button that can't act now is `aria-disabled`, never `disabled`: it keeps
 * its pointer events, its focus and its tooltip, and its click does nothing. The tooltip lives
 * inside the action, so it goes when the button does (the bar leaves once the items have gone).
 */
export function SelectionAction({
    icon: Icon,
    label,
    iconOnly = false,
    secondary = false,
    disabled = false,
    pending = false,
    pendingLabel,
    className,
    onClick,
    ...props
}: {
    icon: LucideIcon;
    label: string;
    /* Never show the label, only the icon and its tooltip. */
    iconOnly?: boolean;
    /* Its label goes before the main actions' when the bar is short of room. */
    secondary?: boolean;
    /* Working: a spinner in place of the icon, `pendingLabel` in place of the label, clicks ignored. */
    pending?: boolean;
    /* The label while it works, "Moving to Trash". Its width is kept from the start, so the bar never shifts. */
    pendingLabel?: string;
} & Omit<ComponentProps<'button'>, 'children'>) {
    const [tip, setTip] = useState(false);
    const labelRef = useRef<HTMLSpanElement>(null);
    const inert = disabled || pending;
    const shown = pending && pendingLabel ? pendingLabel : label;
    return (
        <Tooltip
            open={tip}
            // Only where the words are hidden (iconOnly, or sr-only for want of room): a tooltip
            // repeating the label beside it is noise.
            // Nor over the menu this button opened (More): both open above it.
            onOpenChange={(open, details) =>
                setTip(
                    open &&
                        (iconOnly || (labelRef.current?.offsetWidth ?? 0) <= 1) &&
                        !(details.event?.target as Element | null)?.closest('[aria-expanded=true]'),
                )
            }
        >
            <TooltipTrigger
                type="button"
                aria-label={shown}
                aria-disabled={inert || undefined}
                aria-busy={pending || undefined}
                data-pending={pending ? '' : undefined}
                className={cn(
                    'flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 text-sm font-semibold transition-colors outline-none hover:bg-secondary-foreground/10 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-secondary-foreground aria-disabled:cursor-default aria-disabled:hover:bg-transparent aria-expanded:bg-secondary-foreground/10 group-data-[labels=all]/selection:px-3',
                    // Working is not unavailable: it stays at full strength, the spinner says why it waits.
                    disabled && !pending && 'opacity-40',
                    className,
                )}
                onClick={(event) => {
                    if (inert) {
                        event.preventDefault();
                        return;
                    }
                    onClick?.(event);
                }}
                {...props}
            >
                <span className="grid size-[18px] shrink-0 place-items-center" aria-hidden="true">
                    {pending ? (
                        <Spinner className="size-4" />
                    ) : (
                        <Icon className="size-[18px]" strokeWidth={2} />
                    )}
                </span>
                {!iconOnly && (
                    <span
                        ref={labelRef}
                        className={cn(
                            'grid whitespace-nowrap group-data-[labels=none]/selection:sr-only',
                            secondary && 'group-data-[labels=main]/selection:sr-only',
                        )}
                    >
                        {/* Both words hold the cell; only the current one shows. */}
                        {pendingLabel && (
                            <span aria-hidden="true" className="invisible col-start-1 row-start-1">
                                {pendingLabel}
                            </span>
                        )}
                        <span aria-hidden="true" className="col-start-1 row-start-1">
                            {shown}
                        </span>
                    </span>
                )}
            </TooltipTrigger>
            <TooltipContent sideOffset={8}>{shown}</TooltipContent>
        </Tooltip>
    );
}

/* A column label that sorts by it; the active one is ink and carries its direction. */
export function SortButton({
    label,
    active,
    ascending,
    align = 'start',
    onClick,
}: {
    label: string;
    active: boolean;
    ascending: boolean;
    align?: 'start' | 'end';
    onClick: () => void;
}) {
    const Arrow = ascending ? ArrowUpIcon : ArrowDownIcon;
    return (
        <button
            type="button"
            onClick={onClick}
            className={cn(
                'inline-flex cursor-pointer items-center gap-1 text-xs font-semibold hover:text-foreground',
                active ? 'text-foreground' : 'text-muted-foreground',
                align === 'end' && 'flex-row-reverse',
            )}
            aria-label={`Sort by ${label.toLowerCase()}`}
        >
            {label}
            {active && <Arrow className="size-3.5" aria-hidden="true" />}
        </button>
    );
}

/*
 * An empty, error or waiting page, one design for all of them (DESIGN.md): centred in the room
 * its page has, a plain icon (the place's own from the sidebar, a glyph and never a tile), a
 * short title, one line at most, then the actions, the first of them the page's one blue button.
 */
export function EmptyState({
    icon: Icon,
    title,
    body,
    children,
    className,
}: {
    icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>;
    title: string;
    body?: ReactNode;
    children?: ReactNode;
    className?: string;
}) {
    return (
        <div
            className={cn(
                'flex flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center',
                className,
            )}
        >
            {Icon && (
                <Icon
                    aria-hidden="true"
                    className="mb-2 size-9 stroke-[1.75] text-muted-foreground"
                />
            )}
            <h2 className="text-xl font-bold tracking-[-0.01em] text-balance">{title}</h2>
            {body && (
                <p className="max-w-[25.2em] text-[15px] leading-snug text-muted-foreground">
                    {body}
                </p>
            )}
            {children && <div className="mt-3 flex flex-wrap justify-center gap-2">{children}</div>}
        </div>
    );
}

/*
 * How long a wait shows nothing at all: most are over by then, and grey rows that come and go
 * within it are a flicker.
 */
export const QUIET_MS = 150;
/*
 * When what `key` names was asked for. A page that loads in stages gives it to each stage's
 * placeholders, so that ones already showing don't go and come back as one stage follows another.
 */
export function useSince(key: string) {
    const [asked, setAsked] = useState(() => askedNow(key));
    if (asked.key !== key) setAsked(askedNow(key));
    return asked.at;
}
const askedNow = (key: string) => ({ key, at: performance.now() });
/* A placeholder's style: out of sight until the wait, begun at `since` (or as it is drawn), has lasted. */
export function useQuiet(since?: number): CSSProperties {
    const [left] = useState(() =>
        since === undefined ? QUIET_MS : Math.round(since + QUIET_MS - performance.now()),
    );
    return { animation: `quiet 0s ${left}ms both` };
}

/*
 * Placeholder rows while a list loads, shaped like the rows that will replace them, and standing
 * where those will: whatever is above the rows is drawn with them. While the drive is still
 * opening, they hold its one line up instead of showing (first-paint.ts).
 */
export function SkeletonRows({ rows = 6, since }: { rows?: number; since?: number }) {
    useHoldFirstPaint();
    const quiet = useQuiet(since);
    return (
        <output aria-label="Loading" className="flex flex-col" style={quiet}>
            {Array.from({ length: rows }, (_, index) => (
                <div
                    key={index}
                    className="flex h-14 items-center gap-4 border-b border-rule pr-5 pl-5 sm:pr-8 sm:pl-8"
                >
                    <span className="size-9 shrink-0 animate-pulse rounded-[22%] bg-muted" />
                    <span
                        className="h-3 animate-pulse rounded-full bg-muted"
                        style={{ width: `${30 + ((index * 17) % 35)}%` }}
                    />
                </div>
            ))}
        </output>
    );
}

/* The quiet icon button rows end with: the same menu as a right-click, for people who never right-click. */
export function RowMenuButton(props: ComponentProps<typeof Button>) {
    return (
        <Button
            variant="ghost"
            size="icon"
            className="size-9 rounded-md text-muted-foreground hover:bg-card hover:text-foreground aria-expanded:bg-card"
            {...props}
        />
    );
}

/*
 * Which of a file list's columns show, by the list's own width (`@container/list` on the
 * column it sits in) rather than the window's: the Info panel takes 332px beside it, so at
 * 1024px the list is about 440px wide. The name column keeps at least 320px (about 230px of
 * name beside its mark). As room runs out Size goes first, then Changed; Shared with, the
 * list's main signal, goes last, at a fixed 176px (`w-44`), leaving the name and its menu as
 * on a phone. Lists without Shared with (family and shared folders, a tag's list) keep
 * Changed and Size longer. Info says all three for the item it shows. `tags`: a row's tags go
 * beside its name where the name column has at least 416px with every column shown.
 */
export const LIST_COLUMN = {
    access: 'hidden @min-[35rem]/list:table-cell',
    changed: 'hidden @min-[45rem]/list:table-cell',
    size: 'hidden @min-[52rem]/list:table-cell',
    changedAlone: 'hidden @min-[34rem]/list:table-cell',
    sizeAlone: 'hidden @min-[41rem]/list:table-cell',
    tags: '@min-[58rem]/list:flex-row @min-[58rem]/list:items-center @min-[58rem]/list:justify-start @min-[58rem]/list:gap-2.5 @min-[58rem]/list:pr-4',
} as const;

/*
 * The same columns as LIST_COLUMN, for a list that draws only the rows near the screen,
 * decided from the list's width here rather than by a CSS size container. In WebKit, a size
 * container (`@container`) around rows with inline SVG marks that are drawn again as the list
 * scrolls throws the scroll back, to where it was or to the top (Safari's engine 27.2, and
 * Playwright's WebKit): a list that redraws on every scroll can't sit in one. The other lists
 * never redraw on scroll and keep LIST_COLUMN. `alone`: no Shared with column (a family or
 * shared folder), so Changed and Size keep their room longer. Each value is a class for the
 * column's header and cells.
 */
export function useListColumns(element: HTMLElement | null, alone: boolean) {
    const rem = useWidthInRem(element);
    // Until the list is measured, every column: the first frame of a desk-sized list.
    const from = (min: number) => (rem === null || rem >= min ? '' : 'hidden');
    return {
        access: from(35),
        changed: from(alone ? 34 : 45),
        size: from(alone ? 41 : 52),
        /* RowName's `tagsClass`, the same way. */
        tags:
            rem === null || rem >= (alone ? 47 : 58)
                ? 'flex-row items-center justify-start gap-2.5 pr-4'
                : '',
    };
}

/* An element's width in whole rem, measured before the frame is drawn; null until it is. */
export function useWidthInRem(element: HTMLElement | null) {
    const [rem, setRem] = useState<number | null>(null);
    const measure = useCallback(() => {
        const width = element?.getBoundingClientRect().width ?? 0;
        // Hidden (the drive's first paint): keep what was known.
        if (width <= 0) return;
        const root = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        // Whole rem: the columns change at whole-rem widths, and a pixel's move is no news.
        setRem(Math.floor(width / root));
    }, [element]);
    useLayoutEffect(() => {
        if (!element) return;
        // oxlint-disable-next-line react/set-state-in-effect -- the width is the DOM's, read after layout
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [element, measure]);
    // Again as the drive's first paint shows the page, before that frame is drawn.
    const shown = useContext(FirstPaintContext) === null;
    useLayoutEffect(() => {
        // oxlint-disable-next-line react/set-state-in-effect -- the width is the DOM's, read after layout
        if (shown) measure();
    }, [shown, measure]);
    return rem;
}

/*
 * Whether a list's column is hidden for room right now, read from its header
 * (`data-column`), so it follows LIST_COLUMN without repeating its widths.
 */
export function useHiddenColumn(table: HTMLTableElement | null, column: string | null) {
    const subscribe = useCallback(
        (onChange: () => void) => {
            if (!table) return () => {};
            const observer = new ResizeObserver(onChange);
            observer.observe(table);
            return () => observer.disconnect();
        },
        [table],
    );
    return useSyncExternalStore(
        subscribe,
        () => {
            const header = column
                ? table?.querySelector<HTMLElement>(`thead [data-column="${column}"]`)
                : null;
            return header ? getComputedStyle(header).display === 'none' : false;
        },
        () => false,
    );
}

/*
 * In the Name header while the column the list is sorted by is hidden for room: says the
 * order ("By size", with its arrow) and reverses it, so a sort never goes silent.
 */
export function HiddenSortToggle({
    label,
    ascending,
    order,
    onClick,
}: {
    /* "size", "date changed". */
    label: string;
    ascending: boolean;
    /* The direction in words, for screen readers: "largest first". */
    order: string;
    onClick: () => void;
}) {
    const Arrow = ascending ? ArrowUpIcon : ArrowDownIcon;
    return (
        <button
            type="button"
            onClick={onClick}
            aria-label={`By ${label}, ${order}. Reverse the order`}
            className="-my-2 inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-semibold text-foreground transition-colors outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:h-11"
        >
            By {label}
            <Arrow className="size-3.5" aria-hidden="true" />
        </button>
    );
}
