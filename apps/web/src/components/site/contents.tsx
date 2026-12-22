import { cn } from 'cn';
import { ChevronDownIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

/* Section ids and titles, in page order. */
type Items = Record<string, string>;

/*
 * The contents: a fold at the top on a phone, a list that stays in view on the
 * left on a wide screen, marking the section being read.
 */
export function Contents({ items }: { items: Items }) {
    const ids = Object.keys(items);
    const [current, setCurrent] = useState(ids[0]);

    useEffect(() => {
        const ids = Object.keys(items);
        let frame = 0;
        // The section being read is the last one whose top has passed under the header.
        const update = () => {
            frame = 0;
            const atEnd =
                window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
            let reading = ids[0];
            for (const id of ids) {
                const top = document.getElementById(id)?.getBoundingClientRect().top;
                if (top !== undefined && (top <= 140 || atEnd)) reading = id;
            }
            setCurrent(reading);
        };
        const onScroll = () => {
            if (!frame) frame = requestAnimationFrame(update);
        };
        update();
        window.addEventListener('scroll', onScroll, { passive: true });
        return () => {
            window.removeEventListener('scroll', onScroll);
            cancelAnimationFrame(frame);
        };
    }, [items]);

    const links = (spacing: string) =>
        ids.map((id) => (
            <a
                key={id}
                href={`#${id}`}
                // On a phone, picking a section folds the list away again.
                onClick={(event) => event.currentTarget.closest('details')?.removeAttribute('open')}
                aria-current={current === id ? 'location' : undefined}
                className={cn(
                    spacing,
                    'rounded-xs leading-snug outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring',
                    current === id
                        ? 'font-bold text-foreground'
                        : 'text-muted-foreground hover:text-foreground',
                )}
            >
                {items[id]}
            </a>
        ));

    return (
        <>
            <details className="group mb-10 border-y border-rule lg:hidden">
                <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-4 text-[15px] font-bold outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                    On this page
                    <ChevronDownIcon
                        className="size-5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                        strokeWidth={2.2}
                        aria-hidden="true"
                    />
                </summary>
                <nav aria-label="On this page" className="flex flex-col pb-4 text-[15px]">
                    {links('py-2.5')}
                </nav>
            </details>
            <nav
                aria-label="On this page"
                className="sticky top-24 hidden flex-col gap-0.5 text-sm lg:flex"
            >
                <p className="pb-2 font-bold">On this page</p>
                {links('py-1.5')}
            </nav>
        </>
    );
}
