import { cn } from 'cn';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Dots } from '@/components/site/dots';
import { container, H2, section, sectionHeading, TextLink } from '@/components/site/site';

/*
 * "One lease, four places.": the same page on your device, on our server, on Jonas's phone, and
 * the kit that gets you back in. On our server it is covered with dots from the top, once, when
 * the row comes into view; without motion it is covered from the start.
 */

const PAGE =
    'h-49 w-37.5 [clip-path:polygon(0_0,78%_0,100%_17%,100%_100%,0_100%)] max-sm:h-32 max-sm:w-24.5';

function Lease() {
    return (
        <div
            className={cn(
                PAGE,
                'relative border border-[#cfd5e6] bg-white px-4 py-6.5 text-[10px] leading-normal text-[#17203a] max-sm:px-2.5 max-sm:py-4 max-sm:text-[7px] dark:bg-[#ecedf1]',
            )}
        >
            <span className="absolute top-0 right-0 h-[17%] w-[22%] bg-[#b9c4ea] [clip-path:polygon(0_0,100%_100%,0_100%)]" />
            <b className="mb-1.5 block text-xs leading-tight max-sm:text-[9px]">Flat lease</b>
            12 Harbour Street
            {[100, 80, 100, 60].map((width, index) => (
                <Rule key={index} width={width} />
            ))}
            Rent due on the 1st
            {[100, 70].map((width, index) => (
                <Rule key={index} width={width} />
            ))}
        </div>
    );
}
const Rule = ({ width }: { width: number }) => (
    <span
        className="my-[7px] block h-1 rounded-full bg-[#cfd5e6] max-sm:my-1 max-sm:h-0.5"
        style={{ width: `${width}%` }}
    />
);

const STRIPS = 18;

function LockedLease() {
    const root = useRef<HTMLDivElement>(null);
    /* 'still' is how the server draws it: covered. Only a page that will play it uncovers it first. */
    const [play, setPlay] = useState<'still' | 'waiting' | 'playing'>('still');
    useEffect(() => {
        const element = root.current;
        if (!element || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        // Already on screen: uncovering it now would be a flash, not a lock.
        if (element.getBoundingClientRect().top < window.innerHeight) return;
        setPlay('waiting');
        const observer = new IntersectionObserver(
            (entries) => {
                if (!entries.some((entry) => entry.isIntersecting)) return;
                observer.disconnect();
                setPlay('playing');
            },
            { threshold: 0.9 },
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    return (
        <div ref={root} className={cn(PAGE, 'relative')}>
            <Lease />
            {Array.from({ length: STRIPS }, (_, strip) => (
                <div
                    key={strip}
                    className={cn(
                        'lease-strip id-navy absolute inset-x-0',
                        play === 'waiting' && 'opacity-0',
                        play === 'playing' && 'covered',
                    )}
                    style={
                        {
                            '--i': strip,
                            top: `${(strip / STRIPS) * 100}%`,
                            // A hair taller than its share, so no seam shows between two.
                            height: `${100 / STRIPS + 0.2}%`,
                        } as CSSProperties
                    }
                >
                    <Dots seed={strip + 3} cols={14} rows={1} className="size-full" />
                </div>
            ))}
        </div>
    );
}

const Person = ({ children, className }: { children: string; className: string }) => (
    <span
        className={cn(
            'absolute -right-3.5 bottom-3.5 grid size-10 place-items-center rounded-full text-sm font-bold ring-3 ring-background max-sm:-right-2 max-sm:size-8 max-sm:text-xs',
            className,
        )}
    >
        {children}
    </span>
);

/* The recovery kit as it is saved: a title and twenty-four numbered words, the words left out. */
function Kit() {
    return (
        <div className="h-49 w-37.5 border border-[#cfd5e6] bg-white p-3.5 font-mono text-[7px] leading-normal text-[#17203a] max-sm:h-32 max-sm:w-24.5 max-sm:p-2 max-sm:text-[5px]">
            <p className="mb-2.5 text-[13px] font-semibold tracking-[0.12em] text-[#2c428e] max-sm:mb-1.5 max-sm:text-[9px]">
                RECOVERY
            </p>
            <ol className="grid grid-flow-col grid-cols-2 grid-rows-12 gap-x-2">
                {Array.from({ length: 24 }, (_, index) => (
                    <li key={index} className="whitespace-pre">
                        {String(index + 1).padStart(2, ' ')}. ······
                    </li>
                ))}
            </ol>
        </div>
    );
}

const places: { title: string; text: string; figure: ReactNode }[] = [
    {
        title: 'You add it',
        text: 'Your phone or computer locks it before it goes anywhere. The key is made there and stays with you.',
        figure: (
            <>
                <Lease />
                <Person className="bg-[#f6e3c5] text-[#6b4a12]">ML</Person>
            </>
        ),
    },
    {
        title: 'We keep it',
        text: 'What reaches us is scrambled. We can store it and hand it back. We can’t open it, and neither can anyone who breaks in.',
        figure: <LockedLease />,
    },
    {
        title: 'Jonas opens it',
        text: 'Sharing gives the one person you chose a key of their own, from your device to theirs.',
        figure: (
            <>
                <Lease />
                <Person className="bg-[#eadff3] text-[#54357a]">JB</Person>
            </>
        ),
    },
    {
        title: 'You get back in',
        text: 'Forget your password, and the recovery kit you saved still opens it. Without the kit nobody can, us included.',
        figure: <Kit />,
    },
];

export function OneLease() {
    return (
        <section className={cn(section, 'pt-0 sm:pt-0')}>
            <div className={container}>
                <H2 className={sectionHeading}>One lease, four places.</H2>
                <ol className="mt-8 grid gap-x-9 gap-y-7 sm:mt-11 sm:grid-cols-2 lg:grid-cols-4">
                    {places.map(({ title, text, figure }) => (
                        <li
                            key={title}
                            className="max-sm:grid max-sm:grid-cols-[98px_1fr] max-sm:gap-x-6"
                        >
                            <figure
                                aria-hidden="true"
                                className="relative mb-6.5 w-fit max-sm:mb-0 max-sm:self-start"
                            >
                                {figure}
                            </figure>
                            <div>
                                <h3 className="mb-2 text-[21px] leading-snug font-bold">{title}</h3>
                                <p className="text-base leading-[1.55] text-pretty text-muted-foreground">
                                    {text}
                                </p>
                            </div>
                        </li>
                    ))}
                </ol>
                <TextLink
                    to="/security"
                    className="mt-8.5 min-h-8 text-[17px] pointer-coarse:min-h-11"
                >
                    How we protect your files
                </TextLink>
            </div>
        </section>
    );
}
