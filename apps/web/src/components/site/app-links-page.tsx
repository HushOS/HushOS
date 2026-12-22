import { Link } from '@tanstack/react-router';
import { ArrowRightIcon } from 'lucide-react';
import { Phones } from '@/components/site/screenshot';
import { H1, SitePage } from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { StoreLinks } from '@/components/site/store-links';

/*
 * The share links for one phone's app. /ios and /android send a person straight to their store
 * from the server (appStoreRedirect), and show this page, with our card (cardMeta), only to link
 * previews: a link straight to a store shows the store's card, which messengers crop. The page
 * for both apps is /apps (apps/apps-page.tsx).
 */

export type AppStore = 'appStore' | 'play';

const words = {
    appStore: {
        title: 'HushOS for iPhone.',
        body: 'Your files, folders and family, locked on your iPhone before they upload. On the App Store, for iOS 26 and later.',
    },
    play: {
        title: 'HushOS for Android.',
        body: 'Your files, folders and family, locked on your phone before they upload. On Google Play, for Android 10 and later.',
    },
} as const;

export function AppLinksPage({ only }: { only: AppStore }) {
    const { title, body } = words[only];
    return (
        <SitePage>
            <SiteHeader />
            <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col items-center gap-10 px-4 py-12 text-center sm:px-8 sm:py-20">
                <div className="flex flex-col items-center gap-5">
                    <H1>{title}</H1>
                    <p className="max-w-xl text-base leading-relaxed text-pretty text-muted-foreground sm:text-lg">
                        {body}
                    </p>
                    <StoreLinks only={only} className="justify-center" />
                </div>
                <Phones screen="home" alt="HushOS Home: search, tags and recent files" priority />
                <Link
                    to="/blog/$slug"
                    params={{ slug: 'phone-apps' }}
                    className="inline-flex items-center gap-1.5 font-semibold text-primary hover:text-primary-hover"
                >
                    What the apps do <ArrowRightIcon aria-hidden="true" className="size-4" />
                </Link>
            </main>
            <SiteFooter />
        </SitePage>
    );
}
