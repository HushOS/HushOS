import { splitsIntoMonths } from '@/lib/billing/plans';
import { formatMoney } from '@/lib/platform/format';

/*
 * The pricing planner's answer, apart from its screen: which plan a total fits, for how many
 * people, and what lies past the biggest plan. One person is offered personal plans only, two or
 * more family plans only: a family plan is never sold to one person, and a personal plan never
 * holds a family. A plan fits with a tenth to spare, because versions, Trash and thumbnails count
 * too; within the plan but past that it is tight.
 */

export const HEADROOM = 0.9;

const MB = 1024 * 1024;
const GB = 1024 * MB;

/* Typical sizes: a phone photo, an hour of 1080p video, a PDF or document. */
export const PHOTO = 3 * MB;
export const VIDEO_HOUR = 4 * GB;
export const DOCUMENT = 0.5 * MB;

export type Kept = { photos: number; hours: number; documents: number };

/* What the sliders add up to: everyone's files together. */
export const totalOf = (kept: Kept) =>
    kept.photos * PHOTO + kept.hours * VIDEO_HOUR + kept.documents * DOCUMENT;

export type Range = { max: number; step: number };

/*
 * How far each slider goes. One person's reach about 1.1 TB in all, past the biggest personal
 * plan; a family's go five times as far (about 4.7 TB), past the biggest family plan, since they
 * count everyone's files. The steps stay the same either way, so changing People never moves a
 * value onto a new step, and every maximum is a whole number of steps.
 */
export function slidersFor(people: number): Record<keyof Kept, Range> {
    const family = people > 1;
    return {
        photos: { max: family ? 500_000 : 100_000, step: 500 },
        hours: { max: family ? 800 : 200, step: 1 },
        documents: { max: family ? 200_000 : 50_000, step: 100 },
    };
}

/* The values held within the sliders' reach, as when People goes back to one. */
export function keptWithin(kept: Kept, sliders: Record<keyof Kept, Range>): Kept {
    return {
        photos: Math.min(kept.photos, sliders.photos.max),
        hours: Math.min(kept.hours, sliders.hours.max),
        documents: Math.min(kept.documents, sliders.documents.max),
    };
}

export type Sized = {
    key: string;
    quotaBytes: number;
    /* A family plan's most members; a plan smaller than the family asked for is skipped. */
    maxMembers?: number;
};

export type FitAnswer<P extends Sized> =
    | { kind: 'empty' }
    | { kind: 'fits'; plan: P }
    | { kind: 'tight'; plan: P }
    /*
     * More than the biggest plan holds (`largest`, null when none takes this many people): sales
     * where the server names a contact, otherwise running HushOS on your own server.
     */
    | { kind: 'beyond'; largest: P | null; reach: 'contact' | 'self-host' };

export function fitAnswer<P extends Sized>({
    personal,
    family,
    people,
    total,
    contact,
}: {
    personal: readonly P[];
    family: readonly P[];
    people: number;
    total: number;
    contact: boolean;
}): FitAnswer<P> {
    if (total <= 0) return { kind: 'empty' };
    const offered =
        people > 1 ? family.filter((plan) => (plan.maxMembers ?? Infinity) >= people) : personal;
    const sorted = [...offered].sort((a, b) => a.quotaBytes - b.quotaBytes);
    const fits = sorted.find((plan) => total <= plan.quotaBytes * HEADROOM);
    if (fits) return { kind: 'fits', plan: fits };
    const tight = sorted.find((plan) => total <= plan.quotaBytes);
    if (tight) return { kind: 'tight', plan: tight };
    return {
        kind: 'beyond',
        largest: sorted.at(-1) ?? null,
        reach: contact ? 'contact' : 'self-host',
    };
}

/* A family plan's price for one billing period, in minor units of `currency`. */
export type FamilyPrice = {
    base: number;
    perMember: number;
    currency: string;
    includedMembers: number;
    interval: 'month' | 'year';
};

/* What a family of `people` pays a period: the base, plus each member past those included. */
export function familyCost(
    price: Pick<FamilyPrice, 'base' | 'perMember' | 'includedMembers'>,
    people: number,
) {
    return price.base + Math.max(0, people - price.includedMembers) * price.perMember;
}

/* What a plan costs one billing period, in minor units of `currency`. */
export type Cost = { amount: number; currency: string; interval: 'month' | 'year' };

/*
 * The planner's price: "$48 a year. That’s $4 a month.", and for a family the whole and each
 * person's part, "$156 a year for 8 people. That’s about $1.63 a month each." A part that isn't a
 * whole cent says "about"; one person's year that doesn't split into whole months says the year
 * alone, as the cards do (yearsByMonth).
 */
export function costLine({ amount, currency, interval }: Cost, people: number) {
    const money = (minor: number) => formatMoney(minor, currency);
    const months = interval === 'year' ? 12 : 1;
    const whole = `${money(amount)} ${interval === 'year' ? 'a year' : 'a month'}`;
    if (people === 1)
        return months === 12 && splitsIntoMonths(amount)
            ? `${whole}. That’s ${money(amount / 12)} a month.`
            : `${whole}.`;
    const each = amount / months / people;
    return `${whole} for ${people} people. That’s ${Number.isInteger(each) ? '' : 'about '}${money(Math.round(each))} a month each.`;
}

/*
 * Which part each of `dots` dots shows, in order: a part takes its share of the whole rounded to
 * whole dots, at least one when it holds anything, and the parts never take more dots than there
 * are. `null` is a dot left off.
 */
export function dotParts(shares: readonly number[], dots: number): (number | null)[] {
    const out: (number | null)[] = [];
    let start = 0;
    shares.forEach((share, part) => {
        const want = share > 0 ? Math.max(1, Math.round(share * dots)) : 0;
        const take = Math.min(want, dots - start);
        for (let index = 0; index < take; index++) out.push(part);
        start += take;
    });
    while (out.length < dots) out.push(null);
    return out;
}
