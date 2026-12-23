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
    type MouseEvent,
    type SyntheticEvent,
} from 'react';
import { CornerCheck, type Modifiers } from '@/components/drive/file-list';
import { useHoldFirstPaint, useMarkFirstRows } from '@/components/drive/first-paint';
import { NodeContextMenuItems, type MenuEntry } from '@/components/drive/node-actions';
import { selectionRoom, useRangeDrag } from '@/components/drive/range-drag';
import {
    offsetOf,
    scrollerOf,
    viewportHeight,
    type Scroller,
} from '@/components/drive/virtual-list';
import { DateHandle, type DateHandleRef } from '@/components/photos/date-handle';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import {
    hasHandle,
    layoutOf,
    lengthName,
    monthName,
    photoName,
    photoNear,
    placeOf,
    shapeOf,
    shownBetween,
    stepFrom,
    type GridLayout,
    type Step,
} from '@/lib/photos/layout';
import { pictures } from '@/lib/photos/photos';
import { usePicture } from '@/lib/photos/pictures';
import type { PhotoSelection } from '@/lib/photos/selecting';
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
    selection,
    menu,
    onMenu,
    viewing,
    onOpen,
}: {
    photos: Photos;
    selection: PhotoSelection;
    /* Whether a family's photos stand among others here, and so wear its mark. */
    marks: boolean;
    /* The family as the server names it, once it has. */
    family: FamilyMark | null;
    /* What a photo's right-click menu offers, or null for none. */
    menu: (photo: number) => MenuEntry[][] | null;
    onMenu: (open: boolean) => void;
    /* A photo is open over the grid. */
    viewing: boolean;
    onOpen: (photo: number) => void;
}) {
    const list = useRef<HTMLDivElement>(null);
    const handle = useRef<DateHandleRef>(null);
    const phone = useIsMobile();
    const [{ width, rem }, setSize] = useState({ width: 0, rem: 16 });
    const layout = useMemo(
        () => (width > 0 ? layoutOf(photos.months, shapeOf(width, { phone, rem })) : null),
        [photos, width, rem, phone],
    );
    const [view, setView] = useState<Seen>({ top: 0, height: 0 });
    /* The photo a menu is open on: one menu for them all, worked out for the one it opens on. */
    const [menuOn, setMenuOn] = useState<string | null>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    /* The photo a key moves from, and whether it is to be focused once it's drawn. */
    const [active, setActive] = useState<string | null>(null);
    const focusing = useRef(false);
    /*
     * The photo that stays where it is as others come in above it, how far past its top the screen began,
     * and where that was: the one last pressed or given the focus, or else the first on the screen. The same
     * one until somebody scrolls: what came in above it is the first then, and isn't looked at.
     */
    const held = useRef<{ id: string; past: number; top: number } | null>(null);
    const latest = useRef({ photos, layout });
    /* A finger or a button is down, and on which photo: the one a drag is over by now. */
    const pressed = useRef<{ id: string | null } | null>(null);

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

    const look = useCallback((scroller: Scroller, focused?: string) => {
        const { photos: current, layout: laid } = latest.current;
        if (!list.current || !laid) return;
        const { top, height } = seenOf(list.current, scroller, laid.rem);
        // Drawn again only as another row comes in: a screen is there on either side already.
        const step = laid.tile;
        setView((now) =>
            Math.abs(now.top - top) < step && now.height === height ? now : { top, height },
        );
        handle.current?.at(top, height);
        const onScreen = (id: string) => {
            const photo = current.indexOf(id);
            const from = photo < 0 ? -Infinity : placeOf(laid, photo).top;
            return from < top + height && from + laid.tile > top;
        };
        const under = pressed.current?.id;
        const one = focused ?? (under && onScreen(under) ? under : undefined);
        const still = held.current !== null && Math.abs(held.current.top - top) < 1;
        if (still && (!one || held.current!.id === one)) return;
        // Above the first month is the page's title.
        const from = Math.max(0, top);
        const [first] = shownBetween(laid, from, from + 1);
        const photo = one
            ? current.indexOf(one)
            : first
              ? Math.min(first.from, laid.count - 1)
              : -1;
        held.current =
            photo >= 0
                ? { id: current.idAt(photo), past: top - placeOf(laid, photo).top, top }
                : null;
    }, []);
    useEffect(() => {
        const element = list.current!;
        const onFocus = ({ target }: FocusEvent) => {
            const { photo } = (target as HTMLElement).dataset;
            if (!photo) return;
            // By Tab too: it is drawn from here on, however far it goes.
            setActive(photo);
            look(scrollerOf(element), photo);
        };
        const press = ({ target }: PointerEvent) => {
            // By its check too, which isn't in the photo's own button.
            const tile = (target as Element).closest('[data-tile]');
            const id = tile?.querySelector<HTMLElement>('[data-photo]')!.dataset.photo ?? null;
            pressed.current = { id };
            look(scrollerOf(element));
        };
        const release = () => void (pressed.current = null);
        element.addEventListener('focusin', onFocus);
        element.addEventListener('pointerdown', press);
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
        return () => {
            element.removeEventListener('focusin', onFocus);
            element.removeEventListener('pointerdown', press);
            window.removeEventListener('pointerup', release);
            window.removeEventListener('pointercancel', release);
        };
    }, [look]);

    // What is looked at stays where it is, whatever comes or goes above it. At the very top with nothing
    // begun nobody looks at one yet: the newest come in there.
    const busy = useRef(false);
    useLayoutEffect(() => {
        busy.current = viewing || menuOpen || selection.selecting;
    });
    useLayoutEffect(() => {
        const before = latest.current;
        latest.current = { photos, layout };
        if (!layout || !list.current) return;
        const scroller = scrollerOf(list.current);
        const at = held.current;
        const begun =
            busy.current ||
            pressed.current !== null ||
            list.current.contains(document.activeElement);
        const holds = at && before.layout && (at.top > 0 || begun);
        const photo = holds ? photos.indexOf(at.id) : -1;
        held.current = null;
        if (at && photo >= 0) {
            const top = placeOf(layout, photo).top + at.past;
            const by = top - seenOf(list.current, scroller, layout.rem).top;
            if (Math.abs(by) >= 1) scroller.scrollBy({ top: by, behavior: 'instant' });
            held.current = { ...at, top };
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
        const seen = seenOf(list.current, scrollerOf(list.current), layout.rem);
        const from = seen.top;
        const height = seen.height - selectionRoom();
        if (top < from + layout.heading) reach(top - layout.heading);
        else if (top + layout.tile > from + height) reach(top + layout.tile - height + layout.gap);
        focusOn(photos.idAt(photo));
    }
    /* The keys go on from this photo, once it's drawn. */
    const focusOn = useCallback((id: string) => {
        setActive(id);
        const tile = list.current?.querySelector<HTMLElement>(`[data-photo="${id}"]`);
        focusing.current = !tile;
        tile?.focus({ preventScroll: true });
    }, []);
    useEffect(() => {
        if (focusing.current && active !== null) focusOn(active);
    }, [active, activeAt, focusOn]);
    // The one with the focus gone (moved to the Trash, say), the keys go on from what is in its place.
    const stood = useRef<{ id: string; clock: number } | null>(null);
    useEffect(() => {
        const gone = stood.current;
        if (activeAt >= 0) stood.current = photos.at(activeAt);
        else if (gone && gone.id === active && document.activeElement === document.body) {
            const next = Math.min(placeFor(photos, gone), photos.count - 1);
            if (next >= 0) focusOn(photos.idAt(next));
        }
    }, [active, activeAt, photos, focusOn]);
    function onKeyDown(event: KeyboardEvent) {
        const step = KEYS[event.key];
        // The one that has the focus, however it came by it.
        const from = photos.indexOf((event.currentTarget as HTMLElement).dataset.photo!);
        if (from < 0 || !layout || event.altKey || event.ctrlKey || event.metaKey) return;
        const to = step
            ? stepFrom(layout, from, step)
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? layout.count - 1
                : null;
        if (to === null) return;
        event.preventDefault();
        if (event.shiftKey) extendTo(to, from);
        moveTo(to);
    }
    /* The range up to `photo`: from the last one pressed, or from `start` where nothing is selected. */
    function extendTo(photo: number, start = photo) {
        if (!selection.selecting) selection.begin(photos.idAt(start));
        selection.rangeTo(photos.idAt(photo));
    }
    function onPress(photo: number, { shiftKey, metaKey, ctrlKey }: Modifiers) {
        if (shiftKey) extendTo(photo);
        else if (metaKey || ctrlKey || selection.selecting) selection.toggle(photo);
        else onOpen(photo);
    }
    function onCheck(photo: number, { shiftKey }: Modifiers) {
        if (shiftKey) extendTo(photo);
        else selection.toggle(photo);
    }
    useRangeDrag(list, {
        itemAt(x, y) {
            if (!layout?.count) return null;
            const { left, top } = list.current!.getBoundingClientRect();
            return photos.idAt(photoNear(layout, x - left, y - top));
        },
        onBegin(under) {
            // The one that was pressed: others may have come in since, and moved it along its row.
            const { id: down } = pressed.current ?? {};
            const id = down && photos.indexOf(down) >= 0 ? down : under;
            // Kept drawn while it scrolls away: a finger's drag is its check's.
            setActive(id);
            selection.setDragging(true);
            selection.begin(id);
        },
        onReach(id) {
            if (pressed.current) {
                pressed.current.id = id;
                look(scrollerOf(list.current!));
            }
            selection.rangeTo(id);
        },
        onEnd(id) {
            selection.setDragging(false);
            if (photos.indexOf(id) >= 0) focusOn(id);
        },
        cover: () => TOP_BAR_REM * (layout?.rem ?? 16),
    });

    // As they are now, without a tile being drawn again for each.
    const act = useRef({ onPress, onCheck, onKeyDown });
    useEffect(() => {
        act.current = { onPress, onCheck, onKeyDown };
    });
    const onKey = useCallback((event: KeyboardEvent) => act.current.onKeyDown(event), []);
    const press = useCallback(
        (id: string, by: 'onPress' | 'onCheck', event: MouseEvent) => {
            // WebKit focuses no button that is clicked, and the viewer closes onto what had the focus.
            focusOn(id);
            const photo = latest.current.photos.indexOf(id);
            if (photo >= 0) act.current[by](photo, event);
        },
        [focusOn],
    );

    const menuAt = menuOn === null ? -1 : photos.indexOf(menuOn);
    const entries = menuAt >= 0 ? menu(menuAt) : null;
    // Asked for on one that nothing can be done with yet, or that went, it's dropped: never open later.
    if (menuOpen && !entries) setMenuOpen(false);
    useEffect(() => {
        if (!menuOpen) return;
        onMenu(true);
        return () => onMenu(false);
    }, [menuOpen, onMenu]);
    const aim = (event: SyntheticEvent) => {
        const tile = event.target instanceof Element && event.target.closest('[data-tile]');
        const id = tile ? tile.querySelector<HTMLElement>('[data-photo]')!.dataset.photo! : null;
        setMenuOn(id);
        // Between them there is none, but the browser's own.
        if (id === null) event.stopPropagation();
    };

    return (
        <ContextMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <ContextMenuTrigger
                render={<section aria-label="Photos" />}
                ref={list}
                onContextMenuCapture={aim}
                onTouchStartCapture={aim}
                className="relative block shrink-0 select-none"
                style={{ height: layout?.height }}
            >
                {layout && (
                    <>
                        {shown.map(({ month }) => {
                            const {
                                top,
                                year,
                                month: number,
                                first,
                                count,
                            } = layout.months[month]!;
                            const name = monthName({ year, month: number });
                            return (
                                <div
                                    key={`${year}-${number}`}
                                    style={{ top, height: layout.heading }}
                                    className="absolute inset-x-0 flex items-baseline-last gap-3 pb-2.5 max-md:px-5"
                                >
                                    <h2 className="self-end text-lg leading-tight font-bold tracking-[-0.01em]">
                                        {name}
                                    </h2>
                                    {selection.selecting && (
                                        <MonthCheck
                                            name={name}
                                            all={range(first, first + count).every((photo) =>
                                                selection.chosen.has(photos.idAt(photo)),
                                            )}
                                            onChange={(on) =>
                                                selection.setAll(on, first, first + count)
                                            }
                                        />
                                    )}
                                </div>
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
                                    selecting={selection.selecting}
                                    selected={selection.chosen.has(said.id)}
                                    onPress={press}
                                    onKey={onKey}
                                />
                            );
                        })}
                        {handles && <DateHandle ref={handle} layout={layout} onReach={reach} />}
                    </>
                )}
            </ContextMenuTrigger>
            <ContextMenuContent className="w-60">
                {entries && <NodeContextMenuItems entries={entries} />}
            </ContextMenuContent>
        </ContextMenu>
    );
}

/* Where a photo that is gone would stand (`timelineOf`'s order: the newest first, then by id). */
function placeFor(photos: Photos, { id, clock }: { id: string; clock: number }) {
    let [from, to] = [0, photos.count];
    while (from < to) {
        const middle = (from + to) >> 1;
        const there = photos.at(middle);
        if (there.clock > clock || (there.clock === clock && there.id < id)) from = middle + 1;
        else to = middle;
    }
    return from;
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
    selecting,
    selected,
    onPress,
    onKey,
}: ReturnType<typeof tileOf> & {
    /* Null for no mark. */
    familyId: string | null;
    familyName: string;
    tabStop: boolean;
    /* Something is: each photo is then a switch, and opens no more. */
    selecting: boolean;
    selected: boolean;
    onPress: (id: string, by: 'onPress' | 'onCheck', event: MouseEvent) => void;
    onKey: (event: KeyboardEvent) => void;
}) {
    const url = usePicture(pictures, versionId);
    const Kind = video ? PlayIcon : ImageIcon;
    const says = [name, length, familyId && `in ${familyName}`].filter(Boolean).join(', ');
    return (
        <div
            data-tile
            style={{ top, left, width: side, height: side }}
            className="group/row absolute has-[button:focus-visible]:z-10"
        >
            <button
                type="button"
                data-photo={id}
                aria-label={says}
                aria-pressed={selecting ? selected : undefined}
                tabIndex={tabStop ? 0 : -1}
                onClick={(event) => onPress(id, 'onPress', event)}
                onKeyDown={onKey}
                className="absolute inset-0 overflow-hidden bg-muted outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring max-md:focus-visible:-outline-offset-2 md:rounded-[3px]"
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
                        <Kind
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
                {video && (length || pictured) && (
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
                {selected && (
                    <span
                        aria-hidden="true"
                        className="absolute inset-0 ring-[3px] ring-primary ring-inset md:rounded-[3px]"
                    />
                )}
            </button>
            <CornerCheck
                name={says}
                checked={selected}
                revealed={selecting}
                onToggle={(event) => onPress(id, 'onCheck', event)}
                // A finger that begins on it selects, and scrolls nothing.
                className={cn(
                    'top-2 left-2 size-5 touch-none',
                    selected ? 'shadow-md' : 'border-white bg-black/25 shadow-sm',
                )}
                iconClassName="size-3"
            />
        </div>
    );
});

/* A month's photos, all or none, beside its name while selecting. */
function MonthCheck({
    name,
    all,
    onChange,
}: {
    name: string;
    all: boolean;
    onChange: (on: boolean) => void;
}) {
    const label = all ? 'Deselect all' : 'Select all';
    return (
        <button
            type="button"
            aria-label={`${label} in ${name}`}
            onClick={() => onChange(!all)}
            className="relative cursor-pointer rounded-sm text-[13px] font-semibold text-primary outline-none after:absolute after:-inset-x-2 after:-inset-y-3 hover:text-primary-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
            {label}
        </button>
    );
}

/* The page while nothing is known yet: the tiles' places, still. */
export function PhotoSkeleton() {
    useHoldFirstPaint();
    return <Squares />;
}
/* Where a page's photos will be; `after` those that are drawn already. */
export function Squares({ after = false }: { after?: boolean }) {
    return (
        <output
            aria-label="Loading"
            className={cn(
                'grid grid-cols-3 gap-0.5 md:grid-cols-[repeat(auto-fill,minmax(112px,1fr))] md:gap-1',
                after ? 'pt-0.5 md:pt-1' : 'pt-12',
            )}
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
