import { useQuery } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { cn } from 'cn';
import { type CSSProperties, type ReactNode, useEffect, useId, useState } from 'react';
import {
    costLine,
    dotParts,
    familyCost,
    fitAnswer,
    keptWithin,
    slidersFor,
    DOCUMENT,
    PHOTO,
    totalOf,
    VIDEO_HOUR,
    type Cost,
    type FamilyPrice,
} from '@/components/site/pricing/fit-answer';
import { TalkToUs, TextLink } from '@/components/site/site';
import { formatQuota } from '@/lib/platform/format';
import { salesContactQueryOptions } from '@/lib/site/social';

/*
 * Pricing's "What will you keep?": three sliders for the things people actually
 * store, a rough total, and the smallest plan it fits in, with its price and a field of dots
 * showing how full that plan would be and of what. The sizes are typical, not measured, and
 * the page says so; the plans and their sizes are the catalogue's own. Where
 * family plans are offered, a fourth slider says how many people: one person is
 * answered with personal plans, two or more with family plans (fit-answer.ts).
 * The plan it names carries its own button, the one its card on the page has.
 */

const MB = 1024 * 1024;
const GB = 1024 * MB;

export type FitPlan = {
    key: string;
    name: string;
    quotaBytes: number;
    action?: ReactNode;
    /* What it charges, at the interval and in the currency the cards show; Free has none. */
    cost?: Cost;
};

/* A family plan: its cost is worked out for the people chosen, from its own prices. */
export type FitFamilyPlan = Omit<FitPlan, 'cost' | 'action'> & {
    /* Its button, which takes the people chosen on to the checkout. */
    action?: (people: number) => ReactNode;
    maxMembers: number;
    price: FamilyPrice;
};

/* What the people slider shows and a screen reader hears. */
const peopleWords = (value: number) => (value === 1 ? 'Just me' : `${value} people`);

const count = new Intl.NumberFormat('en-GB');

/*
 * An estimate's size, as round as an estimate should be: whole GB from 10 GB, one
 * decimal below that (1000 MB reads as 1 GB), whole MB under it, TB from 1024 GB. Plan sizes keep
 * formatQuota, so "200 GB" reads as the plan cards do.
 */
function rough(bytes: number) {
    if (bytes >= 1024 * GB) return `${(bytes / (1024 * GB)).toFixed(1).replace(/\.0$/, '')} TB`;
    if (bytes >= 10 * GB) return `${Math.round(bytes / GB)} GB`;
    if (bytes >= 1000 * MB) return `${(bytes / GB).toFixed(1).replace(/\.0$/, '')} GB`;
    return `${Math.max(1, Math.round(bytes / MB))} MB`;
}

export function Slider({
    label,
    value,
    min = 0,
    max,
    step,
    unit,
    kind,
    onChange,
}: {
    label: string;
    value: number;
    min?: number;
    max: number;
    step: number;
    unit: (value: number) => string;
    /* Which of the dots it fills, so it takes their colour. */
    kind?: number;
    onChange: (value: number) => void;
}) {
    const id = useId();
    return (
        <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-4 text-[15px]">
                <label htmlFor={id} className="font-semibold">
                    {label}
                </label>
                {/* Read through aria-valuetext; shown here for sight. */}
                <span aria-hidden="true" className="text-muted-foreground tabular-nums">
                    {unit(value)}
                </span>
            </div>
            <input
                id={id}
                type="range"
                data-kind={kind}
                min={min}
                max={max}
                step={step}
                value={value}
                aria-valuetext={unit(value)}
                onChange={(event) => onChange(Number(event.target.value))}
                className="fits-range w-full pointer-coarse:h-11"
            />
        </div>
    );
}

/*
 * The plan as a bar of dots, filled column by column, as many lit as the share your files take.
 * Several shares fill it one after another, each in its own look from `looks` (the family post's
 * storage view: everyone's own files, then the family folders); a dot no share reaches is off.
 */
const DOTS = 120;

