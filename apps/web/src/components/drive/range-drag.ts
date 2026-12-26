import { useEffect, useRef, type RefObject } from 'react';
import { scrollerOf, viewportHeight, type Scroller } from '@/components/drive/virtual-list';

/*
 * Selecting by dragging across a list (docs/photos-design.md 4.4): from an item's check, with a finger too,
 * or with a mouse from the space between items. The list says which item is under a point, so those that
 * aren't drawn count as well, and what it picks is its own (lib/drive/range-selection.ts).
 */
export type RangeDrag = {
    /* The id of the item nearest a point on the screen: its place may change during a drag. */
    itemAt: (x: number, y: number) => string | null;
    /* With the item that was under the press, wherever that has gone by the time the pointer moves. */
    onBegin: (item: string) => void;
    /* The drag is over `item` now, or the list has scrolled until it is. */
    onReach: (item: string) => void;
    /* Let go, with `item` the last it was over. It may have left the list since. */
    onEnd: (item: string) => void;
    /* Only a press on one of these begins one, where the space between items is the list's own. */
    checks?: string;
    /* Two fingers hold the list: neither selects. */
    off?: () => boolean;
};

/* How near the edge the list begins to scroll by itself, and how fast at the edge itself, a second. */
const EDGE = 72;
const FASTEST = 2_400;
/* Down is positive: the closer to an edge, the faster, and no faster past it. */
export function edgeSpeed(y: number, top: number, bottom: number) {
    const zone = Math.min(EDGE, (bottom - top) / 4);
    const near = (gap: number) => Math.min(1, Math.max(0, (zone - gap) / zone)) ** 2;
    return FASTEST * (near(bottom - y) - near(y - top));
}

/* A press on these is theirs, but for an item's own check: `data-own-drag` marks what is dragged itself. */
const OWN_PRESS = 'button, a, input, [role=menu], [data-own-drag]';
const STARTS_AT = 4;
/* A phone's top bar lies over the page it scrolls with (routes/_authenticated/app/route.tsx). */
export const TOP_BAR_REM = 3.5;
export const remNow = () =>
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
/* What of the page the list is seen through: under a phone's top bar and over the selection's own bar. */
export const selectionRoom = () =>
    Number.parseFloat(document.documentElement.style.getPropertyValue('--selection-room')) || 0;
function viewOf(scroller: Scroller) {
    const whole = scroller instanceof Window;
    const top = whole ? 0 : scroller.getBoundingClientRect().top;
    return {
        top: top + (whole ? TOP_BAR_REM * remNow() : 0),
        bottom: top + viewportHeight(scroller) - selectionRoom(),
    };
}

/*
 * Every press on `element`, once. WebKit drops the pointerdown of the first press after a drag and drop,
 * sending the mousedown alone; that press counts too. A pointerdown and its mousedown come from the same
 * input, a few milliseconds apart at most, and a touch sends a mousedown after its pointerup for the same
 * tap. (A drag in WebKit ends without a pointerup, so no press can be held open between the two.)
 */
export function onEachPress(
    element: HTMLElement,
    press: (event: PointerEvent | MouseEvent) => void,
) {
    let lastPointerDown = -Infinity;
    let lastTouchUp = -Infinity;
    const onPointerDown = (event: PointerEvent) => {
        lastPointerDown = event.timeStamp;
        press(event);
    };
    const onMouseDown = (event: MouseEvent) => {
        if (event.timeStamp - lastPointerDown < 50 || event.timeStamp - lastTouchUp < 1000) return;
        press(event);
    };
    const onPointerUp = (event: PointerEvent) => {
        if (event.pointerType === 'touch') lastTouchUp = event.timeStamp;
    };
    element.addEventListener('pointerdown', onPointerDown);
    element.addEventListener('mousedown', onMouseDown);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
        element.removeEventListener('pointerdown', onPointerDown);
        element.removeEventListener('mousedown', onMouseDown);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
    };
}

