import { useCallback, useEffect, useRef, useState } from 'react';
import { swipeAxis, swipeFrom, swipeOffset, swipeStep, swipeVelocity } from '@/lib/viewers/swipe';

/*
 * A finger swiped across the viewer's body goes to the previous or next file; the content follows
 * it while it moves and settles back when it wasn't far or quick enough (lib/viewers/swipe.ts). Only
 * a touch: a mouse drag selects text. Read with pointer events; the page's own scroll is held off
 * only once a move reads as across (touchmove's preventDefault), so scrolling down a document,
 * pinching to zoom, panning a zoomed page and scrolling a wide table or code block sideways stay the
 * browser's.
 */

/* Where a swipe never starts: fields, media controls (their scrubbers drag sideways), the editor. */
const KEEPS_DRAGS = 'input, textarea, select, video, audio, [contenteditable], [data-no-swipe]';

/* Whether a box between the finger and the viewer scrolls sideways in the way the finger moves: it scrolls first. */
function scrollsSideways(from: EventTarget | null, until: HTMLElement, dx: number) {
    for (
        let at = from instanceof Element ? from : null;
        at && at !== until;
        at = at.parentElement
    ) {
        if (at.scrollWidth <= at.clientWidth + 1) continue;
        const overflow = getComputedStyle(at).overflowX;
        if (overflow !== 'auto' && overflow !== 'scroll') continue;
        // The finger moving left shows what is to the right.
        if (dx < 0 && at.scrollLeft + at.clientWidth < at.scrollWidth - 1) return true;
        if (dx > 0 && at.scrollLeft > 0) return true;
    }
    return false;
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

type Gesture = {
    id: number;
    x: number;
    y: number;
    target: EventTarget | null;
    axis: 'across' | 'along' | null;
    // Where the content was as the finger came down, still sliding from the last swipe; 0 at rest.
    caught: number;
    dx: number;
    dy: number;
    // The last moves, for the speed at the end.
    samples: { x: number; t: number }[];
};

const SETTLE = 'transform 200ms cubic-bezier(0.2, 0.8, 0.2, 1)';

export function useSwipe({
    allowed,
    hasPrevious,
    hasNext,
    onStep,
}: {
    /* Whether a swipe may start now, at the page's pinch-zoom (swipeAllowed). */
    allowed: (zoom: number) => boolean;
    hasPrevious: boolean;
    hasNext: boolean;
    /* -1 for the previous file, 1 for the next. */
    onStep: (by: -1 | 1) => void;
}) {
    const [surface, setSurface] = useState<HTMLElement | null>(null);
    // Read by the listeners, which are added once per surface.
    const latest = useRef({ allowed, hasPrevious, hasNext, onStep });
    useEffect(() => {
        latest.current = { allowed, hasPrevious, hasNext, onStep };
    });

    useEffect(() => {
        if (!surface) return;
        const root: HTMLElement = surface;
        const touches = new Set<number>();
        let gesture: Gesture | null = null;
        // The surface stays put and takes the touches; what it holds moves. A swipe started while the
        // last one's file is still sliding in lands on the root, wherever the content is by then, and
        // holds it there (`caught`).
        const place = (x: number, transition: string) => {
            const content = root.firstElementChild;
            if (!(content instanceof HTMLElement)) return;
            content.style.transition = transition;
            content.style.transform = x === 0 ? '' : `translateX(${x}px)`;
        };
        /* Where the content is on screen now, part way through a slide included. */
        const shownAt = () => {
            const content = root.firstElementChild;
            return content ? new DOMMatrixReadOnly(getComputedStyle(content).transform).m41 : 0;
        };
        const settle = () => place(0, reducedMotion() ? 'none' : SETTLE);
        /* How far the file is from its place: the finger's move, on from where it caught it. */
        const movedOf = ({ caught, dx }: Gesture) =>
            swipeFrom(caught, latest.current.hasPrevious, latest.current.hasNext) + dx;
        /* Where that puts the content. */
        const offsetOf = (at: Gesture) =>
            swipeOffset(movedOf(at), latest.current.hasPrevious, latest.current.hasNext);
        const drop = () => {
            if (gesture && (gesture.axis === 'across' || gesture.caught)) settle();
            gesture = null;
            hold(null);
        };

        /*
         * The node the finger came down on keeps getting this touch's events even once it has left the
         * page (a file that finished loading replaces what showed while it loaded), and from there they
         * never reach the surface. So the node is listened to as well, for events the surface can't see.
         */
        let held: (() => void) | null = null;
        const hold = (node: EventTarget | null) => {
            held?.();
            held = null;
            if (!(node instanceof Node)) return;
            const orphaned =
                <E extends Event>(handle: (event: E) => void) =>
                (event: E) => {
                    if (!root.contains(node)) handle(event);
                };
            const listeners = [
                ['pointermove', orphaned(move)],
                ['pointerup', orphaned(up)],
                ['pointercancel', orphaned(cancel)],
                ['touchmove', orphaned(touchMove)],
            ] as const;
            for (const [type, listener] of listeners)
                node.addEventListener(type, listener as EventListener, { passive: false });
            held = () => {
                for (const [type, listener] of listeners)
                    node.removeEventListener(type, listener as EventListener);
            };
        };

        const down = (event: PointerEvent) => {
            if (event.pointerType !== 'touch') return;
            // The first finger down: any finger still counted lifted where nothing heard it.
            if (event.isPrimary) touches.clear();
            touches.add(event.pointerId);
            // A second finger is a pinch: whatever the first one started is let go.
            if (touches.size > 1) return drop();
            const target = event.target;
            const selecting = !(document.getSelection()?.isCollapsed ?? true);
            if (
                !latest.current.allowed(window.visualViewport?.scale ?? 1) ||
                selecting ||
                (target instanceof Element && target.closest(KEEPS_DRAGS))
            )
                return drop();
            hold(target);
            const caught = shownAt();
            if (caught) place(caught, 'none');
            gesture = {
                id: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                target,
                axis: null,
                caught,
                dx: 0,
                dy: 0,
                samples: [{ x: event.clientX, t: event.timeStamp }],
            };
        };

        function move(event: PointerEvent) {
            if (!gesture || event.pointerId !== gesture.id) return;
            gesture.dx = event.clientX - gesture.x;
            gesture.dy = event.clientY - gesture.y;
            if (gesture.axis === null) {
                const axis = swipeAxis(gesture.dx, gesture.dy);
                if (axis === null) return;
                gesture.axis =
                    axis === 'across' && scrollsSideways(gesture.target, root, gesture.dx)
                        ? 'along'
                        : axis;
                // A scroll after all: what it caught slides on home.
                if (gesture.axis === 'along' && gesture.caught) settle();
            }
            if (gesture.axis !== 'across') return;
            gesture.samples.push({ x: event.clientX, t: event.timeStamp });
            if (gesture.samples.length > 6) gesture.samples.shift();
            place(offsetOf(gesture), 'none');
        }

        function up(event: PointerEvent) {
            touches.delete(event.pointerId);
            if (!gesture || event.pointerId !== gesture.id) return;
            const done = gesture;
            gesture = null;
            hold(null);
            if (done.axis !== 'across') {
                // A tap on it: it goes on where it was going.
                if (done.axis === null && done.caught) settle();
                return;
            }
            const velocity = swipeVelocity(done.samples, event.timeStamp);
            const width = root.clientWidth;
            const by = swipeStep({
                dx: done.dx,
                from: movedOf(done),
                dy: done.dy,
                velocity,
                width,
            });
            const { hasPrevious, hasNext } = latest.current;
            if (by === 0 || (by === 1 ? !hasNext : !hasPrevious)) return settle();
            const left = offsetOf(done);
            latest.current.onStep(by);
            if (reducedMotion()) return place(0, 'none');
            // The next file comes in from where the finger left this one: from the right after a swipe left.
            place(left + by * width, 'none');
            // Laid out there before it moves, or it would start from where it is.
            root.getBoundingClientRect();
            place(0, SETTLE);
        }

        function cancel(event: PointerEvent) {
            touches.delete(event.pointerId);
            if (gesture && event.pointerId === gesture.id) drop();
        }

        // The page's own scroll is held off only for a move across, and only while it is one.
        function touchMove(event: TouchEvent) {
            if (event.touches.length > 1) return drop();
            if (gesture?.axis === 'across' && event.cancelable) event.preventDefault();
        }

        root.addEventListener('pointerdown', down);
        root.addEventListener('pointermove', move);
        root.addEventListener('pointerup', up);
        root.addEventListener('pointercancel', cancel);
        root.addEventListener('touchmove', touchMove, { passive: false });
        return () => {
            root.removeEventListener('pointerdown', down);
            root.removeEventListener('pointermove', move);
            root.removeEventListener('pointerup', up);
            root.removeEventListener('pointercancel', cancel);
            root.removeEventListener('touchmove', touchMove);
            hold(null);
            place(0, '');
        };
    }, [surface]);

    return useCallback((element: HTMLElement | null) => setSurface(element), []);
}
