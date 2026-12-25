import type { DriveNode } from '@hushos/drive/client';
import { cn } from 'cn';
import { PlayIcon } from 'lucide-react';
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type MouseEvent,
    type PointerEvent,
} from 'react';
import { kindOf } from '@/lib/images/photo-value';
import { ROW_STEP, smallAt, smallUnder } from '@/lib/viewers/preview-row';
import { requestThumbnail, useHeldThumbnail } from '@/lib/viewers/thumbnails';

/*
 * The row of small pictures under an open photo (docs/photos-design.md 4.5). It scrolls as the browser
 * scrolls, and comes to rest on one.
 */

/* Where small pictures come from: a list's thumbnails, or the timeline's own (Photos). */
export type SmallPictures = {
    use: (node: DriveNode | null) => string | null;
    /* What the row shows, the nearest to its middle first. */
    want: (nodes: DriveNode[]) => void;
};
const LISTED: SmallPictures = {
    use: useHeldThumbnail,
    want: (nodes) => nodes.forEach(requestThumbnail),
};

/* Standing still so long, with no finger on it, it rests. */
const RESTS_MS = 140;
const GLIDE_MS = 240;
/* Only what stands so long is asked for. */
const ASK_MS = 120;
const stillMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
/* As Photos tells them, whether or not this browser can show the file itself. */
const kindIn = (node: DriveNode) => kindOf(node.name, node.metadata?.mime ?? '');
export const inRow = (node: DriveNode) => {
    const kind = kindIn(node);
    return kind === 'picture' || kind === 'video' ? kind : null;
};

