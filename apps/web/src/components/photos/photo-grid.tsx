import { PHOTO_THUMBNAIL } from '@hushos/crypto/photo-index';
import { cn } from 'cn';
import { ImageIcon, PlayIcon } from 'lucide-react';
import {
    memo,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
} from 'react';
import { useHoldFirstPaint, useMarkFirstRows } from '@/components/drive/first-paint';
import {
    offsetOf,
    scrollerOf,
    viewportHeight,
    type Scroller,
} from '@/components/drive/virtual-list';
import { DateHandle, type DateHandleRef } from '@/components/photos/date-handle';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { useIsMobile } from '@/hooks/use-mobile';
import {
    hasHandle,
    layoutOf,
    lengthName,
    monthName,
    photoName,
    placeOf,
    shapeOf,
    shownBetween,
    stepFrom,
    type GridLayout,
    type Step,
} from '@/lib/photos/layout';
import { pictures } from '@/lib/photos/photos';
import { usePicture } from '@/lib/photos/pictures';
import type { Photo, Photos } from '@/lib/photos/timeline';

/*
 * The timeline: months, newest first, their photos as squares. Where each stands is worked out from the
 * months (lib/photos/layout.ts), so only those on the screen, and a screen either side of it, are drawn at
 * any time. What is on the screen stays where it is as photos come and go above it.
 */

const KEYS: Record<string, Step> = {
    ArrowLeft: 'left',
    ArrowRight: 'right',
    ArrowUp: 'up',
    ArrowDown: 'down',
};
/* How often what is on the screen is asked for while it scrolls: what a fast one passes never is. */
const ASK_MS = 120;

/* What of the list the screen shows, in the list's own heights. */
type Seen = { top: number; height: number };
/* A phone's top bar lies over the page it scrolls with (routes/_authenticated/app/route.tsx). */
const TOP_BAR_REM = 3.5;
const remNow = () => Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
function seenOf(list: HTMLElement, scroller: Scroller, rem: number): Seen {
    const cover = scroller === window ? TOP_BAR_REM * rem : 0;
    return {
        top: offsetOf(list, scroller) + cover,
        height: viewportHeight(scroller) - cover,
    };
}

/* The family a photo in Yours came into: this person's own phone put it there. */
export type FamilyMark = { id: string; name: string };

