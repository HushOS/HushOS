import { useMatches } from '@tanstack/react-router';
import { cn } from 'cn';
import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { useIsMobile } from '@/hooks/use-mobile';

/*
 * A page's title. At a phone's width it sits in the app's top bar, beside the menu button; wider,
 * at the head of the page. It is one heading either way: on a phone the page's own h1 stays, seen
 * by a screen reader only, and the bar draws its words.
 */
type Bar = {
    /* What the page on screen calls itself; null until one has said. */
    title: string | null;
    /* Whose title it is, so a page leaving never clears the next one's. */
    owner: symbol | null;
    /* The bar's own place for a way back or an action on the title. */
    before: HTMLElement | null;
    after: HTMLElement | null;
    end: HTMLElement | null;
    /* The drawn title itself, which a phone's width shows in place of the h1. */
    words: HTMLElement | null;
};
const useBar = create<Bar>(() => ({
    title: null,
    owner: null,
    before: null,
    after: null,
    end: null,
    words: null,
}));

/* The title as the bar draws it: what a page's heading answers to, a drag, has to be on both. */
export const useBarWords = () => useBar((state) => state.words);

/* useLayoutEffect warns on the server, where nothing is laid out. */
const useBrowserLayoutEffect = typeof window === 'undefined' ? () => {} : useLayoutEffect;

/* The h1. `bar={false}` where another title on the page is the one a phone shows. */
export function PageTitle({
    className,
    bar = true,
    children,
    ...props
}: ComponentProps<'h1'> & { bar?: boolean }) {
    const heading = useRef<HTMLHeadingElement>(null);
    const owner = useRef(Symbol('page title'));
    // Read from the heading, so a title of any shape (a tag with its colour) gives its words.
    useBrowserLayoutEffect(() => {
        if (!bar) return;
        const title = heading.current?.textContent ?? '';
        const now = useBar.getState();
        if (now.title !== title || now.owner !== owner.current)
            useBar.setState({ title, owner: owner.current });
    });
    useBrowserLayoutEffect(() => {
        const mine = owner.current;
        return () => {
            if (useBar.getState().owner === mine) useBar.setState({ title: null, owner: null });
        };
    }, []);
    return (
        <h1 ref={heading} className={cn(className, bar && 'max-md:sr-only')} {...props}>
            {children}
        </h1>
    );
}

/* What stands beside the title (a way back, Rename): in the bar with it on a phone. */
export function BesideTitle({ side, children }: { side: 'before' | 'after'; children: ReactNode }) {
    const phone = useIsMobile();
    const slot = useBar((state) => state[side]);
    if (!children) return null;
    return phone && slot ? createPortal(children, slot) : children;
}

/*
 * The page's actions: on a phone in the bar, at its end, while they fit beside the whole title, and
 * otherwise in a row under it. The room is the same wherever they are, so they never flip back.
 */
export function TitleActions({ children }: { children: ReactNode }) {
    const phone = useIsMobile();
    const end = useBar((state) => state.end);
    const row = useRef<HTMLDivElement>(null);
    const [fits, setFits] = useState(false);
    useBrowserLayoutEffect(() => {
        const actions = row.current;
        if (!phone || !end || !actions) return;
        const bar = end.parentElement!;
        const words = bar.querySelector<HTMLElement>('[data-bar-title]')!;
        const measure = () => {
            const items = [...actions.children] as HTMLElement[];
            if (!items.length) return setFits(false);
            // Not laid out yet: the drive hides a page until it is ready to be seen whole.
            if (items.some((item) => item.offsetWidth === 0)) return;
            const wide = items.reduce((sum, item) => sum + item.offsetWidth + GAP, 0);
            const beside = [...bar.querySelectorAll<HTMLElement>('[data-bar-slot] > *')]
                .filter((item) => !end.contains(item))
                .reduce((sum, item) => sum + item.offsetWidth + GAP, 0);
            setFits(words.scrollWidth + beside + wide + GAP <= bar.clientWidth);
        };
        measure();
        const watch = new ResizeObserver(measure);
        watch.observe(bar);
        watch.observe(words);
        for (const item of actions.children) watch.observe(item);
        return () => watch.disconnect();
    });
    const inBar = phone && end !== null && fits;
    const actions = (
        <div
            ref={row}
            className={cn(
                'flex min-w-0 items-center gap-2 empty:hidden',
                inBar ? 'shrink-0' : 'flex-wrap max-md:pt-2',
            )}
        >
            {children}
        </div>
    );
    return inBar ? createPortal(actions, end) : actions;
}
const GAP = 8;

/* Before a page has drawn its title (it is loading, or the drive is locked): its place's name. */
const ROUTE_TITLES: Record<string, string> = { Drive: 'My files' };

/* The title in the app's top bar. */
export function BarTitle() {
    const own = useBar((state) => state.title);
    const route = useMatches({
        select: (matches) => {
            for (let at = matches.length - 1; at >= 0; at--) {
                const meta = matches[at]!.meta as ({ title?: string } | undefined)[] | undefined;
                const title = meta?.find((tag) => tag?.title)?.title;
                if (title) return title.replace(/ · HushOS$/, '');
            }
            return '';
        },
    });
    const title = own ?? ROUTE_TITLES[route] ?? route;
    return (
        <div className="flex min-w-0 flex-1 items-center gap-1 md:hidden">
            <span ref={keepBefore} data-bar-slot className="contents" />
            {/*
             * Drawn, not written: the page's h1 is the text, so nothing reads or finds the title
             * twice.
             */}
            <span
                ref={keepWords}
                aria-hidden="true"
                data-bar-title={title}
                className="min-w-0 truncate text-[17px] leading-tight font-bold tracking-[-0.01em] before:content-[attr(data-bar-title)]"
            />
            <span ref={keepAfter} data-bar-slot className="contents" />
            <span ref={keepEnd} data-bar-slot className="ml-auto flex shrink-0 empty:hidden" />
        </div>
    );
}
const keepBefore = (before: HTMLElement | null) => useBar.setState({ before });
const keepAfter = (after: HTMLElement | null) => useBar.setState({ after });
const keepEnd = (end: HTMLElement | null) => useBar.setState({ end });
const keepWords = (words: HTMLElement | null) => useBar.setState({ words });
