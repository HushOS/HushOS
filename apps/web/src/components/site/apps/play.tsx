import { cn } from 'cn';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { hasShot, shotSrcSet, url } from '@/components/site/screenshot';
import { useTheme } from '@/components/theme/theme-provider';

/*
 * The Phone apps page's opening: press an example, and both phones show where it starts and then
 * where one press takes you. Every screen is a real capture. The second one arrives the way each
 * phone does it: the iPhone's slides in from the side, Android's fades over. The rows are buttons,
 * and pressing the chosen one plays it again. Without motion the phones go straight to the result.
 * An example is offered only where every phone shown has its pictures.
 */

type Platform = 'ios' | 'android';
type Screen = 'home' | 'folder' | 'scan' | 'letter' | 'offline' | 'pass' | 'notice' | 'shared';

const phones = {
    ios: { name: 'iPhone', width: 880, height: 1912, frame: 'aspect-[880/1912]' },
    android: { name: 'Android', width: 896, height: 1995, frame: 'aspect-[896/1995]' },
};
const alts: Record<Screen, string> = {
    home: 'Home, with your recent folders and files',
    folder: 'The Lisbon 2026 folder, with its photos',
    scan: 'The plus menu, with Scan document in it',
    letter: 'A letter from school, open as a PDF',
    offline: 'Home without a connection, with the files kept on the phone',
    pass: 'A boarding pass kept on the phone, open without a connection',
    notice: 'The lock screen: Jonas Berg shared something with you',
    shared: 'Shared, with the folder from Jonas',
};
/* How wide a phone gets: two share the stage, one alone has it to itself. */
const sizesFor = (phones: number) => (phones > 1 ? '(min-width: 62rem) 17rem, 45vw' : '17rem');

const examples = {
    trip: {
        title: 'Open a trip',
        text: 'Straight to the Lisbon photos.',
        screens: ['home', 'folder'],
        says: 'The Lisbon photos, open',
    },
    letter: {
        title: 'Scan a letter',
        text: 'It lands in your files as a PDF.',
        screens: ['scan', 'letter'],
        says: 'A letter from school, open as a PDF',
    },
    signal: {
        title: 'Lose the signal',
        text: 'What you kept opens anyway.',
        screens: ['offline', 'pass'],
        says: 'A boarding pass kept on the phone, open without a connection',
    },
    notice: {
        title: 'Get a notification',
        text: 'Apple and Google don’t learn what it says.',
        screens: ['notice', 'shared'],
        says: 'Shared, with the folder from Jonas',
    },
} satisfies Record<
    string,
    { title: string; text: string; screens: [Screen, Screen]; says: string }
>;
type Example = keyof typeof examples;

/* How long the first screen stays up. */
const PAUSE = 800;
/* The page's header, which stays on top, and a little air under it. */
const HEADER = 72;

/* One capture, in the version the theme chooses: only that one is fetched. */
function Capture({
    platform,
    screen,
    sizes,
    alt = '',
}: {
    platform: Platform;
    screen: Screen;
    sizes: string;
    /* What it shows, on the screen that is on top. */
    alt?: string;
}) {
    const { theme } = useTheme();
    const name = `${platform}-${screen}`;
    const chosen = theme === 'dark' ? `${name}-dark` : name;
    const { width, height } = phones[platform];
    return (
        <picture>
            {theme === 'system' && (
                <source
                    media="(prefers-color-scheme: dark)"
                    srcSet={shotSrcSet(`${name}-dark`, width)}
                    sizes={sizes}
                />
            )}
            <img
                src={url(chosen)}
                srcSet={shotSrcSet(chosen, width)}
                sizes={sizes}
                width={width}
                height={height}
                alt={alt}
                fetchPriority={screen === 'home' ? 'high' : undefined}
                className="size-full object-cover object-top"
            />
        </picture>
    );
}

/* What the phones show: the screen on top, how it got there, and the one it came over. */
type Shown = { screen: Screen; how?: 'start' | 'press'; under?: Screen; turn: number };

function Phone({ platform, shown, sizes }: { platform: Platform; shown: Shown; sizes: string }) {
    return (
        <div
            data-platform={platform}
            className={cn(
                'relative max-w-[270px] min-w-0 flex-1 overflow-hidden rounded-[22px] bg-black shadow-[0_0_0_5px_light-dark(#17203a,#55585f)] sm:rounded-[34px]',
                phones[platform].frame,
            )}
        >
            {shown.under && (
                <div
                    key={`${shown.turn}-under`}
                    data-how={shown.how}
                    className="phone-under absolute inset-0"
                >
                    <Capture platform={platform} screen={shown.under} sizes={sizes} />
                </div>
            )}
            <div
                key={`${shown.turn}-${shown.screen}`}
                data-how={shown.how}
                className="phone-screen absolute inset-0"
            >
                <Capture
                    platform={platform}
                    screen={shown.screen}
                    sizes={sizes}
                    alt={`${alts[shown.screen]}, on ${phones[platform].name}.`}
                />
            </div>
        </div>
    );
}

