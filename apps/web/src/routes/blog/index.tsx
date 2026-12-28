import { createFileRoute, Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { Cover } from '@/components/site/cover';
import { container, H1, Lede, SitePage } from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { posts } from '@/lib/site/content';
import { formatDate } from '@/lib/site/dates';
import { pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { breadcrumbs, day, jsonLd, organization } from '@/lib/site/structured-data';

export const Route = createFileRoute('/blog/')({
    loader: () => ({ origin: publicOrigin() }),
    head: async ({ loaderData }) => ({
        meta: loaderData
            ? pageSocialMeta({
                  origin: loaderData.origin,
                  path: '/blog',
                  card: 'blog',
                  title: 'HushOS blog: keep your papers and photos private',
                  description:
                      'Short guides in plain words: send a passport copy safely, take the location out of a photo, scan a letter, share with your family. And how HushOS is made.',
              })
            : [{ title: 'Blog · HushOS' }],
        links: loaderData ? [{ rel: 'canonical', href: `${loaderData.origin}/blog` }] : [],
        scripts: loaderData
            ? [
                  jsonLd(
                      organization(loaderData.origin),
                      {
                          '@type': 'Blog',
                          '@id': `${loaderData.origin}/blog#blog`,
                          name: 'The HushOS blog',
                          url: `${loaderData.origin}/blog`,
                          publisher: { '@id': `${loaderData.origin}/#organization` },
                          // Imported here, or the list of posts would be in the bundle of every page.
                          blogPost: (await import('@/lib/site/content')).posts.map(
                              ({ slug, meta }) => ({
                                  '@type': 'BlogPosting',
                                  headline: meta.title,
                                  url: `${loaderData.origin}/blog/${slug}`,
                                  datePublished: day(meta.date),
                              }),
                          ),
                      },
                      breadcrumbs(loaderData.origin, [{ name: 'Blog', path: '/blog' }]),
                  ),
              ]
            : [],
    }),
    component: BlogIndex,
});

type Post = (typeof posts)[number];

/*
 * The notebook: the newest post large with its cover, then every other post as a card, newest
 * first, with what it's about in a line or two. On a phone the cards lose their covers, so the
 * titles can be read straight down.
 */
function BlogIndex() {
    const [latest, ...rest] = posts;
    return (
        <SitePage identity="blog">
            <SiteHeader />
            <main className="flex-1">
                <div className={cn(container, 'pt-9 pb-9 sm:pt-16 sm:pb-12')}>
                    <H1 className="text-[43px] leading-[1.02] lg:text-[72px] lg:leading-[1.02]">
                        Before you press send.
                    </H1>
                    <Lede className="mt-4.5 max-w-[34em] sm:text-[21px]">
                        Short guides to keeping your papers, photos and passwords your own, and a
                        look at how HushOS is made.
                    </Lede>
                </div>
                {latest && <Featured post={latest} />}
                {rest.length > 0 && <Cards posts={rest} />}
            </main>
            <SiteFooter />
        </SitePage>
    );
}

function PostDate({ post }: { post: Post }) {
    return (
        <time dateTime={post.meta.date} className="id-meta text-muted-foreground">
            {formatDate(post.meta.date)}
        </time>
    );
}

function PostCover({ post, still }: { post: Post; still?: boolean }) {
    return (
        <Cover
            word={post.meta.cover ?? 'HUSH'}
            tone={post.meta.tone}
            seed={post.slug}
            still={still}
        />
    );
}

/* The whole card is the title's link: one name for a screen reader, one stop for the keyboard. */
const cardLink =
    "after:absolute after:inset-0 after:content-[''] outline-none focus-visible:after:outline-2 focus-visible:after:outline-offset-4 focus-visible:after:outline-solid focus-visible:after:outline-ring underline-offset-[5px] group-hover:underline";

function Featured({ post }: { post: Post }) {
    return (
        <article className={cn(container, 'pb-12 lg:pb-16')}>
            <div className="group relative grid gap-5 md:grid-cols-[7fr_5fr] md:items-center md:gap-10 lg:gap-14">
                <div className="overflow-hidden rounded-2xl">
                    <PostCover post={post} />
                </div>
                <div>
                    <PostDate post={post} />
                    <h2 className="mt-2 text-[28px] leading-[1.1] font-extrabold tracking-[-0.025em] text-balance sm:text-[36px] lg:text-[42px]">
                        <Link to="/blog/$slug" params={{ slug: post.slug }} className={cardLink}>
                            {post.meta.title}
                        </Link>
                    </h2>
                    <p className="mt-3 text-[17px] leading-normal text-pretty text-muted-foreground lg:text-lg">
                        {post.meta.description}
                    </p>
                </div>
            </div>
        </article>
    );
}

function Cards({ posts }: { posts: Post[] }) {
    return (
        <ol
            aria-label="Earlier posts"
            className={cn(
                container,
                'grid gap-x-8 gap-y-9 pb-16 sm:grid-cols-2 sm:gap-y-12 lg:grid-cols-3 lg:pb-24',
            )}
        >
            {posts.map((post) => (
                <li key={post.slug} className="group relative">
                    <div className="mb-4 overflow-hidden rounded-xl max-sm:hidden">
                        <PostCover post={post} still />
                    </div>
                    <PostDate post={post} />
                    <h2 className="mt-1 text-xl leading-snug font-bold tracking-tight text-balance">
                        <Link to="/blog/$slug" params={{ slug: post.slug }} className={cardLink}>
                            {post.meta.title}
                        </Link>
                    </h2>
                    <p className="mt-1.5 text-base leading-normal text-pretty text-muted-foreground">
                        {post.meta.description}
                    </p>
                </li>
            ))}
        </ol>
    );
}
