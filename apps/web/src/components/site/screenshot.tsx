import { useTheme } from '@/components/theme/theme-provider';
/*
 * A screenshot of the app, as a picture and nothing else: no hover, no link,
 * framed as a sheet lying on the desk so it reads as an illustration rather
 * than a control. Every screenshot exists in a light and a dark version and at
 * three scales (see e2e/screenshots.spec.ts); the theme picks the version and
 * the browser picks the scale from `sizes`. The files are imported so the
 * build hashes their names and they cache for a year.
 */
const imported = import.meta.glob('../../screenshots/*.png', {
    eager: true,
    query: '?url',
    import: 'default',
}) as Record<string, string>;

// Keyed by file name, not by the glob's relative path: the path changes whenever this file moves,
// and the move into components/site left every lookup missing (and every page with a picture down).
const files = Object.fromEntries(
    Object.entries(imported).map(([path, href]) => [path.split('/').pop()!, href]),
);

export function url(name: string) {
    const found = files[`${name}.png`];
    if (!found) throw new Error(`No screenshot named ${name}.`);
    return found;
}

/* Whether a screenshot is there in both themes and at every scale. */
export const hasShot = (name: string) =>
    ['', '-dark'].every((theme) =>
        ['', '@1.5x', '@1x'].every((scale) => `${name}${theme}${scale}.png` in files),
    );

/* A picture's three scales as a srcset; `width` is the 2x file's. */
export const shotSrcSet = (variant: string, width: number) =>
    `${url(`${variant}@1x`)} ${Math.round(width / 2)}w, ${url(`${variant}@1.5x`)} ${Math.round((width * 3) / 4)}w, ${url(variant)} ${width}w`;

/* The reading column: the default for a picture inside a page of text. */
const READING_COLUMN = '(min-width: 48rem) 42rem, 100vw';

export function Shot({
    name,
    alt,
    width,
    height,
    sizes = READING_COLUMN,
    className = 'block',
    imageClassName = 'h-auto w-full',
    priority = false,
}: {
    /* The file stem under src/screenshots, without the -dark suffix, scale or extension. */
    name: string;
    alt: string;
    /* The 2x picture's pixel size; the 1.5x and 1x variants follow from it. */
    width: number;
    height: number;
    /* How wide the picture displays, as an img `sizes` value. */
    sizes?: string;
    /* The wrapper's layout; block by default. */
    className?: string;
    /* How the picture fills the wrapper; full width by default. */
    imageClassName?: string;
    /* The page's main picture, near the top: fetched at once and first, not when scrolled near. */
    priority?: boolean;
}) {
    // The hairline is a ring, not a border: a border is part of the box, and would cost a tall
    // picture more height than a wide one where two stand side by side at matched heights.
    const image = `block rounded-xs shadow-sheet ring-1 ring-rule ${imageClassName}`;
    const { theme } = useTheme();
    const srcSet = (variant: string) => shotSrcSet(variant, width);
    const picture = (variant: string, extra: string) => (
        <img
            src={url(variant)}
            srcSet={srcSet(variant)}
            sizes={sizes}
            width={width}
            height={height}
            alt={alt}
            loading={priority ? 'eager' : 'lazy'}
            fetchPriority={priority ? 'high' : undefined}
            className={`${image} ${extra}`}
        />
    );
    if (!priority)
        return (
            <span className={className}>
                {picture(name, 'dark:hidden')}
                {picture(`${name}-dark`, 'hidden dark:block')}
            </span>
        );
    // Fetched at once, so only one of the two may be in the page: a hidden image loads too. A
    // chosen theme gets its own; following the computer, the browser picks by its colour scheme.
    if (theme !== 'system')
        return (
            <span className={className}>
                {picture(theme === 'dark' ? `${name}-dark` : name, '')}
            </span>
        );
    return (
        <picture className={className}>
            <source
                media="(prefers-color-scheme: dark)"
                srcSet={srcSet(`${name}-dark`)}
                sizes={sizes}
            />
            {picture(name, '')}
        </picture>
    );
}

/*
 * The phone captures (from the apps themselves: Home and the folder by scripts/site-phone-shots.sh;
 * the + menu, the second step and an approval prompt by hand, the same way) and their 2x sizes.
 */
type PhoneScreen = 'home' | 'folder' | 'scan' | 'two-step' | 'approve';
const phones = {
    // `corners`: 8% of the width, across and (as a share of the height) down. `scale`: the iPhone is
    // an 18 Pro Max (440 x 956 points), the size of the Pixel beside it (448 x 997 dp), so the two
    // read alike; its screen is a shade squatter, so it is drawn 2.5% larger to stand as tall:
    // (997 / 448) / (956 / 440). Its text comes out within a few percent of Android's.
    ios: { width: 880, height: 1912, label: 'iPhone', corners: 'rounded-[8%/3.7%]', scale: 1.025 },
    android: { width: 896, height: 1995, label: 'Android', corners: 'rounded-[8%/3.6%]', scale: 1 },
} as const;

/*
 * One phone capture in its frame. The frame's corners are a share of its own width (8%, about a
 * real phone's), not a fixed 24px: a fixed radius on a phone drawn small swallowed the status
 * bar's clock and battery, which sit close to the corners in the captures. At 8% they clear the
 * curve at every size. A whole phone says it as percentages (8% of the width across, the same
 * length as a share of its height down); `crop` cuts the phone off at the bottom, the frame open
 * there, so its height is no longer the phone's and its corners are 8% of the width as cqw, which
 * needs a definite width in `className`. `className` sizes the phone (its width).
 */
export function PhoneShot({
    platform,
    screen,
    alt,
    sizes = '12rem',
    className = 'w-40 sm:w-48',
    priority = false,
    crop = false,
}: {
    platform: keyof typeof phones;
    screen: PhoneScreen;
    /* What the capture shows; the alt adds which phone it is. */
    alt: string;
    sizes?: string;
    className?: string;
    priority?: boolean;
    crop?: boolean;
}) {
    return (
        // Cropped, the frame's container, so its corners can be a share of its width (cqw).
        <span
            className={`block shrink-0 ${crop ? '@container' : ''} ${className}`}
            style={{ zoom: phones[platform].scale }}
        >
            <Shot
                name={`${platform}-${screen}`}
                width={phones[platform].width}
                height={phones[platform].height}
                sizes={sizes}
                alt={`${alt}, in the ${phones[platform].label} app.`}
                priority={priority}
                className={`block overflow-hidden border border-rule shadow-lg ${crop ? 'rounded-t-[8cqw] border-b-0' : phones[platform].corners}`}
            />
        </span>
    );
}

/*
 * The iPhone and Android apps side by side, each a real capture of the same
 * screen. `screen` names the capture (`home`, `folder`, `scan`, `two-step` or `approve`); each phone keeps its
 * own proportions and the pair lines up along the bottom.
 */
export function Phones({
    screen,
    alt,
    sizes = '12rem',
    className = 'flex items-end justify-center gap-4 sm:gap-6',
    phoneClassName = 'w-40 sm:w-48',
    priority = false,
}: {
    screen: PhoneScreen;
    /* What both captures show, said once; each image adds which phone it is. */
    alt: string;
    sizes?: string;
    className?: string;
    phoneClassName?: string;
    priority?: boolean;
}) {
    return (
        <span className={className}>
            {(['ios', 'android'] as const).map((platform) => (
                <PhoneShot
                    key={platform}
                    platform={platform}
                    screen={screen}
                    sizes={sizes}
                    alt={alt}
                    priority={priority}
                    className={phoneClassName}
                />
            ))}
        </span>
    );
}