export function Fill({
    shares,
    looks = ['bg-primary'],
}: {
    shares: readonly number[];
    looks?: readonly string[];
}) {
    const parts = dotParts(shares, DOTS);
    return (
        <div
            aria-hidden="true"
            className="grid auto-cols-fr grid-flow-col grid-rows-3 gap-0.5 sm:gap-1"
        >
            {parts.map((part, index) => (
                <span
                    key={index}
                    className={cn(
                        'aspect-square rounded-full transition-colors duration-300',
                        part === null ? 'fit-dot-off bg-foreground/12' : looks[part],
                    )}
                />
            ))}
        </div>
    );
}

/*
 * A plan card's size as a small block of the same dots, lit on a log scale from 2 GB (one dot)
 * to 4 TB (all but one), so each step up a plan reads as more without the small ones vanishing.
 * Decoration: the size is in words beside it.
 */
const SIZE_DOTS = 36;
const SIZE_FLOOR = 2 * GB;
const SIZE_CEILING = 4 * 1024 * GB;

export function SizeDots({ quotaBytes }: { quotaBytes: number }) {
    const share =
        Math.log(Math.min(SIZE_CEILING, Math.max(SIZE_FLOOR, quotaBytes)) / SIZE_FLOOR) /
        Math.log(SIZE_CEILING / SIZE_FLOOR);
    const lit = 1 + Math.round(share * (SIZE_DOTS - 2));
    return (
        <div aria-hidden="true" className="grid w-fit grid-flow-col grid-rows-3 gap-[3px]">
            {Array.from({ length: SIZE_DOTS }, (_, index) => (
                <span
                    key={index}
                    className={cn(
                        'size-1.5 rounded-full',
                        index < lit ? 'bg-primary' : 'fit-dot-off bg-foreground/12',
                    )}
                />
            ))}
        </div>
    );
}

/*
 * The plan as a field of dots, one kind of thing after another in its slider's colour. The dots
 * stay put; only those that change fill or empty, one after another (`--wait`, identities.css).
 */
const KEPT_DOTS = 288;
const KINDS = ['Photos', 'Video', 'Documents'];

function KeptDots({ shares }: { shares: readonly number[] }) {
    const next = dotParts(shares, KEPT_DOTS);
    const key = next.join();
    const [shown, setShown] = useState({
        key,
        parts: next,
        /* The colour each dot has or last had, so one that empties fades out in its own. */
        kinds: next.map((part) => part ?? 0),
        waits: new Map<number, number>(),
    });
    if (key !== shown.key) {
        const changed = next.flatMap((part, index) => (part === shown.parts[index] ? [] : index));
        // Filling runs forwards; emptying runs back from the end.
        if (changed.every((index) => next[index] === null)) changed.reverse();
        const step = Math.min(4, 200 / Math.max(1, changed.length));
        setShown({
            key,
            parts: next,
            kinds: next.map((part, index) => part ?? shown.kinds[index]!),
            waits: new Map(changed.map((index, order) => [index, order * step])),
        });
    }
    return (
        <div aria-hidden="true" className="grid grid-cols-36 gap-[3px] sm:gap-1">
            {next.map((part, index) => (
                <span
                    key={index}
                    className={cn('kept-dot', part === null && 'fit-dot-off')}
                    data-kind={shown.kinds[index]}
                    data-lit={part !== null || undefined}
                    style={{ '--wait': `${shown.waits.get(index) ?? 0}ms` } as CSSProperties}
                />
            ))}
        </div>
    );
}

/* What a screen reader hears: the answer, once the sliders have been still for a moment. */
export function useSettled(text: string) {
    const [settled, setSettled] = useState(text);
    useEffect(() => {
        const timer = window.setTimeout(() => setSettled(text), 600);
        return () => window.clearTimeout(timer);
    }, [text]);
    return settled;
}

const headline =
    'text-[42px] leading-[1.02] font-extrabold tracking-[-0.035em] text-balance sm:text-[52px]';

