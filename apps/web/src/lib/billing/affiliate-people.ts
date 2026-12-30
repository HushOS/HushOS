import type { AffiliatePeriods, AffiliatePerson, AffiliatePlace } from '@hushos/billing/api';
import { allBelow, chainAbove, type InTree } from '@/lib/billing/affiliate-tree';
import { NOTHING } from '@/lib/billing/earnings';
import { describeCommission, basisPoints } from '@/lib/billing/percent';
import { formatMoney } from '@/lib/platform/format';

/* The people on an affiliate's own page as the lines of a tree with the reader on top, and what is said of each. */

export const PERIODS = [
    { value: 'week', label: '7 days' },
    { value: 'month', label: '30 days' },
    { value: 'all', label: 'All time' },
] as const satisfies { value: keyof AffiliatePeriods; label: string }[];
export type Period = (typeof PERIODS)[number]['value'];

/* What was earned, a line for each currency in the order the money above has them, or a dash. */
export function earnedLines(earned: Record<string, number>) {
    const lines = Object.entries(earned)
        .filter(([, amount]) => amount !== 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, amount]) => formatMoney(amount, currency));
    return lines.length ? lines : [NOTHING];
}

/* Their account is gone, and their name with it. */
export const personName = ({ name }: Pick<AffiliatePerson, 'name'>) => name ?? 'Deleted affiliate';

/* Beside a name: nothing for somebody who works. One who doesn't by themselves is held by the nearest paused above. */
export function personState(person: AffiliatePerson, place: AffiliatePlace) {
    if (person.state === 'removed') return 'Removed';
    if (person.state === 'paused') return 'Paused';
    if (person.state === 'working') return null;
    const above = chainAbove(person, place.people).find(({ state }) => state === 'paused');
    return above ? `Paused with ${personName(above)}` : 'Paused with you';
}

export type Line = InTree & {
    name: string;
    code: string | null;
    url: string | null;
    works: boolean;
    commissionBps: number | null;
    /* Of an order they sell, what is left for the reader; none beside the reader's own. */
    keepBps: number | null;
    state: string | null;
    figures: AffiliatePeriods;
    person: AffiliatePerson | null;
};

const lineOf = (person: AffiliatePerson, place: AffiliatePlace): Line => ({
    ...person,
    name: personName(person),
    works: person.state === 'working',
    state: personState(person, place),
    person,
});

/* The reader, everybody below them with whoever was removed last, and what came by people below them no more. */
export function linesOf(place: AffiliatePlace): Line[] {
    const people = [...place.people].sort(
        (a, b) => Number(a.state === 'removed') - Number(b.state === 'removed'),
    );
    const none = { code: null, url: null, works: false, commissionBps: null, keepBps: null };
    return [
        {
            ...none,
            id: place.id,
            parentId: null,
            name: 'You',
            code: place.code,
            url: place.url,
            works: place.state === 'working',
            commissionBps: place.earns ? place.commissionBps : null,
            state: null,
            figures: place.own,
            person: null,
        },
        ...people.map((person) => lineOf(person, place)),
        ...(place.elsewhere
            ? [
                  {
                      ...none,
                      id: 'elsewhere',
                      parentId: null,
                      name: 'No longer below you',
                      state: null,
                      figures: place.elsewhere,
                      person: null,
                  },
              ]
            : []),
    ];
}

/* The place on this page that somebody is below, and them. */
export function findPerson(places: AffiliatePlace[], id: string) {
    for (const place of places) {
        const person = place.people.find((one) => one.id === id);
        if (person) return { place, person };
    }
    return null;
}

/* Who works below somebody, at any depth. */
const stillBelow = (person: AffiliatePerson, people: AffiliatePerson[]) =>
    allBelow(person, people).filter(({ state }) => state !== 'removed');

/* A commission as it is typed: what it comes to, what the reader keeps and who goes down with it, or what is wrong. */
export function commissionWords(typed: string, person: AffiliatePerson, place: AffiliatePlace) {
    const bps = basisPoints(typed);
    if (bps === null) return { problem: 'Enter a percentage, with up to two decimals.' };
    if (bps > place.commissionBps)
        return {
            problem: `You get ${describeCommission(place.commissionBps)}, so they can’t get more.`,
        };
    if (bps < LOWEST_BPS)
        return { problem: `They get at least ${describeCommission(LOWEST_BPS)}.` };
    const along = stillBelow(person, place.people).filter((one) => one.commissionBps > bps);
    const down = `to ${describeCommission(bps)} too.`;
    return {
        bps,
        same: bps === person.commissionBps,
        does: [
            `You keep ${describeCommission(place.commissionBps - bps)}.`,
            along.length === 1 && `${personName(along[0]!)} goes down ${down}`,
            along.length > 1 && `${along.length} below them go down ${down}`,
        ]
            .filter(Boolean)
            .join(' '),
    };
}
/* As packages/db has it (LOWEST_COMMISSION_BPS); the server decides. */
const LOWEST_BPS = 100;

/* A code as it is typed: what giving it does, or what is wrong. */
export function codeWords(typed: string, person: AffiliatePerson) {
    const code = typed.trim().toUpperCase();
    if (!/^[A-Z0-9]{3,32}$/.test(code)) return { problem: 'A code is 3 to 32 letters and digits.' };
    if (code === person.code) return { same: true };
    return { does: `${person.code} stops working. Their link stays.` };
}

/* Those below stop with them, and are named as many as they are. */
export function pausedWords(person: AffiliatePerson, people: AffiliatePerson[]) {
    const stopped = allBelow(person, people).filter(({ state }) => state === 'working').length;
    return `${personName(person)} paused${stopped ? `, with ${stopped} below` : ''}`;
}

export function removalWords(person: AffiliatePerson, people: AffiliatePerson[]) {
    const up = people.filter((one) => one.parentId === person.id && one.state !== 'removed');
    return [
        'Their code stops for good. They keep earning from people they brought.',
        up.length === 1 && `${personName(up[0]!)} moves up to you.`,
        up.length > 1 && `${up.length} people move up to you.`,
    ]
        .filter(Boolean)
        .join(' ');
}

/* What to say when a change came back with an error: HushOS's own words, or that nobody knows whether it was made. */
export const unsure = (error: unknown) =>
    (error as { answered?: unknown } | null)?.answered === true && error instanceof Error
        ? error.message
        : 'No answer came back. Look here again before you try once more.';
