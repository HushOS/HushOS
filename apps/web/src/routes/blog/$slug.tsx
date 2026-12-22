import { createFileRoute, notFound } from '@tanstack/react-router';
import { createIsomorphicFn } from '@tanstack/react-start';
import { Cover } from '@/components/site/cover';
import { ReadingPage } from '@/components/site/legal-layout';
import { Mdx, mdxComponents } from '@/components/site/mdx';
import type { MDXComponents } from 'mdx/types';
import type { ComponentProps, ReactNode } from 'react';
import { formatDate } from '@/lib/site/dates';
import { postBodies } from '@/lib/site/post-bodies';
import { cardUrl, pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { breadcrumbs, day, jsonLd, organization } from '@/lib/site/structured-data';

/* What the loader and head need is imported on demand: their own code is in every page's bundle. */
async function loadBody(slug: string) {
    const { postBodies: bodies } = await import('@/lib/site/post-bodies');
    await bodies[slug]?.preload?.();
}

/*
 * The server's page links the post's own files, so they download with the rest. The browser takes
 * over that page without running the loader, but not before `head` is done, so `head` waits for the
 * article: without it React would have nothing to match the page's text with.
 */
const bodyLinks = createIsomorphicFn()
    .server(async (slug: string) => (await import('@/lib/site/post-assets')).postAssets[slug] ?? [])
    .client(async (slug: string) => {
        await loadBody(slug);
        return [];
    });

export const Route = createFileRoute('/blog/$slug')({
    loader: async ({ params }) => {
        const [{ posts }] = await Promise.all([
            import('@/lib/site/content'),
            loadBody(params.slug),
        ]);
        const post = posts.find((entry) => entry.slug === params.slug);
        if (!post) throw notFound();
        return { origin: publicOrigin(), slug: post.slug, meta: post.meta };
    },
    head: async ({ loaderData }) =>
        loaderData
            ? {
                  meta: [
                      ...pageSocialMeta({
                          origin: loaderData.origin,
                          path: `/blog/${loaderData.slug}`,
                          card: `blog-${loaderData.slug}`,
                          title: loaderData.meta.title,
                          description: loaderData.meta.description,
                          type: 'article',
                      }),
                      { name: 'author', content: loaderData.meta.author },
                      {
                          property: 'article:published_time',
                          content: day(loaderData.meta.date),
                      },
                      ...(loaderData.meta.updated
                          ? [
                                {
                                    property: 'article:modified_time',
                                    content: day(loaderData.meta.updated),
                                },
                            ]
                          : []),
                      { property: 'article:author', content: loaderData.meta.author },
                  ],
                  links: [
                      { rel: 'canonical', href: `${loaderData.origin}/blog/${loaderData.slug}` },
                      ...(await bodyLinks(loaderData.slug)),
                  ],
                  scripts: [
                      jsonLd(
                          organization(loaderData.origin),
                          {
                              '@type': 'Article',
                              headline: loaderData.meta.title,
                              description: loaderData.meta.description,
                              image: cardUrl(loaderData.origin, `blog-${loaderData.slug}`),
                              datePublished: day(loaderData.meta.date),
                              dateModified: day(loaderData.meta.updated ?? loaderData.meta.date),
                              // Every post is HushOS's own, so its author is the organization.
                              author: {
                                  '@type': 'Organization',
                                  name: loaderData.meta.author,
                                  url: `${loaderData.origin}/about`,
                              },
                              publisher: { '@id': `${loaderData.origin}/#organization` },
                              isPartOf: { '@id': `${loaderData.origin}/blog#blog` },
                              mainEntityOfPage: `${loaderData.origin}/blog/${loaderData.slug}`,
                          },
                          breadcrumbs(loaderData.origin, [
                              { name: 'Blog', path: '/blog' },
                              { name: loaderData.meta.title, path: `/blog/${loaderData.slug}` },
                          ]),
                      ),
                  ],
              }
            : {},
    component: PostPage,
});

/*
 * A post's sections carry their own link, shown beside the heading on hover, for
 * quoting a part. It sits after the words and out of the reading order, so a
 * screen reader's list of headings reads only the headings; the contents list
 * links every section for keyboards.
 */
const H2 = mdxComponents.h2 as (props: ComponentProps<'h2'>) => ReactNode;
const postComponents: MDXComponents = {
    h2: ({ children, ...props }) => (
        <H2 {...props}>
            {children}
            {props.id && (
                <a
                    href={`#${props.id}`}
                    className="heading-anchor"
                    aria-hidden="true"
                    tabIndex={-1}
                >
                    #
                </a>
            )}
        </H2>
    ),
};

function PostPage() {
    const { slug, meta } = Route.useLoaderData();
    const Post = postBodies[slug];
    if (!Post) return null;
    return (
        <Post>
            {({ default: Content, headings }) => (
                <ReadingPage
                    identity="blog"
                    meta={
                        <span className="id-meta">
                            {formatDate(meta.date)} · {meta.author}
                        </span>
                    }
                    title={meta.title}
                    summary={meta.description}
                    headings={headings}
                    banner={
                        <div className="cover-wipe">
                            <Cover
                                word={meta.cover ?? 'HUSH'}
                                tone={meta.tone}
                                seed={slug}
                                rows={16}
                            />
                        </div>
                    }
                >
                    <Mdx document={Content} components={postComponents} />
                </ReadingPage>
            )}
        </Post>
    );
}
