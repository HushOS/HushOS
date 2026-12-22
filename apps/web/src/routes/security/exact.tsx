import { createFileRoute } from '@tanstack/react-router';
import { SecurityExactPage } from '@/components/site/security-exact-page';
import Security from '@/content/security.mdx';
import { frontmatter } from '@/content/security.mdx?meta';
import { cardUrl, pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { breadcrumbs, day, jsonLd, organization } from '@/lib/site/structured-data';

export const Route = createFileRoute('/security/exact')({
    loader: () => ({ origin: publicOrigin() }),
    head: ({ loaderData }) => ({
        meta: loaderData
            ? pageSocialMeta({
                  origin: loaderData.origin,
                  path: '/security/exact',
                  card: 'security',
                  title: 'HushOS security: the exact terms',
                  description:
                      'The protocols, ciphers, key sizes and records behind HushOS, step by step, so you can check each claim against the code, and what it can’t protect.',
              })
            : [{ title: 'The exact terms · HushOS' }],
        links: loaderData
            ? [{ rel: 'canonical', href: `${loaderData.origin}/security/exact` }]
            : [],
        scripts: loaderData
            ? [
                  jsonLd(
                      organization(loaderData.origin),
                      {
                          '@type': 'TechArticle',
                          headline: String(frontmatter.title),
                          description: String(frontmatter.summary),
                          image: cardUrl(loaderData.origin, 'security'),
                          dateModified: day(String(frontmatter.updated)),
                          author: { '@id': `${loaderData.origin}/#organization` },
                          publisher: { '@id': `${loaderData.origin}/#organization` },
                          mainEntityOfPage: `${loaderData.origin}/security/exact`,
                      },
                      breadcrumbs(loaderData.origin, [
                          { name: 'Security', path: '/security' },
                          { name: 'The exact terms', path: '/security/exact' },
                      ]),
                  ),
              ]
            : [],
    }),
    component: () => <SecurityExactPage document={Security} frontmatter={frontmatter} />,
});