export function Play({ platforms, children }: { platforms: Platform[]; children: ReactNode }) {
    const { theme } = useTheme();
    const stage = useRef<HTMLDivElement>(null);
    const rows = useRef<HTMLUListElement>(null);
    const sizes = sizesFor(platforms.length);
    const offered = (Object.keys(examples) as Example[]).filter((key) =>
        examples[key].screens.every((screen) =>
            platforms.every((platform) => hasShot(`${platform}-${screen}`)),
        ),
    );
    const [example, setExample] = useState<Example>('trip');
    const [shown, setShown] = useState<Shown>({ screen: 'home', turn: 0 });
    const [says, setSays] = useState('');
    /* The newest press wins, however long its pictures take. */
    const turn = useRef(0);
    useEffect(() => () => void (turn.current = -1), []);

    /* Fetches a screen before it is due, at the scale the phones will ask for. */
    const fetchScreen = (screen: Screen) => {
        const dark =
            theme === 'dark' ||
            (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
        return Promise.all(
            platforms.map((platform) => {
                const image = new Image();
                image.sizes = sizes;
                image.srcset = shotSrcSet(
                    `${platform}-${screen}${dark ? '-dark' : ''}`,
                    phones[platform].width,
                );
                // A picture that fails leaves the phone's black, as an <img> would.
                return image.decode().catch(() => undefined);
            }),
        );
    };

    async function play(next: Example) {
        const mine = ++turn.current;
        const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const [first, last] = examples[next].screens;
        setExample(next);
        setSays('');
        // On a phone the rows can fill the screen: bring the result into view, as far as the pressed row allows.
        const box = stage.current!.getBoundingClientRect();
        const row = rows.current!.children[offered.indexOf(next)]!;
        const under = box.bottom - window.innerHeight;
        const room = row.getBoundingClientRect().top - HEADER;
        if (under > 0 && room > 0)
            window.scrollBy({ top: Math.min(under, room), behavior: calm ? 'auto' : 'smooth' });
        const result = fetchScreen(last);
        if (calm) {
            await result;
            if (mine !== turn.current) return;
            setShown({ screen: last, turn: mine * 2 });
        } else {
            // The pause is for looking at the first screen, so it starts once that is there.
            await fetchScreen(first);
            if (mine !== turn.current) return;
            setShown((before) =>
                before.screen === first
                    ? before
                    : { screen: first, how: 'start', under: before.screen, turn: mine * 2 },
            );
            await Promise.all([result, new Promise((resolve) => setTimeout(resolve, PAUSE))]);
            if (mine !== turn.current) return;
            setShown({ screen: last, how: 'press', under: first, turn: mine * 2 + 1 });
        }
        setSays(`${examples[next].says}.`);
    }

    return (
        <div className="grid grid-cols-1 items-end gap-x-14 gap-y-8 lg:grid-cols-2">
            <div className="lg:self-center lg:pb-16">
                {children}
                <ul
                    ref={rows}
                    aria-label="Play it on the phones"
                    className="mt-5 grid gap-0.5 sm:mt-7 sm:max-w-[460px] sm:gap-1.5"
                >
                    {offered.map((key) => (
                        <li key={key}>
                            <button
                                type="button"
                                aria-pressed={key === example}
                                onClick={() => void play(key)}
                                onPointerEnter={() =>
                                    examples[key].screens.forEach(
                                        (screen) => void fetchScreen(screen),
                                    )
                                }
                                className="play-row group w-full cursor-pointer rounded-[14px] px-3.5 pt-2.5 pb-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring sm:px-4.5 sm:pt-3 sm:pb-3.5"
                            >
                                <span className="block text-lg leading-[1.35] font-semibold tracking-[-0.02em] decoration-1 underline-offset-4 group-aria-pressed:font-extrabold group-not-aria-pressed:group-hover:underline sm:text-xl">
                                    {examples[key].title}
                                </span>
                                <span className="block text-[15px] leading-[1.4] sm:text-base">
                                    {examples[key].text}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            </div>
            <div
                ref={stage}
                className={cn(
                    'mx-auto flex w-full items-start justify-center gap-3.5 overflow-hidden px-[5px] pt-[5px] sm:gap-6',
                    platforms.length > 1
                        ? 'aspect-[1/.92] max-w-[560px]'
                        : 'aspect-[1/1.95] max-w-[220px] sm:max-w-[280px]',
                )}
            >
                {platforms.map((platform) => (
                    <Phone key={platform} platform={platform} shown={shown} sizes={sizes} />
                ))}
                <output className="sr-only">{says}</output>
            </div>
        </div>
    );
}
