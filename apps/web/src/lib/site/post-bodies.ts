import type { ComponentType } from 'react';
import type { Heading } from '@/components/site/legal-layout';
import { postSlug } from '@/lib/site/content';

type PostBody = { default: ComponentType; headings: Heading[] };

/*
 * The compiled posts, by slug, each a chunk of its own: a post's page downloads that post and the
 * parts it uses. Loaded before the page draws, and kept. Not the router's lazy component: that
 * reloads the tab by itself when a chunk is gone, open drive or not (see MissingFile).
 */
const modules = new Map(
    Object.entries(import.meta.glob<PostBody>('../../content/blog/*.mdx')).map(([path, load]) => [
        postSlug(path),
        load,
    ]),
);
const loaded = new Map<string, PostBody>();

export async function loadPost(slug: string) {
    const load = modules.get(slug);
    if (load && !loaded.has(slug)) loaded.set(slug, await load());
}

export const loadedPost = (slug: string) => loaded.get(slug);