export function useRangeDrag(root: RefObject<HTMLElement | null>, drag: RangeDrag) {
    const latest = useRef(drag);
    useEffect(() => {
        latest.current = drag;
    });
    useEffect(() => {
        const element = root.current;
        if (!element) return;
        /* `id`: the pointer's, or null of a press that only the mouse's own event told of. */
        let from: { id: number | null; x: number; y: number; item: string | null } | null = null;
        let at: { x: number; y: number } | null = null;
        let over: string | null = null;
        let frame = 0;
        let last = 0;
        /* A drag that ends where it began is no press on what is there. */
        let dragged = false;
        const reach = () => {
            if (latest.current.off?.()) return;
            const item = at && latest.current.itemAt(at.x, at.y);
            if (item === null || item === over) return;
            over = item;
            latest.current.onReach(item);
        };
        const end = () => {
            cancelAnimationFrame(frame);
            if (over !== null) latest.current.onEnd(over);
            from = at = over = null;
            // The click it ends with, if it ends in one, comes before this.
            setTimeout(() => (dragged = false));
        };
        const roll = (now: number) => {
            if (!at) return;
            if (latest.current.off?.()) return end();
            const scroller = scrollerOf(element);
            const { top, bottom } = viewOf(scroller);
            const by = (edgeSpeed(at.y, top, bottom) * Math.min(50, now - last)) / 1000;
            last = now;
            if (Math.abs(by) >= 0.5) {
                scroller.scrollBy({ top: by, behavior: 'instant' });
                reach();
            }
            frame = requestAnimationFrame(roll);
        };
        const checksNow = () => latest.current.checks ?? 'input[type=checkbox]';
        const onDown = (event: PointerEvent | MouseEvent) => {
            const target = event.target as Element;
            const pointer = 'pointerId' in event ? event : null;
            // A second finger: the first one's press, if it began nothing yet, was for both.
            if (pointer?.isPrimary === false && !at) from = null;
            const mouse = !pointer || pointer.pointerType === 'mouse';
            const check = target.closest(checksNow()) !== null;
            const between = !latest.current.checks && mouse && !target.closest(OWN_PRESS);
            if (event.button !== 0 || pointer?.isPrimary === false || !(check || between)) return;
            const { clientX: x, clientY: y } = event;
            // Now: the list may scroll or change before the pointer moves.
            from = { id: pointer?.pointerId ?? null, x, y, item: latest.current.itemAt(x, y) };
        };
        const isOurs = ({ pointerId, pointerType }: PointerEvent) =>
            from !== null && (from.id === null ? pointerType === 'mouse' : pointerId === from.id);
        const onMove = (event: PointerEvent) => {
            if (!from || !isOurs(event)) return;
            if (latest.current.off?.()) return end();
            if (!at) {
                if (Math.hypot(event.clientX - from.x, event.clientY - from.y) < STARTS_AT) return;
                if (from.item === null) return;
                dragged = true;
                latest.current.onBegin(from.item);
                last = performance.now();
                frame = requestAnimationFrame(roll);
            }
            at = { x: event.clientX, y: event.clientY };
            reach();
        };
        const onUp = (event: PointerEvent) => {
            if (!isOurs(event)) return;
            end();
        };
        const onClick = (event: MouseEvent) => {
            if (!dragged) return;
            dragged = false;
            event.preventDefault();
            event.stopPropagation();
        };
        /*
         * An item that drags to move (My files') stays where it is when it is dragged by its check, whatever
         * was heard of the press: moving it is never what was meant there. The check is found by its place,
         * as one that shows only under the pointer isn't under it any more.
         */
        const onDragStart = (event: DragEvent) => {
            const { clientX: x, clientY: y } = event;
            const onCheck = [...element.querySelectorAll(checksNow())].some((check) => {
                const { left, right, top, bottom } = check.getBoundingClientRect();
                return x >= left && x <= right && y >= top && y <= bottom;
            });
            if (!from && !onCheck) return;
            event.preventDefault();
            event.stopPropagation();
        };
        const unpress = onEachPress(element, onDown);
        element.addEventListener('dragstart', onDragStart, { capture: true });
        element.addEventListener('click', onClick, { capture: true });
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        // A wheel brings others under a pointer that stands still.
        window.addEventListener('scroll', reach, { capture: true, passive: true });
        return () => {
            cancelAnimationFrame(frame);
            unpress();
            element.removeEventListener('dragstart', onDragStart, { capture: true });
            element.removeEventListener('click', onClick, { capture: true });
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            window.removeEventListener('scroll', reach, { capture: true });
        };
    }, [root]);
}
