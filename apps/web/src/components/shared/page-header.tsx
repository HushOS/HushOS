import type { ReactNode } from 'react';

/*
 * A page's title row, as Files draws its folder path: the title large, the page's
 * actions on the right, and a sentence of context under it when the page needs one.
 * Nothing sits above the title: no eyebrow label.
 * `back` sits before the title, a way up to where the page was reached from; `titleAction`
 * right beside it, for an action on the thing it names (Rename).
 */
export function PageHeader({
    title,
    back,
    titleAction,
    description,
    children,
}: {
    title: ReactNode;
    back?: ReactNode;
    titleAction?: ReactNode;
    description?: ReactNode;
    children?: ReactNode;
}) {
    return (
        <div className="flex flex-col gap-1 px-5 pt-1 pb-5 sm:px-8 sm:pb-6">
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                <div className="flex min-w-0 items-center gap-1">
                    {back}
                    <h1 className="flex min-h-11 min-w-0 items-center text-xl leading-tight font-extrabold tracking-[-0.03em] wrap-anywhere sm:text-[28px]">
                        {title}
                    </h1>
                    {titleAction}
                </div>
                {children && (
                    <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
                )}
            </div>
            {description && (
                <p className="max-w-[43.1em] text-[15px] leading-relaxed text-muted-foreground">
                    {description}
                </p>
            )}
        </div>
    );
}
