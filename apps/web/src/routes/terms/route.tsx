import { createFileRoute } from '@tanstack/react-router';
import { LegalLayout } from '@/components/site/legal-layout';
import Terms, { headings } from '@/content/legal/terms.mdx';
import { frontmatter } from '@/content/legal/terms.mdx?meta';
import { pageSocialMeta, publicOrigin, readOperator } from '@/lib/site/social';

export const Route = createFileRoute('/terms')({
    loader: () => ({ origin: publicOrigin(), operator: readOperator() }),
    head: ({ loaderData }) => ({
        meta: loaderData
            ? pageSocialMeta({
                  origin: loaderData.origin,
                  path: '/terms',
                  card: 'terms',
                  title: 'Terms of Service',
                  description:
                      'The terms for using this HushOS service, written to be read in a few minutes. Your files stay yours.',
              })
            : [{ title: `${String(frontmatter.title)} · HushOS` }],
        links: loaderData ? [{ rel: 'canonical', href: `${loaderData.origin}/terms` }] : [],
    }),
    component: LegalPage,
});

function LegalPage() {
    const { operator } = Route.useLoaderData();
    return (
        <LegalLayout
            document={Terms}
            frontmatter={frontmatter}
            headings={headings}
            operator={operator}
        />
    );
}
