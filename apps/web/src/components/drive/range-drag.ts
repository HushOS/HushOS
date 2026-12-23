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
    onBegin: (item: string) => void;
    /* The drag is over `item` now, or the list has scrolled until it is. */
    onReach: (item: string) => void;
    /* Let go, with `item` the last it was over. It may have left the list since. */
    onEnd: (item: string) => void;
    /* What lies over the top of a page that scrolls as a whole, in pixels. */
    cover?: () => number;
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
/* What of the page the list is seen through: under a phone's top bar and over the selection's own bar. */
export const selectionRoom = () =>
    Number.parseFloat(document.documentElement.style.getPropertyValue('--selection-room')) || 0;
function viewOf(scroller: Scroller, cover: number) {
    const whole = scroller instanceof Window;
    const top = whole ? 0 : scroller.getBoundingClientRect().top;
    return {
        top: top + (whole ? cover : 0),
        bottom: top + viewportHeight(scroller) - selectionRoom(),
    };
}

export function useRangeDrag(root: RefObject<HTMLElement | null>, drag: RangeDrag) {
    const latest = useRef(drag);
    useEffect(() => {
        latest.current = drag;
    });
    useEffect(() => {
        const element = root.current!;
        let from: { id: number; x: number; y: number } | null = null;
        let at: { x: number; y: number } | null = null;
        let over: string | null = null;
        let frame = 0;
        let last = 0;
        /* A drag that ends where it began is no press on what is there. */
        let dragged = false;
        const reach = () => {
            const item = at && latest.current.itemAt(at.x, at.y);
            if (item === null || item === over) return;
            over = item;
            latest.current.onReach(item);
        };
        const roll = (now: number) => {
            if (!at) return;
            const scroller = scrollerOf(element);
            const { top, bottom } = viewOf(scroller, latest.current.cover?.() ?? 0);
            const by = (edgeSpeed(at.y, top, bottom) * Math.min(50, now - last)) / 1000;
            last = now;
            if (Math.abs(by) >= 0.5) {
                scroller.scrollBy({ top: by, behavior: 'instant' });
                reach();
            }
            frame = requestAnimationFrame(roll);
        };
        const onDown = (event: PointerEvent) => {
            const target = event.target as Element;
            const check = target.closest('input[type=checkbox]') !== null;
            const between = event.pointerType === 'mouse' && !target.closest(OWN_PRESS);
            if (event.button !== 0 || !event.isPrimary || !(check || between)) return;
            from = { id: event.pointerId, x: event.clientX, y: event.clientY };
        };
        const onMove = (event: PointerEvent) => {
            if (!from || event.pointerId !== from.id) return;
            if (!at) {
                if (Math.hypot(event.clientX - from.x, event.clientY - from.y) < STARTS_AT) return;
                const item = latest.current.itemAt(from.x, from.y);
                if (item === null) return;
                dragged = true;
                latest.current.onBegin(item);
                last = performance.now();
                frame = requestAnimationFrame(roll);
            }
            at = { x: event.clientX, y: event.clientY };
            reach();
        };
        const onUp = (event: PointerEvent) => {
            if (!from || event.pointerId !== from.id) return;
            cancelAnimationFrame(frame);
            if (over !== null) latest.current.onEnd(over);
            from = at = over = null;
            // The click it ends with, if it ends in one, comes before this.
            setTimeout(() => (dragged = false));
        };
        const onClick = (event: MouseEvent) => {
            if (!dragged) return;
            dragged = false;
            event.preventDefault();
            event.stopPropagation();
        };
        element.addEventListener('pointerdown', onDown);
        element.addEventListener('click', onClick, { capture: true });
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        // A wheel brings others under a pointer that stands still.
        window.addEventListener('scroll', reach, { capture: true, passive: true });
        return () => {
            cancelAnimationFrame(frame);
            element.removeEventListener('pointerdown', onDown);
            element.removeEventListener('click', onClick, { capture: true });
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            window.removeEventListener('scroll', reach, { capture: true });
        };
    }, [root]);
}
