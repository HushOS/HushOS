import { createFileRoute } from '@tanstack/react-router';
import { Cover } from '@/components/site/cover';
import { LegalLayout } from '@/components/site/legal-layout';
import About, { headings } from '@/content/about.mdx';
import { frontmatter } from '@/content/about.mdx?meta';
import { pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { jsonLd, organization } from '@/lib/site/structured-data';

export const Route = createFileRoute('/about')({
    loader: () => ({ origin: publicOrigin() }),
    head: ({ loaderData }) => ({
        meta: loaderData
            ? pageSocialMeta({
                  origin: loaderData.origin,
                  path: '/about',
                  card: 'about',
                  title: 'Who makes HushOS, and why',
                  description:
                      "HushOS makes private storage that's easy to live with. Who we are, what we promise, how we make money, and where to read the code.",
              })
            : [{ title: `${String(frontmatter.title)} · HushOS` }],
        links: loaderData ? [{ rel: 'canonical', href: `${loaderData.origin}/about` }] : [],
        scripts: loaderData
            ? [
                  jsonLd(organization(loaderData.origin), {
                      '@type': 'AboutPage',
                      url: `${loaderData.origin}/about`,
                      name: String(frontmatter.title),
                      mainEntity: { '@id': `${loaderData.origin}/#organization` },
                  }),
              ]
            : [],
    }),
    component: () => (
        <LegalLayout
            document={About}
            frontmatter={frontmatter}
            headings={headings}
            identity="about"
            banner={
                <div className="cover-wipe overflow-hidden rounded-md">
                    <Cover word="HELLO" tone="sun" seed="about" cols={96} rows={16} dither />
                </div>
            }
        />
    ),
});
