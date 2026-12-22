import { ChevronsLeftRightIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { dotsPath } from '@/components/site/dots';
import { shotSrcSet, url } from '@/components/site/screenshot';
import { useTheme } from '@/components/theme/theme-provider';

/*
 * The front page's line: one folder in the app, and what our server holds of it, with a line
 * between them to drag. Our side is drawn in the picture's own places, so each photo's dots lie
 * over that photo. It says only that things are locked: what we do know is the list under it. The line is a real slider, so the arrow keys, Home and End move it, and a
 * finger still scrolls the page past it. The first time it is seen it moves a short way and back,
 * once, so people know it can; anything they do stops that.
 */

const REST = 56;

/* Four fields of dots, each also used upside down, so twelve photos don't look alike. */
const FIELD = { cols: 24, rows: 18 };
const FIELDS = [11, 23, 37, 41].map((seed) => dotsPath(seed, FIELD.cols, FIELD.rows));

function Photo({
    index,
    x,
    y,
    width,
    ids,
}: {
    index: number;
    x: number;
    y: number;
    width: number;
    ids: string;
}) {
    const scale = width / (FIELD.cols * 10);
    const height = FIELD.rows * 10 * scale;
    const turn = index % 8 > 3 ? `rotate(180 ${FIELD.cols * 5} ${FIELD.rows * 5})` : undefined;
    return (
        <>
            <g transform={`translate(${x} ${y}) scale(${scale})`}>
                <use href={`#${ids}-${index % 4}`} transform={turn} />
            </g>
            <text x={x + 4} y={y + height + 22} fontSize={13}>
                Locked
            </text>
        </>
    );
}

const WIDE = Array.from({ length: 12 }, (_, index) => ({
    x: [273, 471, 670, 868, 1067][index % 5]!,
    y: 183 + Math.floor(index / 5) * 204,
}));
const TALL = [
    { x: 17, y: 255 },
    { x: 227, y: 255 },
    { x: 17, y: 460 },
    { x: 227, y: 460 },
    { x: 17, y: 664 },
    { x: 227, y: 664 },
];
const text = { fill: 'currentColor', className: 'size-full font-mono' };

function OursWide({ ids }: { ids: string }) {
    return (
        <svg viewBox="0 0 1280 800" {...text}>
            <defs>
                {FIELDS.map((d, index) => (
                    <path
                        key={index}
                        id={`${ids}-${index}`}
                        d={d}
                        stroke="currentColor"
                        strokeWidth={6.2}
                        strokeLinecap="round"
                    />
                ))}
            </defs>
            <text x={273} y={108} fontSize={22} fontWeight={600}>
                A folder, name locked
            </text>
            {WIDE.map((place, index) => (
                <Photo key={index} index={index} {...place} width={170} ids={ids} />
            ))}
        </svg>
    );
}

function OursTall({ ids }: { ids: string }) {
    return (
        <svg viewBox="0 0 440 900" {...text}>
            <defs>
                {FIELDS.map((d, index) => (
                    <path
                        key={index}
                        id={`${ids}-${index}`}
                        d={d}
                        stroke="currentColor"
                        strokeWidth={6.2}
                        strokeLinecap="round"
                    />
                ))}
            </defs>
            <text x={20} y={90} fontSize={19} fontWeight={600}>
                A folder, name locked
            </text>
            {TALL.map((place, index) => (
                <Photo key={index} index={index} {...place} width={196} ids={ids} />
            ))}
        </svg>
    );
}

const GRID = { name: 'drive-grid', width: 2560, sizes: '(min-width: 72rem) 68rem, 100vw' };
const PHONE = { name: 'ios-folder', width: 880, sizes: '22rem' };
const WIDE_SCREEN = '(min-width: 48rem)';

/* One picture out of four: the screen's width and the theme choose, and only that one is fetched. */
function Yours() {
    const { theme } = useTheme();
    const source = ({ name, width, sizes }: typeof GRID, suffix: string, media?: string) => (
        <source media={media} srcSet={shotSrcSet(`${name}${suffix}`, width)} sizes={sizes} />
    );
    const dark = '(prefers-color-scheme: dark)';
    const chosen = theme === 'dark' ? '-dark' : '';
    return (
        <picture>
            {theme === 'system' && source(GRID, '-dark', `${WIDE_SCREEN} and ${dark}`)}
            {theme === 'system' && source(PHONE, '-dark', dark)}
            {source(GRID, chosen, WIDE_SCREEN)}
            <img
                src={url(`${PHONE.name}${chosen}`)}
                srcSet={shotSrcSet(`${PHONE.name}${chosen}`, PHONE.width)}
                sizes={PHONE.sizes}
                alt="A HushOS folder called Lisbon 2026, with twelve holiday photos, their names and their sizes."
                fetchPriority="high"
                draggable={false}
                className="absolute inset-x-0 top-0 h-auto w-full"
            />
        </picture>
    );
}

const ease = (time: number) => (time < 0.5 ? 4 * time ** 3 : 1 - (-2 * time + 2) ** 3 / 2);

export function Line() {
    const ids = useId();
    const howId = useId();
    const root = useRef<HTMLDivElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const frame = useRef<HTMLDivElement>(null);
    /* Where a finger came down, until it is clear whether it is dragging the line or scrolling. */
    const down = useRef<{ x: number; y: number } | null>(null);
    /* True once someone has touched the line: it never moves by itself again. */
    const touched = useRef(false);
    const [at, setAt] = useState(REST);

    /* The line follows a style, not a render, so it keeps up with a finger. */
    const placed = useRef(REST);
    const place = (value: number) => {
        placed.current = value;
        root.current?.style.setProperty('--x', String(value));
    };
    function move(value: number) {
        touched.current = true;
        const next = Math.max(0, Math.min(100, value));
        place(next);
        setAt(next);
    }
    /* Stops the opening movement where it is, and gives the slider that place as its value. */
    const hold = () => {
        if (!touched.current) move(Math.round(placed.current));
    };
    const follow = (event: PointerEvent) => {
        const box = frame.current!.getBoundingClientRect();
        move(((event.clientX - box.left) / box.width) * 100);
    };

    useEffect(() => {
        const element = frame.current;
        if (!element || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        let request = 0;
        const observer = new IntersectionObserver(
            (entries) => {
                if (!entries.some((entry) => entry.isIntersecting)) return;
                observer.disconnect();
                const start = performance.now() + 350;
                const step = (now: number) => {
                    if (touched.current) return;
                    const time = Math.max(0, Math.min(1, (now - start) / 1_300));
                    place(REST - 13 * (time < 0.5 ? ease(time * 2) : 1 - ease(time * 2 - 1)));
                    if (time < 1) request = requestAnimationFrame(step);
                };
                request = requestAnimationFrame(step);
            },
            { threshold: 0.35 },
        );
        observer.observe(element);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(request);
        };
    }, []);

    return (
        <div ref={root} className="group/line" style={{ '--x': REST } as CSSProperties}>
            {/* On the band the page draws behind the window (id-band). */}
            <div className="id-band flex justify-between pb-3 font-bold">
                <span>What you see</span>
                <span>What we have</span>
            </div>
            <input
                ref={input}
                type="range"
                min={0}
                max={100}
                value={Math.round(at)}
                aria-label="The line between what you see and what we have"
                aria-describedby={howId}
                aria-valuetext={
                    at < 4
                        ? 'Only our side'
                        : at > 96
                          ? 'Only your side'
                          : `${Math.round(at)} percent your side`
                }
                onKeyDown={hold}
                onChange={(event) => move(Number(event.target.value))}
                className="sr-only"
            />
            <div
                ref={frame}
                onPointerDown={(event) => {
                    // A second finger is a pinch, which is the browser's.
                    if (!event.isPrimary) return;
                    hold();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    if (event.pointerType === 'mouse') follow(event);
                    else down.current = { x: event.clientX, y: event.clientY };
                    input.current?.focus({ preventScroll: true });
                }}
                onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    if (down.current) {
                        const across = Math.abs(event.clientX - down.current.x);
                        const along = Math.abs(event.clientY - down.current.y);
                        if (across < 6 || across < along) return;
                        down.current = null;
                    }
                    follow(event);
                }}
                onPointerUp={(event) => {
                    // A tap puts the line there; the browser cancels a scroll instead of lifting it.
                    down.current = null;
                    follow(event);
                }}
                onPointerCancel={() => (down.current = null)}
                className="@container relative aspect-[440/900] cursor-ew-resize touch-pan-y touch-pinch-zoom overflow-hidden rounded-[30px] bg-white shadow-overlay select-none max-md:mx-auto max-md:max-w-[350px] md:aspect-[1280/800] md:rounded-2xl dark:bg-black"
            >
                <Yours />
                <div
                    aria-hidden="true"
                    className="id-navy pointer-events-none absolute inset-0 translate-x-[calc(var(--x)*1cqw)] overflow-hidden"
                >
                    <div className="absolute inset-0 -translate-x-[calc(var(--x)*1cqw)]">
                        <div className="size-full max-md:hidden">
                            <OursWide ids={`${ids}-w`} />
                        </div>
                        <div className="size-full md:hidden">
                            <OursTall ids={`${ids}-t`} />
                        </div>
                    </div>
                </div>
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-0 w-0 translate-x-[calc(var(--x)*1cqw)] forced-color-adjust-none"
                >
                    <span className="absolute inset-y-0 -left-[1.5px] w-[3px] bg-[#ffcf4a]" />
                    <span className="absolute top-1/2 -left-6 grid size-12 -translate-y-1/2 place-items-center rounded-full bg-[#ffcf4a] text-[#17203a] shadow-overlay group-has-[input:focus-visible]/line:shadow-[0_0_0_3px_#17203a,0_0_0_6px_#fff]">
                        <ChevronsLeftRightIcon className="size-6" strokeWidth={2.2} />
                    </span>
                </div>
            </div>
            <p id={howId} className="sr-only">
                The same folder from both sides. On yours, twelve photos with their names. On ours,
                every photo and every name is locked. Use the left and right arrow keys to move the
                line. Home shows only our side, End only yours.
            </p>
        </div>
    );
}
