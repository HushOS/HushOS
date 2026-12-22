import type { ComponentType, ReactNode } from 'react';
import { ArrowLeftIcon } from 'lucide-react';
import { cn } from 'cn';
import type { MDXComponents } from 'mdx/types';
import { Mdx } from '@/components/site/mdx';
import { PageLink } from '@/components/site/page-link';
import { container, H1, Lede, ReadProgress, SitePage } from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { formatDate } from '@/lib/site/content';

/*
 * /security/exact: every step in full, with its protocols, sizes and records, for a reader who
 * checks them against the code. The short account is /security, and each of its answers points at
 * the section of the same id here. The document is MDX; it draws its own contents list and body
 * from the pieces here, so the list and the headings come from one table of titles.
 */

export function SecurityExactPage({
    document,
    frontmatter,
}: {
    document: ComponentType<{ components?: MDXComponents }>;
    frontmatter: Record<string, unknown>;
}) {
    return (
        <SitePage identity="security">
            <ReadProgress />
            <SiteHeader />
            <main className="flex-1">
                <div className={cn(container, 'pt-8 pb-7 sm:pt-12 lg:pb-12')}>
                    <PageLink
                        to="/security"
                        className="inline-flex min-h-8 items-center gap-1.5 font-semibold text-primary underline-offset-4 hover:underline pointer-coarse:min-h-11"
                    >
                        <ArrowLeftIcon className="size-4" strokeWidth={2.3} aria-hidden="true" />
                        Back to the short page
                    </PageLink>
                    <H1 className="mt-4 sm:text-[52px] lg:text-[52px]">
                        {String(frontmatter.heading)}
                    </H1>
                    <Lede className="mt-5 max-w-[36em]">{String(frontmatter.lede)}</Lede>
                    <p className="mt-3 text-[15px] text-muted-foreground">
                        Updated {formatDate(String(frontmatter.updated))}
                    </p>
                </div>
                <div
                    className={cn(
                        container,
                        'pb-16 lg:grid lg:grid-cols-[240px_minmax(0,1fr)] lg:items-start lg:gap-14 lg:pb-24',
                    )}
                >
                    <Mdx document={document} />
                </div>
            </main>
            <SiteFooter />
        </SitePage>
    );
}

/* The column the sections run down. */
export function Body({ children }: { children: ReactNode }) {
    return <div className="flex max-w-[760px] min-w-0 flex-col">{children}</div>;
}

/* One section: a plain account, then its exact terms. */
export function Section({
    id,
    title,
    children,
}: {
    id: string;
    title: string;
    children: ReactNode;
}) {
    return (
        <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-24 pb-11">
            <h2
                id={`${id}-title`}
                className="text-2xl leading-tight font-extrabold tracking-[-0.02em] text-balance sm:text-[28px]"
            >
                {title}
            </h2>
            <div className="text-[17px] leading-[1.65] text-pretty [&_li]:mt-3 [&_ul]:mt-5 [&_ul]:space-y-0 [&_ul]:text-foreground">
                {children}
            </div>
        </section>
    );
}

/* Today's values, on a surface of their own under the plain account. */
export function Exact({ children }: { children: ReactNode }) {
    return (
        <div className="mt-5 -mx-1.5 rounded-[14px] bg-[var(--id-raised,var(--card))] px-4 py-3.5 text-[15px] leading-relaxed text-muted-foreground sm:mx-0 sm:px-5.5 sm:py-4.5 [&>:first-child]:mt-0">
            {children}
        </div>
    );
}

/* Terms and their values; an optional small title names the group. */
export function Terms({ title, rows }: { title?: string; rows: [string, ReactNode][] }) {
    return (
        <div className="mt-6 first:mt-0">
            {title && <p className="pb-1 text-sm font-bold text-foreground">{title}</p>}
            <dl className="text-[15px]">
                {rows.map(([term, value]) => (
                    <div
                        key={term}
                        className="grid gap-x-6 gap-y-0.5 border-b border-rule py-3 last:border-b-0 sm:grid-cols-[10rem_minmax(0,1fr)]"
                    >
                        <dt className="font-semibold text-foreground">{term}</dt>
                        <dd className="leading-relaxed text-muted-foreground">{value}</dd>
                    </div>
                ))}
            </dl>
        </div>
    );
}
