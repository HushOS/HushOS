import { postSlug } from '@/lib/site/content';

type Files = { href: string }[];

/*
 * Links to the stylesheets and scripts of each post's chunk, keyed by slug. The router puts a
 * route's own files in the page it sends, but knows nothing of a chunk the address picks; Nitro's
 * `?assets` does, on the server only. Without the stylesheet a post's demos would arrive
 * unstyled. Low priority, as the router's own preloads are: the page reads without its scripts.
 */
const modules = import.meta.glob<{ css: Files; js: Files }>('../../content/blog/*.mdx', {
    eager: true,
    query: '?assets=client',
    import: 'default',
});

export const postAssets = Object.fromEntries(
    Object.entries(modules).map(([path, { css, js }]) => [
        postSlug(path),
        [
            ...css.map(({ href }) => ({ rel: 'stylesheet', href })),
            ...js.map(({ href }) => ({
                rel: 'modulepreload',
                href,
                fetchPriority: 'low' as const,
            })),
        ],
    ]),
);
