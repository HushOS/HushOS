import { appEnv } from '@hushos/env/app';
import { readBillingEnabled, readFamiliesSold } from '@/lib/billing/billing';
import { SECURITY_UPDATED } from '@/lib/site/security';
import { comparisons } from '@/lib/site/compare';
import { createFileRoute } from '@tanstack/react-router';
import { posts } from '@/lib/site/content';
import { publicOrigin } from '@/lib/site/social';
import { frontmatter as about } from '@/content/about.mdx?meta';
import { frontmatter as privacy } from '@/content/legal/privacy.mdx?meta';
import { frontmatter as terms } from '@/content/legal/terms.mdx?meta';
import { updated as roadmapUpdated } from '@/content/roadmap';
import { frontmatter as security } from '@/content/security.mdx?meta';

/*
 * A page gets a lastmod only where the code records when its words last
 * changed: the `updated` of the roadmap, the security pages, the legal pages
 * and any post that has been revised. A post's `date` is when it was published
 * and a comparison's `checked` is when the other service's facts were read;
 * both can stay put through an edit, so those pages go without one. Search
 * engines stop trusting a lastmod that doesn't move when the page does.
 */
const pages: { path: string; lastmod?: string }[] = [
    { path: '/' },
    { path: '/about', lastmod: String(about.updated) },
    ...comparisons.map((entry) => ({ path: `/vs/${entry.slug}` })),
    { path: '/blog' },
    ...posts.map(({ slug, meta }) => ({ path: `/blog/${slug}`, lastmod: meta.updated })),
    { path: '/security', lastmod: SECURITY_UPDATED },
    { path: '/security/exact', lastmod: String(security.updated) },
    { path: '/roadmap', lastmod: roadmapUpdated },
    { path: '/support' },
    { path: '/terms', lastmod: String(terms.updated) },
    { path: '/privacy', lastmod: String(privacy.updated) },
];

export const Route = createFileRoute('/sitemap.xml')({
    server: {
        handlers: {
            GET: async () => {
                const origin = publicOrigin();
                // Pricing and teams exist only where plans are sold, the family comparison
                // only where family plans are, and the phone apps page only where this server
                // names a store listing.
                const listed = [
                    ...pages,
                    ...((await readBillingEnabled())
                        ? [{ path: '/pricing' }, { path: '/teams' }]
                        : []),
                    ...(appEnv.APP_STORE_URL || appEnv.PLAY_STORE_URL ? [{ path: '/apps' }] : []),
                    ...((await readFamiliesSold()) ? [{ path: '/family-cloud-storage' }] : []),
                ];
                const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${listed
    .map(({ path, lastmod }) =>
        lastmod
            ? `    <url><loc>${origin}${path}</loc><lastmod>${lastmod}</lastmod></url>`
            : `    <url><loc>${origin}${path}</loc></url>`,
    )
    .join('\n')}
</urlset>
`;
                return new Response(body, {
                    headers: {
                        'Content-Type': 'application/xml; charset=utf-8',
                        'Cache-Control': 'public, max-age=3600',
                    },
                });
            },
        },
    },
});
