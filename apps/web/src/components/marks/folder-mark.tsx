import { colourHue } from '@hushos/drive/colour';
import { cn } from 'cn';
import type { CSSProperties } from 'react';

/*
 * A folder: two solid sheets, the back darker than the front (DESIGN.md → Shapes).
 * With `colour` (a folder's own, see @hushos/drive colour.ts) the sheets take its
 * hue at the theme's folder steps (styles.css); without, the plain folder tokens.
 */
export function FolderMark({
    box,
    colour,
    className,
}: {
    box: number;
    colour?: string;
    className?: string;
}) {
    const tint = folderTint(colour);
    return (
        <span
            aria-hidden="true"
            data-folder-colour={tint['data-folder-colour']}
            className={cn('flex shrink-0 items-center justify-center', className)}
            style={{ width: box, height: box, ...tint.style }}
        >
            <svg width={box} height={box * 0.82} viewBox="0 0 56 46">
                <path
                    d="M0 6a6 6 0 0 1 6-6h14l6 6h24a6 6 0 0 1 6 6v28a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V6Z"
                    fill="var(--folder-back)"
                />
                <path
                    d="M0 14a6 6 0 0 1 6-6h44a6 6 0 0 1 6 6v26a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V14Z"
                    fill="var(--folder-front)"
                />
            </svg>
        </span>
    );
}

/*
 * What puts an element in a folder's own colour (styles.css [data-folder-colour]): its
 * --folder-front and --folder-back for the folder mark, and for anything else drawn in
 * the folder's colour, such as its row as a drop target. None is the plain folder colour.
 */
export function folderTint(colour: string | null | undefined): {
    'data-folder-colour'?: '';
    style?: CSSProperties;
} {
    if (!colour) return {};
    const { hue, strength } = colourHue(colour);
    return {
        'data-folder-colour': '',
        style: { '--fh': hue.toFixed(1), '--fs': strength.toFixed(3) } as CSSProperties,
    };
}

/* A swatch for a colour in a picker: the colour at a folder front's weight, the same in every theme. */
const SWATCH_LIGHTNESS = 0.74;
const SWATCH_CHROMA = 0.13;
export function swatchColour(colour: string) {
    const { hue, strength } = colourHue(colour);
    return `oklch(${SWATCH_LIGHTNESS} ${(SWATCH_CHROMA * strength).toFixed(3)} ${hue.toFixed(1)})`;
}

/* The same swatch as `#rrggbb` (OKLCH to sRGB, clipped), so what is drawn on it can be measured. */
export function swatchHex(colour: string) {
    const { hue, strength } = colourHue(colour);
    const chroma = SWATCH_CHROMA * strength;
    const a = chroma * Math.cos((hue * Math.PI) / 180);
    const b = chroma * Math.sin((hue * Math.PI) / 180);
    const l = (SWATCH_LIGHTNESS + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (SWATCH_LIGHTNESS - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (SWATCH_LIGHTNESS - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const linear = [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    return `#${linear
        .map((c) => {
            const v = Math.min(1, Math.max(0, c));
            const encoded = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
            return Math.round(encoded * 255)
                .toString(16)
                .padStart(2, '0');
        })
        .join('')}`;
}
