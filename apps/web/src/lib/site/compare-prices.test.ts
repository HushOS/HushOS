import type { Catalogue, FamilyPlan, Plan } from '@hushos/billing/api';
import { describe, expect, test } from 'vitest';
import type { PriceRow } from './compare';
import { priceRows } from './compare-prices';

const GIB = 1024 ** 3;

function personal(name: string, gib: number, interval: 'month' | 'year', usd: number): Plan {
    return {
        id: `${name}-${interval}`,
        name: `${name} (${interval === 'year' ? 'yearly' : 'monthly'})`,
        description: null,
        interval,
        amount: usd,
        currency: 'usd',
        prices: { usd },
        quotaBytes: String(gib * GIB),
        recommended: false,
    };
}

function family(interval: 'month' | 'year', overrides: Partial<FamilyPlan> = {}): FamilyPlan {
    return {
        id: `family-${interval}`,
        name: 'Family Pro',
        description: null,
        interval,
        tier: 'pro',
        recommended: true,
        prices: { usd: { base: 19200, perMember: 1500 } },
        includedMembers: 4,
        maxMembers: 20,
        quotaBytes: String(2048 * GIB),
        ...overrides,
    };
}

const catalogue = (plans: Plan[], families: FamilyPlan[] = []): Catalogue => ({
    enabled: true,
    plans,
    families,
    freeQuotaBytes: String(2 * GIB),
});

const max = [personal('Max', 1024, 'month', 1500), personal('Max', 1024, 'year', 14400)];
const oneTb: PriceRow = {
    who: 'One, 1 TB',
    people: 1,
    ours: '1 TB',
    other: { year: '$163.08', plan: 'Theirs, 1 TB' },
};
const fourTb: PriceRow = {
    who: 'One, 4 TB',
    people: 1,
    ours: '4 TB',
    other: { year: '$383.88', plan: 'Theirs, 4 TB' },
};
const shared = (people: number): PriceRow => ({
    who: `${people} people`,
    people,
    ours: '2 TB',
    other: { none: 'No family plan.' },
});

/* What our side of each row says, by the row's name. */
const said = (rows: PriceRow[], from: Catalogue) =>
    Object.fromEntries(priceRows(rows, from).map(({ topic, hushos }) => [topic, hushos.short]));

describe('one person', () => {
    test('a size nobody sells has no plan, and a size the server sells has its yearly price', () => {
        expect(said([oneTb, fourTb], catalogue(max))).toEqual({
            'One, 1 TB': '$144 a year.',
            'One, 4 TB': 'No plan this size.',
        });
        const ultra = personal('Ultra', 4096, 'year', 48000);
        expect(said([oneTb, fourTb], catalogue([...max, ultra]))).toEqual({
            'One, 1 TB': '$144 a year.',
            'One, 4 TB': '$480 a year.',
        });
    });

    test('a size sold only by the month, or not in dollars, loses its row instead of being denied', () => {
        const monthly = personal('Ultra', 4096, 'month', 5000);
        const euros: Plan = {
            ...personal('Ultra', 4096, 'year', 48000),
            currency: 'eur',
            prices: { eur: 48000 },
        };
        for (const plan of [monthly, euros])
            expect(said([oneTb, fourTb], catalogue([...max, plan]))).toEqual({
                'One, 1 TB': '$144 a year.',
            });
    });

    test('a family plan of the same size is not a plan for one', () => {
        const pool = family('year', { quotaBytes: String(4096 * GIB) });
        expect(said([oneTb, fourTb], catalogue(max, [pool]))).toMatchObject({
            'One, 4 TB': 'No plan this size.',
        });
    });
});

describe('a family', () => {
    test('pays for the people past those included, by the year', () => {
        const sold = catalogue([], [family('month'), family('year')]);
        expect(said([shared(4), shared(6), shared(10)], sold)).toEqual({
            '4 people': '$192 a year.',
            '6 people': '$222 a year.',
            '10 people': '$282 a year.',
        });
    });

    test('too many people for the plan have none, and a plan without a yearly price loses the row', () => {
        const small = family('year', { maxMembers: 6 });
        expect(said([shared(6), shared(10)], catalogue([], [small]))).toEqual({
            '6 people': '$222 a year.',
            '10 people': 'No plan this size.',
        });
        expect(said([oneTb, shared(6)], catalogue(max, [family('month')]))).toEqual({
            'One, 1 TB': '$144 a year.',
        });
    });
});

test('with no price of ours to show there is no table', () => {
    expect(priceRows([oneTb, fourTb, shared(6)], catalogue([]))).toEqual([]);
    expect(priceRows([oneTb, fourTb], catalogue([personal('Max', 1024, 'month', 1500)]))).toEqual(
        [],
    );
});
