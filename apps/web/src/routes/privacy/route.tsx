import { createFileRoute } from '@tanstack/react-router';
import { LegalLayout } from '@/components/site/legal-layout';
import Privacy, { headings } from '@/content/legal/privacy.mdx';
import { frontmatter } from '@/content/legal/privacy.mdx?meta';
import { pageSocialMeta, publicOrigin, readOperator } from '@/lib/site/social';

export const Route = createFileRoute('/privacy')({
    loader: () => ({ origin: publicOrigin(), operator: readOperator() }),
    head: ({ loaderData }) => ({
        meta: loaderData
            ? pageSocialMeta({
                  origin: loaderData.origin,
                  path: '/privacy',
                  card: 'privacy',
                  title: 'Privacy Policy',
                  description:
                      'What HushOS stores about you, what it never sees, and how long anything is kept.',
              })
            : [{ title: `${String(frontmatter.title)} · HushOS` }],
        links: loaderData ? [{ rel: 'canonical', href: `${loaderData.origin}/privacy` }] : [],
    }),
    component: LegalPage,
});

function LegalPage() {
    const { operator } = Route.useLoaderData();
    return (
        <LegalLayout
            document={Privacy}
            frontmatter={frontmatter}
            headings={headings}
            operator={operator}
        />
    );
}