export function FitPlanner({
    plans,
    families = [],
    error = null,
}: {
    plans: FitPlan[];
    /* Family plans, only where the page offers them; with none the planner has no people slider. */
    families?: FitFamilyPlan[];
    /* A checkout that failed from here, shown only while the answer is still that plan. */
    error?: { key: string; message: string } | null;
}) {
    const [people, setPeople] = useState(1);
    const [photos, setPhotos] = useState(20_000);
    const [hours, setHours] = useState(15);
    const [documents, setDocuments] = useState(2_000);
    const { data: contact } = useQuery(salesContactQueryOptions);
    const { hasSession } = useRouteContext({ from: '__root__' });
    const total = totalOf({ photos, hours, documents });
    const most = Math.max(0, ...families.map((plan) => plan.maxMembers));
    // Without family plans there is one person, whatever the slider was left at.
    const party = most > 1 ? Math.min(people, most) : 1;
    const sliders = slidersFor(party);
    // Back to one person, a slider past one person's reach comes back within it.
    function choosePeople(value: number) {
        setPeople(value);
        const kept = keptWithin({ photos, hours, documents }, slidersFor(value));
        setPhotos(kept.photos);
        setHours(kept.hours);
        setDocuments(kept.documents);
    }
    const answer = fitAnswer<FitPlan & { maxMembers?: number }>({
        personal: plans,
        family: families.map((plan) => ({
            ...plan,
            action: plan.action?.(party),
            cost: {
                amount: familyCost(plan.price, party),
                currency: plan.price.currency,
                interval: plan.price.interval,
            },
        })),
        people: party,
        total,
        // Sales is offered past the biggest plan only beside the family plans; without them the
        // planner ends at self-hosting, as it always has.
        contact: most > 1 && Boolean(contact),
    });
    const named = answer.kind === 'fits' || answer.kind === 'tight' ? answer.plan : undefined;
    // en-GB on server and browser alike, as the counts are, so the numbers hydrate unchanged.
    const quota = (bytes: number) => formatQuota(bytes, 'en-GB');
    const amount = rough(total);
    const more =
        answer.kind === 'beyond' && answer.largest
            ? `More than ${quota(answer.largest.quotaBytes)}.`
            : 'More than any plan holds.';
    const ask = 'Tell us how much you need, and we’ll find you a plan.';
    const about = party > 1 ? `About ${amount} for ${peopleWords(party)}.` : `About ${amount}.`;
    // The dots are the plan it names, the biggest one when nothing holds it all, none when empty.
    const room = Number(
        named?.quotaBytes ?? (answer.kind === 'beyond' ? answer.largest?.quotaBytes : 0) ?? 0,
    );
    const price = !named
        ? ''
        : named.cost
          ? costLine(named.cost, party)
          : hasSession
            ? 'Nothing to pay.'
            : 'Nothing to pay, no card needed.';
    const kept = [photos * PHOTO, hours * VIDEO_HOUR, documents * DOCUMENT];
    const spoken = useSettled(
        answer.kind === 'empty'
            ? 'Nothing yet.'
            : answer.kind === 'fits'
              ? `${about} ${answer.plan.name} fits, ${quota(answer.plan.quotaBytes)}. ${price}`
              : answer.kind === 'tight'
                ? `${about} ${answer.plan.name} just fits, ${quota(answer.plan.quotaBytes)}. ${price}`
                : answer.reach === 'contact'
                  ? `${about} ${more} ${ask}`
                  : `${about} More than any plan holds.`,
    );
    return (
        <section aria-labelledby="fit-title" className="mt-20">
            <div className="kept id-edge grid gap-x-14 gap-y-8 rounded-[20px] bg-[var(--id-raised,var(--card))] px-4.5 py-5.5 max-sm:rounded-2xl sm:p-9 lg:grid-cols-[5fr_6fr]">
                <div className="flex flex-col gap-5">
                    <h2
                        id="fit-title"
                        className="text-[27px] leading-[1.06] font-extrabold tracking-[-0.03em] sm:text-[32px]"
                    >
                        What will you keep?
                    </h2>
                    {most > 1 && (
                        <Slider
                            label="People"
                            value={party}
                            min={1}
                            max={most}
                            step={1}
                            unit={peopleWords}
                            onChange={choosePeople}
                        />
                    )}
                    <Slider
                        label="Photos"
                        kind={0}
                        value={photos}
                        max={sliders.photos.max}
                        step={sliders.photos.step}
                        unit={(value) => count.format(value)}
                        onChange={setPhotos}
                    />
                    <Slider
                        label="Hours of video"
                        kind={1}
                        value={hours}
                        max={sliders.hours.max}
                        step={sliders.hours.step}
                        unit={(value) => count.format(value)}
                        onChange={setHours}
                    />
                    <Slider
                        label="Documents"
                        kind={2}
                        value={documents}
                        max={sliders.documents.max}
                        step={sliders.documents.step}
                        unit={(value) => count.format(value)}
                        onChange={setDocuments}
                    />
                    <p className="text-[15px] leading-normal text-muted-foreground">
                        Counting 3 MB a photo, 4 GB an hour of 1080p video and 512 KB a document.
                        Yours will vary.
                    </p>
                </div>
                <div className="flex flex-col justify-between gap-5">
                    {/* An output is a status region: read when it changes, not on every step. */}
                    <output className="sr-only">{spoken}</output>
                    <div>
                        <p className="text-muted-foreground tabular-nums">
                            {total ? `About ${amount} in all` : 'Nothing yet'}
                        </p>
                        <p className={cn(headline, 'mt-1')}>
                            {answer.kind === 'empty'
                                ? 'Move a slider.'
                                : answer.kind === 'fits'
                                  ? `${answer.plan.name} fits.`
                                  : answer.kind === 'tight'
                                    ? `${answer.plan.name} just fits.`
                                    : more}
                        </p>
                        {/* Two lines of room, so a longer price moves nothing under it. */}
                        <p className="mt-2 min-h-[2.8em] text-[19px] leading-[1.4] font-semibold text-pretty tabular-nums sm:text-[21px]">
                            {answer.kind === 'beyond'
                                ? answer.reach === 'contact'
                                    ? ask
                                    : 'Run HushOS on your own server and set each account’s storage yourself.'
                                : price}
                        </p>
                    </div>
                    <div>
                        <KeptDots shares={kept.map((bytes) => bytes / room)} />
                        <ul className="mt-3.5 flex flex-wrap gap-x-4.5 gap-y-1 text-sm text-muted-foreground">
                            {KINDS.map((kind, index) => (
                                <li key={kind} className="flex items-center gap-1.5">
                                    <span
                                        aria-hidden="true"
                                        className="kept-dot size-2.5"
                                        data-kind={index}
                                        data-lit
                                    />
                                    {kind}
                                </li>
                            ))}
                            {room > 0 && <li>All the dots are {quota(room)}</li>}
                        </ul>
                    </div>
                    <div className="flex min-h-11 flex-col gap-3 text-[15px] text-muted-foreground sm:flex-row sm:items-center sm:gap-5">
                        {named ? (
                            <>
                                {named.action}
                                <span className="text-pretty">
                                    {answer.kind === 'tight'
                                        ? 'Versions and the trash use room too.'
                                        : 'Leaves at least a tenth for versions and the trash.'}
                                </span>
                            </>
                        ) : (
                            answer.kind === 'beyond' &&
                            (answer.reach === 'contact' ? (
                                <TalkToUs subject="More storage" className="w-full sm:w-fit" />
                            ) : (
                                <TextLink href="https://github.com/HushOS/HushOS/blob/main/docs/self-hosting.md">
                                    Read the self-hosting guide
                                </TextLink>
                            ))
                        )}
                    </div>
                    {error && error.key === named?.key && (
                        <p
                            role="alert"
                            className="rounded-md bg-destructive-soft px-4 py-3 text-sm text-destructive"
                        >
                            {error.message}
                        </p>
                    )}
                </div>
            </div>
        </section>
    );
}
