import { createFileRoute } from '@tanstack/react-router';
import { SecurityPage } from '@/components/site/security-page';
import { getAnalyticsServerFn } from '@/lib/site/analytics';
import { SECURITY_UPDATED } from '@/lib/site/security';
import { cardUrl, pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { day, jsonLd, organization } from '@/lib/site/structured-data';

export const Route = createFileRoute('/security/')({
    loader: async () => ({
        origin: publicOrigin(),
        countsVisits: (await getAnalyticsServerFn()) !== null,
    }),
    head: ({ loaderData }) => ({
        meta: loaderData
            ? pageSocialMeta({
                  origin: loaderData.origin,
                  path: '/security',
                  card: 'security',
                  title: 'How HushOS keeps your files private, step by step',
                  description:
                      "What happens to a file from the moment you add it: what's locked, what our server can see, and what it can't. Plain words first, exact terms one page further.",
              })
            : [{ title: 'Security · HushOS' }],
        links: loaderData ? [{ rel: 'canonical', href: `${loaderData.origin}/security` }] : [],
        scripts: loaderData
            ? [
                  jsonLd(organization(loaderData.origin), {
                      '@type': 'TechArticle',
                      headline: 'What we can see, and what we can’t',
                      description:
                          'What HushOS can and can’t see of your files, how it locks them, shares them and gets you back in, and what it can’t protect, in plain words.',
                      image: cardUrl(loaderData.origin, 'security'),
                      dateModified: day(SECURITY_UPDATED),
                      author: { '@id': `${loaderData.origin}/#organization` },
                      publisher: { '@id': `${loaderData.origin}/#organization` },
                      mainEntityOfPage: `${loaderData.origin}/security`,
                  }),
              ]
            : [],
    }),
    component: Security,
});

function Security() {
    return <SecurityPage countsVisits={Route.useLoaderData().countsVisits} />;
}
