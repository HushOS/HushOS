import { useEffect, useRef, type RefObject } from 'react';

/*
 * Two fingers over the photos, on a touch screen or a trackpad: Safari tells of a trackpad's as gestures of
 * its own, every other browser as a wheel with Ctrl held. The browser's own zoom keeps its keys and the
 * rest of the page.
 */
export type Pinch = {
    /* Held at a point of the screen; again where the fingers are others. False where there is nothing to hold. */
    onHold: (x: number, y: number) => boolean;
    /* Moved to there, and spread by so much more. */
    onMove: (x: number, y: number, by: number) => void;
    onEnd: () => void;
};

/* A wheel doesn't say when it ends. */
const WHEEL_ENDS_MS = 160;
/* A mouse's own wheel comes in steps of a hundred or more, a trackpad's in ones and tens. */
const WHEEL_MOST = 25;
type Gesture = Event & { scale: number; clientX: number; clientY: number };

export function usePinch(root: RefObject<HTMLElement | null>, pinch: Pinch) {
    const latest = useRef(pinch);
    useEffect(() => {
        latest.current = pinch;
    });
    useEffect(() => {
        const element = root.current;
        if (!element) return;
        let by: 'wheel' | 'gesture' | 'touch' | null = null;
        let last = 1;
        let ends: ReturnType<typeof setTimeout> | undefined;
        const end = () => {
            clearTimeout(ends);
            by = null;
            latest.current.onEnd();
        };

        const onWheel = (event: WheelEvent) => {
            if (!event.ctrlKey) return;
            event.preventDefault();
            if (by && by !== 'wheel') return;
            const { clientX: x, clientY: y } = event;
            if (!by && !latest.current.onHold(x, y)) return;
            by = 'wheel';
            const turned = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
            const capped = Math.max(-WHEEL_MOST, Math.min(WHEEL_MOST, turned));
            latest.current.onMove(x, y, Math.exp(-capped / 100));
            clearTimeout(ends);
            ends = setTimeout(end, WHEEL_ENDS_MS);
        };

        const onGestureStart = (event: Event) => {
            event.preventDefault();
            const { clientX, clientY, scale } = event as Gesture;
            if (by || !latest.current.onHold(clientX, clientY)) return;
            by = 'gesture';
            last = scale;
        };
        const onGestureChange = (event: Event) => {
            event.preventDefault();
            if (by !== 'gesture') return;
            const { clientX, clientY, scale } = event as Gesture;
            latest.current.onMove(clientX, clientY, scale / last);
            last = scale;
        };
        const onGestureEnd = (event: Event) => {
            event.preventDefault();
            if (by === 'gesture') end();
        };

        const fingers = ({ touches: [one, other] }: TouchEvent) => ({
            x: (one!.clientX + other!.clientX) / 2,
            y: (one!.clientY + other!.clientY) / 2,
            apart: Math.max(
                1,
                Math.hypot(one!.clientX - other!.clientX, one!.clientY - other!.clientY),
            ),
        });
        /* Until the last finger is up: the one that stays neither scrolls nor presses. */
        let touched = false;
        const onTouch = (event: TouchEvent) => {
            if (event.touches.length > 1 && (!by || by === 'touch')) {
                const { x, y, apart } = fingers(event);
                if (latest.current.onHold(x, y)) {
                    by = 'touch';
                    touched = true;
                    last = apart;
                }
            } else if (by === 'touch') end();
            if (touched && event.cancelable) event.preventDefault();
            if (!event.touches.length) {
                touched = false;
                leave();
            }
        };
        const onTouchMove = (event: TouchEvent) => {
            if (!touched) return;
            if (event.cancelable) event.preventDefault();
            if (by !== 'touch') return;
            const { x, y, apart } = fingers(event);
            latest.current.onMove(x, y, apart / last);
            last = apart;
        };

        /*
         * A finger is told of where it came down, and nowhere else once that photo is drawn no more, as
         * happens when others take its place: so it is listened to there. Told twice, nothing moves twice.
         */
        const pressed = new Set<EventTarget>();
        const heardThere = { touchmove: onTouchMove, touchend: onTouch, touchcancel: onTouch };
        const onDown = (event: TouchEvent) => {
            for (const { target } of event.changedTouches) {
                pressed.add(target);
                for (const [name, listener] of Object.entries(heardThere))
                    target.addEventListener(name, listener as EventListener, { passive: false });
            }
            onTouch(event);
        };
        const leave = () => {
            for (const target of pressed)
                for (const [name, listener] of Object.entries(heardThere))
                    target.removeEventListener(name, listener as EventListener);
            pressed.clear();
        };

        const heard: [string, (event: never) => void][] = [
            ['wheel', onWheel],
            ['gesturestart', onGestureStart],
            ['gesturechange', onGestureChange],
            ['gestureend', onGestureEnd],
            ['touchstart', onDown],
        ];
        for (const [name, listener] of heard)
            element.addEventListener(name, listener as EventListener, { passive: false });
        return () => {
            clearTimeout(ends);
            leave();
            for (const [name, listener] of heard)
                element.removeEventListener(name, listener as EventListener);
        };
    }, [root]);
}
