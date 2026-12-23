import { cn } from 'cn';
import {
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useRef,
    useState,
    type KeyboardEvent,
    type PointerEvent,
    type Ref,
} from 'react';
import { monthAt, monthName, type GridLayout } from '@/lib/photos/layout';

/*
 * The handle at the timeline's right: dragged, it goes through the years, saying the month it is at
 * (docs/photos-design.md 4.1). It shows only while the page scrolls, or with a mouse at the page's edge: it
 * stands in for the scroll bar there. The keyboard and a screen reader reach it at any time, as a slider over
 * the months, and it shows while it has the focus.
 */

const SHOWN_MS = 1_200;
/* How far the bar stays from the screen's top and bottom. */
const EDGE = 8;

export type DateHandleRef = {
    /* The screen's top in the timeline, and its height. */
    at(top: number, height: number): void;
    /* The page scrolled. */
    moved(): void;
};

export function DateHandle({
    layout,
    onReach,
    ref,
}: {
    layout: GridLayout;
    onReach: (top: number) => void;
    ref: Ref<DateHandleRef>;
}) {
    const track = useRef<HTMLDivElement>(null);
    const thumb = useRef<HTMLDivElement>(null);
    const [height, setHeight] = useState(0);
    const [month, setMonth] = useState(0);
    const [scrolling, setScrolling] = useState(false);
    const [dragging, setDragging] = useState(false);
    const still = useRef<ReturnType<typeof setTimeout>>(undefined);
    const last = useRef({ top: 0, height: 0 });
    const aimed = useRef<{ top: number | null } | null>(null);
    /* How far down the pressed bar the finger is, so it doesn't jump to it. */
    const grip = useRef(0);

    const bar = 2.75 * layout.rem;
    const travel = (screen: number) => Math.max(1, screen - bar - 2 * EDGE);
    /* How much of the timeline is gone through, from 0 to 1. */
    const gone = () => {
        const { top, height: screen } = last.current;
        return Math.min(1, Math.max(0, top / Math.max(1, layout.height - screen)));
    };
    const stand = () => {
        const y = EDGE + gone() * travel(last.current.height);
        if (thumb.current) thumb.current.style.transform = `translateY(${y}px)`;
    };
    const place = (top: number, screen: number) => {
        last.current = { top, height: screen };
        stand();
        setHeight(screen);
        // The month beside the handle, so the first and the last are both reached; but the one gone to
        // with a key, while the page stands where that led.
        const to = aimed.current;
        if (to) to.top ??= top;
        if (to && to.top === top) return;
        aimed.current = null;
        setMonth(monthAt(layout, gone() * layout.height));
    };
    useImperativeHandle(ref, () => ({
        at: place,
        moved() {
            setScrolling(true);
            clearTimeout(still.current);
            still.current = setTimeout(() => setScrolling(false), SHOWN_MS);
        },
    }));
    useEffect(() => () => clearTimeout(still.current), []);
    // Where it was drawn, or drawn again: a scroll moves it without a draw.
    useLayoutEffect(stand);

    const now = Math.min(month, layout.months.length - 1);
    if (now < 0) return null;
    const { months } = layout;
    const go = (to: number) => {
        aimed.current = { top: null };
        setMonth(to);
        onReach(months[to]!.top);
    };
    /* The nearest month a year on or back: the same month, or the one that comes after it. */
    const aYear = (by: 1 | -1) => {
        const { year, month: number } = months[now]!;
        const at = (entry: { year: number; month: number }) => entry.year * 12 + entry.month;
        const aim = year * 12 + number - by * 12;
        if (by > 0) {
            const older = months.findIndex((entry) => at(entry) <= aim);
            return older < 0 ? months.length - 1 : older;
        }
        // Newest first: those a year later or more stand before the first that isn't.
        const nearer = months.findIndex((entry) => at(entry) < aim);
        return Math.max(0, nearer - 1);
    };
    // The browser's own keys do for a month; up is later, as it is on the page.
    function onKeyDown(event: KeyboardEvent) {
        const to = {
            PageUp: aYear(-1),
            PageDown: aYear(1),
            Home: 0,
            End: months.length - 1,
        }[event.key];
        if (to === undefined) return;
        event.preventDefault();
        go(to);
    }
    function drag(event: PointerEvent) {
        const box = track.current!.getBoundingClientRect();
        const screen = last.current.height;
        const at = (event.clientY - box.top - EDGE - grip.current) / travel(screen);
        onReach(Math.min(1, Math.max(0, at)) * Math.max(0, layout.height - screen));
    }
    const release = () => setDragging(false);

    return (
        <div
            ref={track}
            className="pointer-events-none sticky top-0 z-20 max-md:top-14"
            style={{ height, marginBottom: -height }}
        >
            <div
                // The edge itself takes a mouse; a finger there scrolls, unless the handle shows.
                data-own-drag
                className="group/date absolute inset-y-0 -right-6 w-7 max-md:right-0 md:pointer-fine:pointer-events-auto"
                onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    const from = event.clientY - thumb.current!.getBoundingClientRect().top;
                    const held = from >= 0 && from <= bar;
                    grip.current = held ? from : bar / 2;
                    setDragging(true);
                    if (!held) drag(event);
                }}
                onPointerMove={(event) => dragging && drag(event)}
                onPointerUp={release}
                onPointerCancel={release}
            >
                <div
                    // Unseen, it takes no click from the photo under it.
                    ref={thumb}
                    style={{ height: bar }}
                    className={cn(
                        'pointer-events-none absolute top-0 right-0 flex w-11 touch-none items-center justify-end pr-1.5 opacity-0 transition-opacity duration-200 group-hover/date:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none',
                        (scrolling || dragging) && 'pointer-events-auto opacity-100',
                    )}
                >
                    <input
                        type="range"
                        aria-label="Date"
                        aria-orientation="vertical"
                        aria-valuetext={monthName(months[now]!)}
                        min={0}
                        max={months.length - 1}
                        value={months.length - 1 - now}
                        onChange={(event) => go(months.length - 1 - event.target.valueAsNumber)}
                        onKeyDown={onKeyDown}
                        className="sr-only"
                    />
                    <span
                        aria-hidden="true"
                        className="pointer-events-none absolute right-10 rounded-full bg-primary px-4 py-2 text-sm font-semibold whitespace-nowrap text-primary-foreground"
                    >
                        {monthName(months[now]!)}
                    </span>
                    <span className="h-10 w-1.5 rounded-full bg-muted-foreground max-md:ring-1 max-md:ring-background group-has-focus-visible/date:outline-2 group-has-focus-visible/date:outline-offset-2 group-has-focus-visible/date:outline-solid group-has-focus-visible/date:outline-ring" />
                </div>
            </div>
        </div>
    );
}