export function PreviewRow({
    files,
    current,
    place,
    small = LISTED,
    ready,
    onOver,
    onChange,
    onPlace,
}: {
    /* Pictures and videos alone, `current` among them. */
    files: DriveNode[];
    current: DriveNode;
    place: { at: number; of: number };
    small?: SmallPictures;
    /* The photo itself is there: nothing is asked for before it. */
    ready: boolean;
    /* It slides, and this one is in its middle; null once it rests on the open one again. */
    onOver: (node: DriveNode | null) => void;
    onChange: (node: DriveNode) => void;
    /* Opens the one at a place, where `files` are only those near `current` in a longer list. */
    onPlace?: (place: number) => void;
}) {
    const row = useRef<HTMLDivElement>(null);
    const at = files.findIndex(({ id }) => id === current.id);
    const [now, setNow] = useState(at);
    const [width, setWidth] = useState(0);
    /* The row moves by itself, to the open photo: nobody slides it. */
    const led = useRef(true);
    const frame = useRef(0);
    /* Where it goes by itself, and whether it is there. */
    const goal = useRef({ to: at, there: false });
    const glide = useCallback((to: number, atOnce: boolean) => {
        const element = row.current!;
        const [from, began] = [element.scrollLeft, performance.now()];
        led.current = true;
        goal.current = { to, there: false };
        cancelAnimationFrame(frame.current);
        const go = (time: number) => {
            const part = atOnce ? 1 : Math.min(1, Math.max(0, (time - began) / GLIDE_MS));
            element.scrollLeft = from + (to * ROW_STEP - from) * (1 - (1 - part) ** 3);
            if (part < 1) frame.current = requestAnimationFrame(go);
            else goal.current.there = true;
        };
        go(began);
    }, []);
    const taken = useCallback(() => {
        led.current = false;
        cancelAnimationFrame(frame.current);
    }, []);
    const down = useRef<{ x: number; from: number; moved: boolean } | null>(null);
    const rests = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    /* It has left the open one, which is opened again only where the row rests. */
    const away = useRef(false);
    const latest = useRef({ files, current, at });
    /* Where the open one stood before, by its id: the list may be another part of the timeline since. */
    const stood = useRef({ id: current.id, at, width: 0 });

    useLayoutEffect(() => {
        const watch = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
        watch.observe(row.current!);
        setWidth(row.current!.clientWidth);
        return () => watch.disconnect();
    }, []);
    useLayoutEffect(() => {
        latest.current = { files, current, at };
        const element = row.current!;
        if (!width) return;
        const last = stood.current;
        stood.current = { id: current.id, at, width };
        // The list may be another part of the timeline since: what is in the middle stays there.
        const before = files.findIndex(({ id }) => id === last.id);
        const moved = before < 0 ? 0 : before - last.at;
        if (moved) {
            cancelAnimationFrame(frame.current);
            element.scrollLeft += moved * ROW_STEP;
            if (down.current) down.current.from += moved * ROW_STEP;
        }
        // Drawn again with the same photo open: whoever slides it goes on.
        const opened = last.id !== current.id;
        if (!opened && last.width === width && !(moved && led.current)) return;
        const far = Math.abs(element.scrollLeft / ROW_STEP - at) > 30;
        // Taken back from whoever slides it.
        if (!opened && away.current) {
            away.current = false;
            onOver(null);
        }
        glide(at, !opened || !last.width || before < 0 || far || stillMotion());
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [files, current, at, width, glide]);

    function open(node: DriveNode, to: number) {
        clearTimeout(rests.current);
        away.current = false;
        glide(to, stillMotion());
        if (node.id === latest.current.current.id) onOver(null);
        else onChange(node);
    }
    /* The one it stopped on opens, and it goes on to that one's middle. */
    function rest() {
        clearTimeout(rests.current);
        rests.current = setTimeout(() => {
            if (led.current || down.current) return;
            const { files: list } = latest.current;
            const to = Math.min(
                list.length - 1,
                Math.max(0, Math.round(row.current!.scrollLeft / ROW_STEP)),
            );
            open(list[to]!, to);
        }, RESTS_MS);
    }
    function onScroll() {
        // The router puts back how far everything was scrolled at an address, and each photo has its own.
        const { to, there } = goal.current;
        if (led.current && there && Math.abs(row.current!.scrollLeft - to * ROW_STEP) > 1)
            row.current!.scrollLeft = to * ROW_STEP;
        const pos = row.current!.scrollLeft / ROW_STEP;
        setNow(pos);
        if (led.current) return;
        const { files: list, current: opened } = latest.current;
        const over = list[Math.min(list.length - 1, Math.max(0, Math.round(pos)))]!;
        if (over.id !== opened.id) away.current = true;
        onOver(away.current ? over : null);
        rest();
    }
    useEffect(
        () => () => {
            clearTimeout(rests.current);
            cancelAnimationFrame(frame.current);
        },
        [],
    );

    useEffect(() => {
        const element = row.current!;
        // A mouse's wheel turns one way only.
        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey) return;
            taken();
            if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
            event.preventDefault();
            element.scrollLeft +=
                event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
        };
        element.addEventListener('wheel', onWheel, { passive: false });
        return () => element.removeEventListener('wheel', onWheel);
    }, [taken]);
    function onPointerDown(event: PointerEvent) {
        if (event.button !== 0) return;
        taken();
        down.current = { x: event.clientX, from: row.current!.scrollLeft, moved: false };
        // A finger scrolls it already.
        if (event.pointerType === 'mouse') row.current!.setPointerCapture(event.pointerId);
    }
    function onPointerMove(event: PointerEvent) {
        const held = down.current;
        if (!held || event.pointerType !== 'mouse') return;
        if (Math.abs(event.clientX - held.x) > 4) held.moved = true;
        if (held.moved) row.current!.scrollLeft = held.from + held.x - event.clientX;
    }
    const dragged = useRef(false);
    function onPointerUp() {
        dragged.current = down.current?.moved ?? false;
        down.current = null;
        rest();
    }
    function onClick(event: MouseEvent) {
        if (dragged.current) return;
        const { left } = row.current!.getBoundingClientRect();
        const to = smallUnder(event.clientX - left - width / 2, now, files.length);
        open(files[to]!, to);
    }

    const reach = Math.ceil(width / 2 / ROW_STEP) + 2;
    const middle = Math.round(now);
    const [first, last] = [Math.max(0, middle - reach), Math.min(files.length - 1, middle + reach)];
    const { want } = small;
    useEffect(() => {
        if (!ready || !width) return;
        const timer = setTimeout(
            () =>
                want(
                    files
                        .slice(first, last + 1)
                        .map((node, index) => ({ node, off: Math.abs(first + index - middle) }))
                        .sort((a, b) => a.off - b.off)
                        .map(({ node }) => node),
                ),
            ASK_MS,
        );
        return () => clearTimeout(timer);
    }, [ready, width, files, first, last, middle, want]);

    return (
        <div className="relative [@media(max-height:28rem)]:hidden">
            <input
                type="range"
                aria-label="Photos"
                min={1}
                max={place.of}
                value={place.at + 1}
                aria-valuetext={`${kindIn(current) === 'video' ? 'Video' : 'Photo'}, ${place.at + 1} of ${place.of}`}
                onChange={({ target }) => {
                    const to = target.valueAsNumber - 1;
                    if (onPlace) return onPlace(to);
                    const near = files[at + to - place.at];
                    if (near) onChange(near);
                }}
                className="peer sr-only"
            />
            <div
                ref={row}
                aria-hidden="true"
                onScroll={onScroll}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                // A finger that scrolls it is the browser's from there on.
                onPointerCancel={({ pointerType }) => {
                    if (pointerType !== 'touch') onPointerUp();
                    dragged.current = false;
                }}
                onTouchEnd={onPointerUp}
                onTouchCancel={onPointerUp}
                onClick={onClick}
                className="h-14 shrink-0 cursor-pointer touch-pan-x [scrollbar-width:none] overflow-x-auto overflow-y-hidden overscroll-x-contain select-none peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2 peer-focus-visible:outline-solid peer-focus-visible:outline-ring"
            >
                <div
                    className="relative h-full"
                    style={{ width: width + (files.length - 1) * ROW_STEP }}
                >
                    {files.slice(first, last + 1).map((node, index) => {
                        const { left, width: wide } = smallAt(first + index - now);
                        return (
                            <Small
                                key={node.id}
                                node={node}
                                small={small}
                                left={width / 2 + now * ROW_STEP + left}
                                width={wide}
                            />
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

function Small({
    node,
    small,
    left,
    width,
}: {
    node: DriveNode;
    small: SmallPictures;
    left: number;
    width: number;
}) {
    const url = small.use(node);
    return (
        <span
            style={{ left, width }}
            className="absolute inset-y-1 overflow-hidden rounded-[3px] bg-muted"
        >
            {url && <img src={url} alt="" draggable={false} className="size-full object-cover" />}
            {kindIn(node) === 'video' && (
                <PlayIcon
                    className={cn(
                        'absolute inset-0 m-auto size-4 fill-current',
                        url ? 'text-white drop-shadow-sm' : 'text-muted-foreground',
                    )}
                />
            )}
        </span>
    );
}

/* In the photo's place while the row slides: the small picture alone, as large as it will be. */
export function SlidOver({ node, small = LISTED }: { node: DriveNode; small?: SmallPictures }) {
    const url = small.use(node);
    return (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4 sm:p-6">
            {url ? (
                <img src={url} alt="" className="size-full rounded-sm object-contain" />
            ) : (
                <span className="aspect-square h-1/2 max-w-full rounded-sm bg-muted" />
            )}
        </div>
    );
}
