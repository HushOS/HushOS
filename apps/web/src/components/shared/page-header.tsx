import type { ReactNode } from 'react';
import { cn } from 'cn';
import { BesideTitle, PageTitle, TitleActions } from '@/components/app/page-title';

/*
 * A page's title row, as Files draws its folder path: the title large, the page's
 * actions on the right, and a sentence of context under it when the page needs one.
 * Nothing sits above the title: no eyebrow label.
 * `back` sits before the title, a way up to where the page was reached from; `titleAction`
 * right beside it, for an action on the thing it names (Rename).
 *
 * At a phone's width the title, and what stands beside it, are in the app's top bar
 * (components/app/page-title.tsx), and so are the actions while they fit beside it; otherwise
 * they stay here, under it, with the sentence.
 */
export function PageHeader({
    title,
    back,
    titleAction,
    description,
    children,
    bar = true,
    className,
}: {
    title: ReactNode;
    back?: ReactNode;
    titleAction?: ReactNode;
    description?: ReactNode;
    children?: ReactNode;
    /* False where another title on the page is the one a phone's top bar shows. */
    bar?: boolean;
    className?: string;
}) {
    return (
        <div
            className={cn(
                'flex flex-col gap-1 px-5 pt-1 pb-3 max-md:gap-1 sm:px-8 md:pb-6',
                className,
            )}
        >
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                <div className="flex min-w-0 items-center gap-1 max-md:contents">
                    <BesideTitle side="before">{back}</BesideTitle>
                    <PageTitle
                        bar={bar}
                        className="flex min-h-11 min-w-0 items-center text-xl leading-tight font-extrabold tracking-[-0.03em] wrap-anywhere sm:text-[28px]"
                    >
                        {title}
                    </PageTitle>
                    <BesideTitle side="after">{titleAction}</BesideTitle>
                </div>
                {children && <TitleActions>{children}</TitleActions>}
            </div>
            {description && (
                <p className="max-w-[43.1em] text-[15px] leading-relaxed text-muted-foreground max-md:pt-2">
                    {description}
                </p>
            )}
        </div>
    );
}
