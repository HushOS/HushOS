import { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { PhotoInfo } from '@/lib/images/photo-info';
import cleaned from '../../content/blog/photos/tart-cleaned.jpg?url';
import taken from '../../content/blog/photos/tart.jpg?url';

/*
 * The photo location post's hands-on piece: a picture that shows nothing of where it was taken, and
 * what its file says. Nothing here is staged: the button fetches the picture above it from this site
 * and reads it in the page with the reader the app's Info uses (lib/images/photo-info.ts), so the pin
 * is where the file puts it. Then the same for a copy without its details. No map service is asked.
 *
 * The photo is e2e/fixtures/photos/nata.jpg (CC0), made smaller. The details in tart.jpg are made up:
 * a public square in Lisbon, a day, and a phone that doesn't exist.
 */

type Step = 'ask' | 'taken' | 'cleaned';

const dayFormat = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
});

async function look(url: string) {
    const [{ readPhotoInfo }, response] = await Promise.all([
        import('@/lib/images/photo-info'),
        fetch(url),
    ]);
    if (!response.ok) throw new Error('The photo didn’t load.');
    const bytes = new Uint8Array(await response.arrayBuffer());
    return readPhotoInfo({
        size: bytes.length,
        read: async (offset, length) => bytes.subarray(offset, offset + length),
    });
}

export function PhotoSays() {
    const [step, setStep] = useState<Step>('ask');
    const [info, setInfo] = useState<PhotoInfo | null>(null);
    const [reading, setReading] = useState(false);
    const [failed, setFailed] = useState(false);
    const place = info?.place && info.place !== 'unread' ? info.place : null;

    async function read(next: 'taken' | 'cleaned') {
        setReading(true);
        setFailed(false);
        try {
            setInfo(await look(next === 'taken' ? taken : cleaned));
            setStep(next);
        } catch {
            setFailed(true);
        }
        setReading(false);
    }

    const rows = [
        {
            label: 'Where',
            value:
                place &&
                `${(place.latitudeE6 / 1e6).toFixed(5)}, ${(place.longitudeE6 / 1e6).toFixed(5)}`,
        },
        {
            label: 'When',
            value:
                info?.taken &&
                `${dayFormat.format(new Date(`${info.taken}Z`))}, ${info.taken.slice(11, 16)}`,
        },
        { label: 'With', value: info?.camera },
    ];

    return (
        <section
            aria-labelledby="photo-says-title"
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <p id="photo-says-title" className="text-lg font-bold">
                Where was this taken?
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
                <img
                    src={step === 'cleaned' ? cleaned : taken}
                    alt="A custard tart on a white paper napkin"
                    width={960}
                    height={805}
                    loading="lazy"
                    className="m-0 aspect-[4/3] w-full rounded-md object-cover"
                />
                <div className="relative aspect-[4/3] overflow-hidden rounded-md bg-background">
                    {place ? (
                        <SquareMap
                            latitude={place.latitudeE6 / 1e6}
                            longitude={place.longitudeE6 / 1e6}
                        />
                    ) : (
                        <p className="absolute inset-0 m-0 grid place-content-center p-6 text-center text-[15px] text-muted-foreground">
                            {step === 'cleaned'
                                ? 'Nowhere to put the pin'
                                : 'A tart. No street, no sign, no clue.'}
                        </p>
                    )}
                </div>
            </div>
            <dl className="m-0 grid gap-x-6 gap-y-2 sm:grid-cols-3">
                {rows.map(({ label, value }) => (
                    <div
                        key={label}
                        className="flex items-baseline gap-4 sm:block sm:min-h-[3.25rem]"
                    >
                        <dt className="w-12 shrink-0 text-sm text-muted-foreground">{label}</dt>
                        <dd className="m-0 text-[15px] leading-snug font-bold">
                            {value || (step === 'ask' ? 'You can’t tell' : 'Doesn’t say')}
                        </dd>
                    </div>
                ))}
            </dl>
            <p
                aria-live="polite"
                className="m-0 min-h-[7rem] text-[17px] leading-relaxed text-pretty sm:min-h-[3.75rem]"
            >
                {failed
                    ? 'The photo didn’t load. Check your connection and try again.'
                    : lines[step]}
            </p>
            <div>
                {step === 'cleaned' ? (
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                            setStep('ask');
                            setInfo(null);
                        }}
                    >
                        Start again
                    </Button>
                ) : (
                    <Button
                        type="button"
                        aria-busy={reading}
                        onClick={() => !reading && void read(step === 'ask' ? 'taken' : 'cleaned')}
                    >
                        {step === 'ask' ? 'Read the photo' : 'Read a cleaned copy'}
                    </Button>
                )}
            </div>
        </section>
    );
}

const lines: Record<Step, string> = {
    ask: 'Looking won’t help. But the picture is only half of what’s in the file.',
    taken: 'A café on a square, on a Saturday afternoon. Your browser just read that out of the picture, and so can anyone you send it to.',
    cleaned: 'Same tart, same crumbs. The picture is all that’s left in the file.',
};

/*
 * The streets around the square, drawn by hand in metres from the Rua Augusta arch, along the streets'
 * own tilt; close enough to put a pin on, and nobody's map but ours.
 */
const ARCH = { latitude: 38.7084, longitude: -9.1368 };
const TILT = -16;
const columns = [
    [-290, 55],
    [-225, 60],
    [-155, 55],
    [-88, 36],
    [-42, 34],
    [8, 34],
    [52, 36],
    [102, 48],
    [162, 60],
    [234, 80],
] as const;
const blocks = [-22, -70, -118, -166, -214, -262];

function SquareMap({ latitude, longitude }: { latitude: number; longitude: number }) {
    const x = (longitude - ARCH.longitude) * 86_860;
    const y = (ARCH.latitude - latitude) * 111_000;
    return (
        <svg
            viewBox="-140 -72 400 300"
            role="img"
            aria-label="A map of central Lisbon with a pin on the east side of Praça do Comércio"
            className="absolute inset-0 size-full"
        >
            <g transform={`rotate(${TILT})`}>
                <g className="fill-foreground/12">
                    {blocks.flatMap((top) =>
                        columns.map(([left, width]) => (
                            <rect
                                key={`${left} ${top}`}
                                x={left}
                                y={top}
                                width={width}
                                height={38}
                            />
                        )),
                    )}
                    <rect x={-150} y={28} width={50} height={160} />
                    <rect x={102} y={28} width={48} height={160} />
                    <rect x={-300} y={28} width={135} height={160} />
                    <rect x={164} y={28} width={150} height={130} />
                </g>
                <rect x={-400} y={212} width={900} height={300} className="fill-primary/25" />
                <text
                    x={0}
                    y={100}
                    textAnchor="middle"
                    className="fill-muted-foreground text-[15px] font-medium"
                >
                    <tspan x={0}>Praça do</tspan>
                    <tspan x={0} dy={18}>
                        Comércio
                    </tspan>
                </text>
                <text
                    x={105}
                    y={238}
                    textAnchor="middle"
                    className="fill-foreground text-[15px] font-medium"
                >
                    River Tagus
                </text>
            </g>
            <g transform={`translate(${x} ${y})`}>
                <circle r={16} className="fill-primary/25" />
                <path
                    d="M0 0C-4 -9 -13 -15 -13 -26A13 13 0 0 1 13 -26C13 -15 4 -9 0 0Z"
                    className="fill-primary stroke-background"
                    strokeWidth={2}
                />
                <circle cy={-26} r={4.5} className="fill-background" />
            </g>
        </svg>
    );
}