export function PhotoGrid({
    photos,
    marks,
    family,
    onOpen,
}: {
    photos: Photos;
    /* Whether a family's photos stand among others here, and so wear its mark. */
    marks: boolean;
    /* The family as the server names it, once it has. */
    family: FamilyMark | null;
    onOpen: (photo: number) => void;
}) {
    const list = useRef<HTMLElement>(null);
    const handle = useRef<DateHandleRef>(null);
    const phone = useIsMobile();
    const [{ width, rem }, setSize] = useState({ width: 0, rem: 16 });
    const layout = useMemo(
        () => (width > 0 ? layoutOf(photos.months, shapeOf(width, { phone, rem })) : null),
        [photos, width, rem, phone],
    );
    const [view, setView] = useState<Seen>({ top: 0, height: 0 });
    /* The photo a key moves from, and whether it is to be focused once it's drawn. */
    const [active, setActive] = useState<string | null>(null);
    const focusing = useRef(false);
    /* The photo at the top of the screen and how far past its top the screen begins. */
    const held = useRef<{ id: string; past: number } | null>(null);
    const latest = useRef({ photos, layout });

    useLayoutEffect(() => {
        const element = list.current!;
        const measure = () => {
            const size = { width: element.clientWidth, rem: remNow() };
            setSize((now) => (now.width === size.width && now.rem === size.rem ? now : size));
        };
        const watch = new ResizeObserver(measure);
        watch.observe(element);
        measure();
        return () => watch.disconnect();
    }, []);

    const look = useCallback((scroller: Scroller) => {
        const { photos: current, layout: laid } = latest.current;
        if (!list.current || !laid) return;
        const { top, height } = seenOf(list.current, scroller, laid.rem);
        // Drawn again only as another row comes in: a screen is there on either side already.
        const step = laid.tile;
        setView((now) =>
            Math.abs(now.top - top) < step && now.height === height ? now : { top, height },
        );
        const [first] = shownBetween(laid, top, top + 1);
        const photo = first && Math.min(first.from, laid.count - 1);
        held.current =
            top > 0 && photo !== undefined
                ? { id: current.at(photo).id, past: top - placeOf(laid, photo).top }
                : null;
        handle.current?.at(top, height);
    }, []);

    // What was at the top of the screen stays there, whatever came or went above it.
    useLayoutEffect(() => {
        const before = latest.current;
        latest.current = { photos, layout };
        if (!layout || !list.current) return;
        const scroller = scrollerOf(list.current);
        const at = held.current;
        if (at && before.layout) {
            const photo = photos.indexOf(at.id);
            if (photo >= 0) {
                const by =
                    placeOf(layout, photo).top +
                    at.past -
                    seenOf(list.current, scroller, layout.rem).top;
                if (Math.abs(by) >= 1) scroller.scrollBy({ top: by, behavior: 'instant' });
            }
        }
        look(scroller);
    }, [photos, layout, look]);

    useEffect(() => {
        const element = list.current!;
        let scroller = scrollerOf(element);
        let frame = 0;
        const moved = () => {
            handle.current?.moved();
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => look(scroller));
        };
        const follow = () => {
            scroller.removeEventListener('scroll', moved);
            scroller = scrollerOf(element);
            scroller.addEventListener('scroll', moved, { passive: true });
            look(scroller);
        };
        follow();
        window.addEventListener('resize', follow, { passive: true });
        return () => {
            cancelAnimationFrame(frame);
            scroller.removeEventListener('scroll', moved);
            window.removeEventListener('resize', follow);
        };
    }, [look]);

    // The date's handle stands in for the scroll bar (date-handle.tsx), while there is one.
    const [handled, setHandled] = useState(false);
    const handles = layout !== null && hasHandle(layout, view.height, handled);
    if (handles !== handled) setHandled(handles);
    useLayoutEffect(() => {
        if (!handles) return;
        let hidden: HTMLElement | null = null;
        const show = () => hidden?.style.removeProperty('scrollbar-width');
        const hide = () => {
            show();
            const scroller = scrollerOf(list.current!);
            hidden = scroller instanceof Window ? document.documentElement : scroller;
            hidden.style.scrollbarWidth = 'none';
        };
        hide();
        // Just drawn: told where the page stands.
        look(scrollerOf(list.current!));
        window.addEventListener('resize', hide, { passive: true });
        return () => {
            show();
            window.removeEventListener('resize', hide);
        };
    }, [handles, look]);

    // The photos on the screen, asked for ahead of everything else, and again as their rows open.
    useEffect(() => {
        if (!layout) return;
        const ask = () => {
            const top = view.top;
            const near = [
                ...shownBetween(layout, top, top + view.height),
                ...shownBetween(layout, top + view.height, top + view.height * 1.5),
                ...shownBetween(layout, top - view.height / 2, top),
            ].flatMap(({ from, to }) => range(from, to));
            const once = [...new Set(near)];
            const items = once.map((photo) => photos.at(photo).id);
            for (const client of photos.clients) client.want({ items });
            pictures.want(once.flatMap((photo) => photos.row(photo) ?? []));
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const soon = () => {
            timer ??= setTimeout(() => {
                timer = undefined;
                ask();
            }, ASK_MS);
        };
        soon();
        const stops = photos.clients.map((client) => client.subscribeCatalogue(soon));
        return () => {
            clearTimeout(timer);
            for (const stop of stops) stop();
        };
    }, [photos, layout, view]);
    // The page left, nothing more is fetched for it.
    useEffect(() => () => pictures.want([]), []);

    const shown = useMemo(
        () =>
            layout ? shownBetween(layout, view.top - view.height, view.top + 2 * view.height) : [],
        [layout, view],
    );
    const drawn = shown.flatMap(({ from, to }) => range(from, to));
    // The one a key moves from is drawn wherever the page is scrolled to: focus would be lost with it.
    const activeAt = useMemo(
        () => (active === null ? -1 : photos.indexOf(active)),
        [photos, active],
    );
    if (activeAt >= 0 && !drawn.includes(activeAt)) drawn.push(activeAt);
    const first = layout && shownBetween(layout, view.top, view.top + view.height)[0]?.from;
    const stop = activeAt >= 0 ? activeAt : (first ?? 0);
    useMarkFirstRows(drawn.length);

    const reach = useCallback((top: number) => {
        const element = list.current!;
        const scroller = scrollerOf(element);
        const { top: from } = seenOf(element, scroller, latest.current.layout?.rem ?? 16);
        scroller.scrollBy({ top: top - from, behavior: 'instant' });
    }, []);
    function moveTo(photo: number) {
        if (!layout || !list.current) return;
        const { top } = placeOf(layout, photo);
        const { top: from, height } = seenOf(list.current, scrollerOf(list.current), layout.rem);
        if (top < from + layout.heading) reach(top - layout.heading);
        else if (top + layout.tile > from + height) reach(top + layout.tile - height + layout.gap);
        focusing.current = true;
        setActive(photos.at(photo).id);
    }
    useEffect(() => {
        if (!focusing.current || active === null) return;
        focusing.current = false;
        list.current
            ?.querySelector<HTMLElement>(`[data-photo="${active}"]`)
            ?.focus({ preventScroll: true });
    }, [active, activeAt]);
    function onKeyDown(event: KeyboardEvent) {
        const step = KEYS[event.key];
        if (!layout || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const to = step
            ? stepFrom(layout, stop, step)
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? layout.count - 1
                : null;
        if (to === null) return;
        event.preventDefault();
        moveTo(to);
    }

    // As they are now, without a tile being drawn again for each.
    const act = useRef({ onOpen, onKeyDown });
    useEffect(() => {
        act.current = { onOpen, onKeyDown };
    });
    const onKey = useCallback((event: KeyboardEvent) => act.current.onKeyDown(event), []);
    const press = useCallback((id: string) => {
        setActive(id);
        const photo = latest.current.photos.indexOf(id);
        if (photo >= 0) act.current.onOpen(photo);
    }, []);

    return (
        <section
            ref={list}
            aria-label="Photos"
            className="relative shrink-0"
            style={{ height: layout?.height }}
        >
            {layout && (
                <>
                    {shown.map(({ month }) => {
                        const { top, year, month: number } = layout.months[month]!;
                        return (
                            <h2
                                key={`${year}-${number}`}
                                style={{ top, height: layout.heading }}
                                className="absolute inset-x-0 flex items-end pb-2.5 text-lg leading-tight font-bold tracking-[-0.01em] max-md:px-5"
                            >
                                {monthName({ year, month: number })}
                            </h2>
                        );
                    })}
                    {drawn.map((photo) => {
                        const said = photos.at(photo);
                        return (
                            <Tile
                                key={said.id}
                                {...tileOf(layout, photo, said)}
                                familyId={marks ? said.groupId : null}
                                familyName={
                                    (said.groupId === family?.id && family?.name) ||
                                    said.family ||
                                    'Your family'
                                }
                                tabStop={photo === stop}
                                onPress={press}
                                onKey={onKey}
                            />
                        );
                    })}
                    {handles && <DateHandle ref={handle} layout={layout} onReach={reach} />}
                </>
            )}
        </section>
    );
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => from + at);
const tileOf = (layout: GridLayout, photo: number, said: Photo) => ({
    id: said.id,
    versionId: said.versionId,
    video: said.kind === 'video',
    length: said.kind === 'video' ? lengthName(said.lengthMs) : null,
    pictured: (said.marks & PHOTO_THUMBNAIL) !== 0,
    name: photoName(said.kind === 'video', said.clock),
    side: layout.tile,
    ...placeOf(layout, photo),
});

/* One photo. Plain values only, so that a row scrolled past draws nothing of the rest again. */
const Tile = memo(function Tile({
    id,
    versionId,
    video,
    length,
    pictured,
    name,
    top,
    left,
    side,
    familyId,
    familyName,
    tabStop,
    onPress,
    onKey,
}: ReturnType<typeof tileOf> & {
    /* Null for no mark. */
    familyId: string | null;
    familyName: string;
    tabStop: boolean;
    onPress: (id: string) => void;
    onKey: (event: KeyboardEvent) => void;
}) {
    const url = usePicture(pictures, versionId);
    return (
        <button
            type="button"
            data-photo={id}
            aria-label={[name, length, familyId && `in ${familyName}`].filter(Boolean).join(', ')}
            tabIndex={tabStop ? 0 : -1}
            onClick={(event) => {
                // WebKit focuses no button that is clicked, and the viewer closes onto what had the focus.
                event.currentTarget.focus({ preventScroll: true });
                onPress(id);
            }}
            onKeyDown={onKey}
            style={{ top, left, width: side, height: side }}
            className="absolute overflow-hidden bg-muted outline-none focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring max-md:focus-visible:-outline-offset-2 md:rounded-[3px]"
        >
            {url ? (
                <img
                    src={url}
                    alt=""
                    draggable={false}
                    decoding="async"
                    className="size-full object-cover"
                />
            ) : (
                !pictured && (
                    <ImageIcon
                        aria-hidden="true"
                        className="m-auto size-6 stroke-[1.75] text-muted-foreground"
                    />
                )
            )}
            {familyId && (
                <PersonAvatar
                    name={familyName}
                    seed={familyId}
                    size={20}
                    className="absolute bottom-1.5 left-1.5"
                />
            )}
            {video && (
                <span
                    aria-hidden="true"
                    className={cn(
                        'absolute right-1.5 bottom-1 text-xs font-semibold tabular-nums',
                        url
                            ? 'text-white [text-shadow:0_0_3px_rgb(0_0_0/70%),0_1px_2px_rgb(0_0_0/60%)]'
                            : 'text-muted-foreground',
                    )}
                >
                    {length ?? <PlayIcon className="mb-1 size-3.5 fill-current" />}
                </span>
            )}
        </button>
    );
});

/* The page while nothing is known yet: the tiles' places, still. */
export function PhotoSkeleton() {
    useHoldFirstPaint();
    return (
        <output
            aria-label="Loading"
            className="grid grid-cols-3 gap-0.5 pt-12 md:grid-cols-[repeat(auto-fill,minmax(112px,1fr))] md:gap-1"
        >
            {Array.from({ length: 54 }, (_, index) => (
                <span
                    key={index}
                    // A screenful: a phone's rows are of three.
                    className="aspect-square bg-muted max-md:nth-[n+25]:hidden md:rounded-[3px]"
                />
            ))}
        </output>
    );
}
