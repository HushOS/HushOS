import { appEnv } from '@hushos/env/app';
import { readFamiliesSold } from '@/lib/billing/billing';
import { comparisons } from '@/lib/site/compare';
import { createFileRoute } from '@tanstack/react-router';
import { posts } from '@/lib/site/content';
import { publicOrigin } from '@/lib/site/social';
import { updated as roadmapUpdated } from '@/content/roadmap';

/*
 * A page gets a lastmod only where the code records when its content last
 * changed, and only the roadmap does: AGENTS.md has every roadmap change move
 * its `updated`. A post's `date` is when it was published and a comparison's
 * `checked` is when the other service's facts were verified; both stay put
 * through later edits, so those pages go without one. Search engines stop
 * trusting a lastmod that doesn't move when the page does.
 */
const pages: { path: string; lastmod?: string }[] = [
    { path: '/' },
    { path: '/about' },
    ...comparisons.map((entry) => ({ path: `/vs/${entry.slug}` })),
    { path: '/blog' },
    ...posts.map((post) => ({ path: `/blog/${post.slug}` })),
    { path: '/security' },
    { path: '/roadmap', lastmod: roadmapUpdated },
    { path: '/pricing' },
    { path: '/terms' },
    { path: '/privacy' },
    { path: '/design.md' },
];

export const Route = createFileRoute('/sitemap.xml')({
    server: {
        handlers: {
            GET: async () => {
                const origin = publicOrigin();
                // The family comparison exists only where family plans are sold,
                // and the phone apps page only where this server names a store listing.
                const listed = [
                    ...pages,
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
