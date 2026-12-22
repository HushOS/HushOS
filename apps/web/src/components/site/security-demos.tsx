import { paddedLength } from '@hushos/crypto/padding';
import { cn } from 'cn';
import { useId, useState } from 'react';
import { SiteSwitch } from '@/components/site/site';

/*
 * The security pages' hands-on parts: the link and the padding on /security, both sides of one
 * file on /security/exact. Each one shows a mechanism the text already states, with the real rule
 * where there is one (the padding is the app's own Padmé function), and made-up sample values
 * where a value would be private (a link's token and secret, a file's ids).
 */

/* KB, MB, GB in 1024s, as everywhere in HushOS. */
function formatBytes(bytes: number) {
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    const digits = value < 10 ? 2 : value < 100 ? 1 : 0;
    return `${Number(value.toFixed(digits))} ${units[unit]}`;
}

const frame = 'mt-6 rounded-xl border border-rule bg-[var(--id-raised,var(--card))] p-4 sm:p-5';
/* Beside one of /security's short answers. */
const aside =
    'mt-4.5 rounded-[14px] bg-[var(--id-raised,var(--card))] p-4 text-[15px] sm:px-5.5 sm:py-5';

/* ── A link, taken apart ─────────────────────────────────────────────── */

const linkParts = [
    {
        text: 'https://hushos.com',
        note: 'Sent to us. Where the link points, like any address.',
    },
    {
        text: '/s/Qm9vZGxlLWZha2UtdG9rZW4',
        note: 'Sent to us. Which link this is. It opens nothing on its own.',
    },
    {
        text: '#c2FtcGxlLXNlY3JldC1uZXZlci1zZW50',
        note: 'Never sent. This is the key, and it stays on the screen of whoever opens the link.',
    },
];

export function LinkAnatomy() {
    const [chosen, setChosen] = useState(2);
    return (
        <div className={aside}>
            <p className="font-mono text-sm leading-[1.7] break-all">
                {linkParts.map(({ text }, index) => (
                    <button
                        key={text}
                        type="button"
                        aria-pressed={chosen === index}
                        onClick={() => setChosen(index)}
                        className="inline cursor-pointer rounded-xs px-0.5 py-px text-left break-all aria-pressed:bg-accent aria-pressed:text-accent-foreground forced-colors:aria-pressed:underline"
                    >
                        {text}
                    </button>
                ))}
            </p>
            {/* Two lines of room on a phone, so a shorter note moves nothing under it. */}
            <p aria-live="polite" className="mt-2.5 min-h-[4.8em] sm:min-h-0">
                {linkParts[chosen]!.note}
            </p>
        </div>
    );
}

/* ── Padding ─────────────────────────────────────────────────────────── */

/* The smallest size that pads to the same bucket: the sizes we cannot tell apart. */
function bucketStart(padded: number) {
    let low = 0;
    let high = padded;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (paddedLength(middle) < padded) low = middle + 1;
        else high = middle;
    }
    return low;
}

/* A slider from 1 KB to 4 GB, spaced by powers so small files get room too. */
const STEPS = 1000;
const MIN = Math.log2(1024);
const MAX = Math.log2(4 * 1024 ** 3);
const sizeAt = (step: number) => Math.round(2 ** (MIN + ((MAX - MIN) * step) / STEPS));

export function PaddingDemo() {
    const [step, setStep] = useState(560);
    const size = sizeAt(step);
    const padded = paddedLength(size);
    const inputId = useId();
    return (
        <div className={aside}>
            <label htmlFor={inputId} className="block text-[17px] font-semibold">
                Your file: <span className="tabular-nums">{formatBytes(size)}</span>
            </label>
            <input
                id={inputId}
                type="range"
                min={0}
                max={STEPS}
                value={step}
                onChange={(event) => setStep(Number(event.target.value))}
                aria-valuetext={formatBytes(size)}
                className="fits-range mt-2 w-full pointer-coarse:h-11"
            />
            {/* The result is read out as the slider moves; the label alone is not re-read. */}
            <dl
                aria-live="polite"
                aria-atomic="true"
                className="mt-2 grid gap-2.5 tabular-nums sm:grid-cols-2 sm:gap-5"
            >
                <div>
                    <dt className="text-muted-foreground">Padded to</dt>
                    <dd className="text-[17px] font-bold">{formatBytes(padded)}</dd>
                </div>
                <div>
                    <dt className="text-muted-foreground">Looks the same as</dt>
                    <dd className="text-[17px] font-bold">
                        {formatBytes(bucketStart(padded))} to {formatBytes(padded)}
                    </dd>
                </div>
            </dl>
            <p className="mt-3 text-muted-foreground">
                For a file without a thumbnail. A thumbnail is padded with it.
            </p>
        </div>
    );
}

/* ── The same file, from both sides ─────────────────────────────────── */

const SAMPLE_SIZE = 1_268_734;

export function ServerView({
    note = 'The ids are made up; the rest follows the table below.',
}: {
    /* What follows "One sample file." on a page without the security page's table. */
    note?: string;
}) {
    const [view, setView] = useState<'you' | 'us'>('us');
    const rows: [string, string][] =
        view === 'you'
            ? [
                  ['Name', 'Flat lease.pdf'],
                  ['Folder', 'Family › Lisbon 2026'],
                  ['Size', formatBytes(SAMPLE_SIZE)],
                  ['Contents', 'The lease, page by page'],
                  ['Changed', '14 Sept, 09:12'],
              ]
            : [
                  ['Name', 'Locked, unreadable to us'],
                  ['Folder', 'Item 0192f3a1-… inside 0192f2c7-…'],
                  ['Size', `About ${formatBytes(paddedLength(SAMPLE_SIZE))}, padded`],
                  ['Contents', 'Locked pieces in storage'],
                  ['Changed', 'Locked; we see a save on 14 Sept, 09:14, by your account'],
              ];
    return (
        <figure className={frame}>
            <SiteSwitch
                label="Seen by"
                value={view}
                onChange={setView}
                options={[
                    { value: 'you', label: 'You' },
                    { value: 'us', label: 'Us' },
                ]}
            />
            <dl className="mt-4 text-[15px]">
                {rows.map(([term, value]) => (
                    <div
                        key={term}
                        className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 border-b border-rule py-2.5 last:border-b-0"
                    >
                        <dt className="text-muted-foreground">{term}</dt>
                        <dd
                            className={cn(
                                'font-semibold',
                                view === 'us' && term === 'Folder' && 'font-mono text-sm',
                            )}
                        >
                            {value}
                        </dd>
                    </div>
                ))}
            </dl>
            <figcaption className="mt-3 text-xs text-muted-foreground">
                One sample file. {note}
            </figcaption>
        </figure>
    );
}
