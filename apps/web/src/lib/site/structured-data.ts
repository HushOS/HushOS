/*
 * What search engines and AI crawlers read about a page besides its words: schema.org data, in
 * one graph per page. HushOS is one Organization and one application everywhere, each under an
 * `@id` the other pages point at. Nothing here may say more than the page does, and there are no
 * ratings: we have none.
 */

const REPOSITORY = 'https://github.com/HushOS/HushOS';

type Node = Record<string, unknown>;

/* A page's data as the router's `scripts` takes it. "<" is escaped, so no text can end the script. */
export function jsonLd(...graph: Node[]) {
    return {
        type: 'application/ld+json',
        children: JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(
            /</g,
            '\\u003c',
        ),
    };
}

export function organization(origin: string): Node {
    return {
        '@type': 'Organization',
        '@id': `${origin}/#organization`,
        name: 'HushOS',
        url: origin,
        logo: `${origin}/brand/hushos-logo.svg`,
        sameAs: ['https://github.com/HushOS', 'https://x.com/TheHushOS'],
    };
}

/* HushOS as an application; `stores` are the listings this server names. */
export function application(
    origin: string,
    { offers, stores = [] }: { offers: Node | Node[]; stores?: (string | null)[] },
): Node {
    return {
        '@type': 'SoftwareApplication',
        '@id': `${origin}/#app`,
        name: 'HushOS',
        applicationCategory: 'SecurityApplication',
        operatingSystem: 'Web, iOS 26 or later, Android 10 or later',
        url: origin,
        description:
            'An open-source, self-hostable, end-to-end encrypted drive for the web, iPhone and Android.',
        license: 'https://www.gnu.org/licenses/agpl-3.0.html',
        publisher: { '@id': `${origin}/#organization` },
        sameAs: [
            REPOSITORY,
            ...stores.filter((url) => url !== null),
            'https://www.producthunt.com/products/hushos',
            'https://alternativeto.net/software/hushos/about/',
        ],
        offers,
    };
}

/* One of the phone apps, with its shop's address. */
export function mobileApplication(
    origin: string,
    platform: 'ios' | 'android',
    listing: string,
): Node {
    const ios = platform === 'ios';
    return {
        '@type': 'MobileApplication',
        name: ios ? 'HushOS for iPhone' : 'HushOS for Android',
        applicationCategory: 'SecurityApplication',
        operatingSystem: ios ? 'iOS 26 or later' : 'Android 10 or later',
        url: listing,
        installUrl: listing,
        publisher: { '@id': `${origin}/#organization` },
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    };
}

/* Where a page sits, from the home page down: each step's name and path. */
export function breadcrumbs(origin: string, steps: { name: string; path: string }[]): Node {
    return {
        '@type': 'BreadcrumbList',
        itemListElement: [{ name: 'HushOS', path: '/' }, ...steps].map(({ name, path }, index) => ({
            '@type': 'ListItem',
            position: index + 1,
            name,
            item: new URL(path, origin).href,
        })),
    };
}

/* A date-only string as the moment it means here: midnight UTC, as formatDate reads it. */
export const day = (value: string) => `${value}T00:00:00Z`;
