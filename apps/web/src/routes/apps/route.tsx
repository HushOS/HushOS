import { createFileRoute, notFound } from '@tanstack/react-router';
import { AppLinksPage } from '@/components/site/app-links-page';
import { cardMeta, publicOrigin } from '@/lib/site/social';

/* The page for both phone apps (AppLinksPage): both badges, for the visitor to tap, and the one search should find for the apps; it never redirects. Only where this server names a listing. */
export const Route = createFileRoute('/apps')({
    beforeLoad: ({ context }) => {
        if (!context.appStoreUrl && !context.playStoreUrl) throw notFound();
    },
    loader: () => ({ origin: publicOrigin() }),
    head: ({ loaderData }) => ({
        meta: [
            { title: 'HushOS on your phone' },
            {
                name: 'description',
                content:
                    'For iPhone and Android. Your files, folders and family, locked on your phone before they upload.',
            },
            ...(loaderData
                ? cardMeta({
                      origin: loaderData.origin,
                      card: 'apps',
                      title: 'HushOS on your phone',
                      description:
                          'For iPhone and Android. Your files, folders and family, locked on your phone before they upload.',
                  })
                : []),
        ],
        links: loaderData ? [{ rel: 'canonical', href: `${loaderData.origin}/apps` }] : [],
    }),
    component: () => <AppLinksPage only={null} />,
});
