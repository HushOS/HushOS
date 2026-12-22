import { createFileRoute } from '@tanstack/react-router';
import { SecurityPage } from '@/components/site/security-page';
import Security from '@/content/security.mdx';
import { frontmatter } from '@/content/security.mdx?meta';
import { cardUrl, pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { day, jsonLd, organization } from '@/lib/site/structured-data';

export const Route = createFileRoute('/security')({
    loader: () => ({ origin: publicOrigin() }),
    head: ({ loaderData }) => ({
        meta: loaderData
            ? pageSocialMeta({
                  origin: loaderData.origin,
                  path: '/security',
                  card: 'security',
                  title: 'How HushOS keeps your files private, step by step',
                  description:
                      "What happens to a file from the moment you add it: what's locked, what our server can see, and what it can't. Plain words first, exact terms underneath.",
              })
            : [{ title: `${String(frontmatter.title)} · HushOS` }],
        links: loaderData ? [{ rel: 'canonical', href: `${loaderData.origin}/security` }] : [],
        scripts: loaderData
            ? [
                  jsonLd(organization(loaderData.origin), {
                      '@type': 'TechArticle',
                      headline: String(frontmatter.title),
                      description: String(frontmatter.summary),
                      image: cardUrl(loaderData.origin, 'security'),
                      dateModified: day(String(frontmatter.updated)),
                      author: { '@id': `${loaderData.origin}/#organization` },
                      publisher: { '@id': `${loaderData.origin}/#organization` },
                      mainEntityOfPage: `${loaderData.origin}/security`,
                  }),
              ]
            : [],
    }),
    component: () => <SecurityPage document={Security} frontmatter={frontmatter} />,
});
