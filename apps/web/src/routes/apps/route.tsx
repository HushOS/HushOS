import { createFileRoute, notFound } from '@tanstack/react-router';
import { PhoneAppsPage } from '@/components/site/apps/apps-page';
import { formatSpace } from '@/lib/platform/format';
import { pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { jsonLd, mobileApplication, organization } from '@/lib/site/structured-data';

/*
 * The page for both phone apps (PhoneAppsPage), the one search should find for them; it never
 * redirects. Only where this server names a listing.
 */
export const Route = createFileRoute('/apps')({
    beforeLoad: ({ context }) => {
        if (!context.appStoreUrl && !context.playStoreUrl) throw notFound();
    },
    loader: ({ context }) => ({
        origin: publicOrigin(),
        free: context.billingEnabled ? formatSpace(context.freeQuotaBytes) : null,
        appStoreUrl: context.appStoreUrl,
        playStoreUrl: context.playStoreUrl,
    }),
    head: ({ loaderData }) => {
        if (!loaderData) return { meta: [{ title: 'HushOS on your phone' }] };
        const { origin, free, appStoreUrl, playStoreUrl } = loaderData;
        return {
            meta: pageSocialMeta({
                origin,
                path: '/apps',
                card: 'apps',
                title: 'HushOS for iPhone and Android: private files on your phone',
                description: [
                    'Your files, folders and family on iPhone and Android, locked on the phone before they upload. Scan paper, open files offline, share a link.',
                    ...(free ? [`Free with ${free}.`] : []),
                ].join(' '),
            }),
            links: [{ rel: 'canonical', href: `${origin}/apps` }],
            scripts: [
                jsonLd(
                    organization(origin),
                    ...(appStoreUrl ? [mobileApplication(origin, 'ios', appStoreUrl)] : []),
                    ...(playStoreUrl ? [mobileApplication(origin, 'android', playStoreUrl)] : []),
                ),
            ],
        };
    },
    component: AppsPage,
});

function AppsPage() {
    const { origin } = Route.useLoaderData();
    return <PhoneAppsPage origin={origin} />;
}
