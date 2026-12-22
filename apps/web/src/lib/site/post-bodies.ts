import { lazyRouteComponent } from '@tanstack/react-router';
import type { ComponentType, ReactNode } from 'react';
import type { Heading } from '@/components/site/legal-layout';
import { postSlug } from '@/lib/site/content';

type PostModule = { default: ComponentType; headings: Heading[] };

/*
 * The compiled posts, keyed by slug, each a chunk of its own: a post's page downloads that post and
 * the parts it uses. They load as the router loads a route's component, so a chunk that a deploy
 * took away reloads the page here too. `children` gets the post's text and headings.
 */
const modules = import.meta.glob<PostModule>('../../content/blog/*.mdx');

export const postBodies = Object.fromEntries(
    Object.entries(modules).map(([path, load]) => [
        postSlug(path),
        lazyRouteComponent(async () => {
            const post = await load();
            return {
                default: ({ children }: { children: (post: PostModule) => ReactNode }) =>
                    children(post),
            };
        }),
    ]),
);
