import { comparisons } from '@/lib/site/compare';
import { createFileRoute } from '@tanstack/react-router';
import { posts } from '@/lib/site/content';
import { publicOrigin } from '@/lib/site/social';
import { updated as roadmapUpdated } from '@/content/roadmap';

/*
 * A page gets a lastmod only where the code knows when its content changed:
 * a post's date, the newest post for the blog, a comparison's `checked` date
 * and the roadmap's `updated`. Search engines stop trusting lastmod that moves
 * without the page changing, so the rest go without one.
 */
const pages: { path: string; lastmod?: string }[] = [
    { path: '/' },
    { path: '/about' },
    ...comparisons.map((entry) => ({ path: `/vs/${entry.slug}`, lastmod: entry.checked })),
    { path: '/blog', lastmod: posts[0]?.meta.date },
    ...posts.map((post) => ({ path: `/blog/${post.slug}`, lastmod: post.meta.date })),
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
            GET: () => {
                const origin = publicOrigin();
                const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages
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
