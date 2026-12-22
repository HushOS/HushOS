import { describe, expect, test } from 'vitest';
import {
    costLine,
    familyCost,
    fitAnswer,
    HEADROOM,
    keptWithin,
    slidersFor,
    totalOf,
    type FamilyPrice,
} from './fit-answer';

const GB = 1024 ** 3;
const TB = 1024 * GB;

/* The shape of the catalogue HushOS sells: Free and three personal sizes, three family pools. */
const personal = [
    { key: 'free', quotaBytes: 2 * GB },
    { key: 'plus', quotaBytes: 200 * GB },
    { key: 'pro', quotaBytes: 500 * GB },
    { key: 'max', quotaBytes: 1 * TB },
];
const family = [
    { key: 'family-plus', quotaBytes: 800 * GB, maxMembers: 20 },
    { key: 'family-pro', quotaBytes: 2 * TB, maxMembers: 20 },
    { key: 'family-max', quotaBytes: 4 * TB, maxMembers: 20 },
];
const personalKeys = new Set(personal.map((plan) => plan.key));
const familyKeys = new Set(family.map((plan) => plan.key));

const answer = (people: number, total: number, contact = true) =>
    fitAnswer({ personal, family, people, total, contact });
const keyOf = (result: ReturnType<typeof answer>) =>
    result.kind === 'fits' || result.kind === 'tight'
        ? result.plan.key
        : result.kind === 'beyond'
          ? result.largest?.key
          : undefined;

describe('fitAnswer', () => {
    test('one person is never offered a family plan, even past the biggest personal plan', () => {
        for (const total of [1 * GB, 700 * GB, 0.95 * TB, 1.1 * TB, 3 * TB, 10 * TB]) {
            const result = answer(1, total);
            expect(familyKeys.has(keyOf(result) ?? '')).toBe(false);
        }
        // 1.1 TB is more than Max holds, though Family Pro would hold it: the answer is "more than 1 TB".
        expect(answer(1, 1.1 * TB)).toEqual({
            kind: 'beyond',
            largest: personal[3],
            reach: 'contact',
        });
    });

    test('two or more people are never offered a personal plan, even when one would hold it', () => {
        for (const people of [2, 5, 20]) {
            for (const total of [1 * GB, 150 * GB, 700 * GB, 1.1 * TB, 3.7 * TB, 5 * TB]) {
                expect(personalKeys.has(keyOf(answer(people, total)) ?? '')).toBe(false);
            }
        }
        // 1 GB would fit Free, but a family's smallest plan is Family Plus.
        expect(answer(2, 1 * GB)).toEqual({ kind: 'fits', plan: family[0] });
        expect(answer(5, 1.1 * TB)).toEqual({ kind: 'fits', plan: family[1] });
    });

    test('a family plan too small for the number of people is skipped', () => {
        const capped = [{ ...family[0]!, maxMembers: 6 }, family[1]!, family[2]!];
        expect(
            fitAnswer({ personal, family: capped, people: 7, total: 10 * GB, contact: true }),
        ).toEqual({ kind: 'fits', plan: family[1] });
        expect(
            fitAnswer({ personal, family: capped, people: 6, total: 10 * GB, contact: true }),
        ).toEqual({ kind: 'fits', plan: capped[0] });
    });

    test('a plan fits up to a tenth short of full, is tight up to full, and is passed beyond', () => {
        const plus = 200 * GB;
        expect(answer(1, plus * HEADROOM)).toEqual({ kind: 'fits', plan: personal[1] });
        // One byte past the headroom: the smaller plan no longer fits, and the next one does.
        expect(answer(1, plus * HEADROOM + 1)).toEqual({ kind: 'fits', plan: personal[2] });
        // Past every plan's headroom but within the biggest: tight in it.
        expect(answer(1, 1 * TB * HEADROOM + 1)).toEqual({ kind: 'tight', plan: personal[3] });
        expect(answer(1, 1 * TB)).toEqual({ kind: 'tight', plan: personal[3] });
        expect(answer(1, 1 * TB + 1).kind).toBe('beyond');
        // The same boundary for a family.
        expect(answer(3, 4 * TB * HEADROOM)).toEqual({ kind: 'fits', plan: family[2] });
        expect(answer(3, 4 * TB * HEADROOM + 1)).toEqual({ kind: 'tight', plan: family[2] });
        expect(answer(3, 4 * TB + 1).kind).toBe('beyond');
    });

    test('past the biggest plan, sales where a contact is named, self-hosting otherwise', () => {
        expect(answer(1, 2 * TB, true)).toEqual({
            kind: 'beyond',
            largest: personal[3],
            reach: 'contact',
        });
        expect(answer(1, 2 * TB, false)).toEqual({
            kind: 'beyond',
            largest: personal[3],
            reach: 'self-host',
        });
        expect(answer(4, 5 * TB, true)).toEqual({
            kind: 'beyond',
            largest: family[2],
            reach: 'contact',
        });
        expect(answer(4, 5 * TB, false)).toEqual({
            kind: 'beyond',
            largest: family[2],
            reach: 'self-host',
        });
    });

    test('nothing kept is no answer, not Free', () => {
        expect(answer(1, 0)).toEqual({ kind: 'empty' });
        expect(answer(6, 0)).toEqual({ kind: 'empty' });
    });
});

describe('family prices', () => {
    const monthly: FamilyPrice = {
        base: 2000,
        perMember: 150,
        currency: 'usd',
        includedMembers: 4,
        interval: 'month',
    };

    test('only members past those included are charged', () => {
        expect(familyCost(monthly, 1)).toBe(2000);
        expect(familyCost(monthly, 4)).toBe(2000);
        expect(familyCost(monthly, 5)).toBe(2150);
        expect(familyCost(monthly, 20)).toBe(2000 + 16 * 150);
        // Another plan's included members move the line, not a fixed four.
        expect(familyCost({ ...monthly, includedMembers: 6 }, 5)).toBe(2000);
        expect(familyCost({ ...monthly, includedMembers: 6 }, 8)).toBe(2300);
    });

    test('the price says the whole and each person’s part, at its interval', () => {
        const month = (amount: number, currency = 'usd') =>
            ({ amount, currency, interval: 'month' }) as const;
        const year = (amount: number, currency = 'usd') =>
            ({ amount, currency, interval: 'year' }) as const;
        expect(costLine(month(500), 1)).toBe('$5 a month.');
        expect(costLine(year(4800), 1)).toBe('$48 a year. That’s $4 a month.');
        // A year that doesn't split into whole months never shows a month with cents in it.
        expect(costLine(year(5000), 1)).toBe('$50 a year.');
        expect(costLine(month(familyCost(monthly, 8)), 8)).toBe(
            '$26 a month for 8 people. That’s $3.25 a month each.',
        );
        // A year's share is a month's, not the year's; a rounded one says so.
        expect(costLine(year(15600), 8)).toBe(
            '$156 a year for 8 people. That’s about $1.63 a month each.',
        );
        expect(costLine(year(390000, 'inr'), 2)).toBe(
            '₹3,900 a year for 2 people. That’s ₹162.50 a month each.',
        );
    });
});

describe('slider reach', () => {
    const fullest = (people: number) => {
        const sliders = slidersFor(people);
        return totalOf({
            photos: sliders.photos.max,
            hours: sliders.hours.max,
            documents: sliders.documents.max,
        });
    };
    const biggestFamily = Math.max(...family.map((plan) => plan.quotaBytes));
    const biggestPersonal = Math.max(...personal.map((plan) => plan.quotaBytes));

    test('a family can slide past the biggest family plan, so Family Max and beyond are reachable', () => {
        for (const people of [2, 5, 20]) {
            expect(fullest(people)).toBeGreaterThan(biggestFamily);
            expect(answer(people, fullest(people)).kind).toBe('beyond');
        }
        // And somewhere below that full reach, Family Max is the answer.
        expect(fullest(2)).toBeGreaterThan(4 * TB * HEADROOM);
    });

    test('one person keeps the reach the planner has always had', () => {
        expect(slidersFor(1)).toEqual({
            photos: { max: 100_000, step: 500 },
            hours: { max: 200, step: 1 },
            documents: { max: 50_000, step: 100 },
        });
        expect(fullest(1)).toBeGreaterThan(biggestPersonal);
    });

    test('changing People never puts a value off its step: the steps and maxima line up', () => {
        for (const people of [1, 2]) {
            for (const range of Object.values(slidersFor(people))) {
                expect(range.max % range.step).toBe(0);
            }
        }
        expect(slidersFor(2).photos.step).toBe(slidersFor(1).photos.step);
        expect(slidersFor(2).hours.step).toBe(slidersFor(1).hours.step);
        expect(slidersFor(2).documents.step).toBe(slidersFor(1).documents.step);
    });

    test('back to one person, a value past its reach is brought back, and the rest are kept', () => {
        expect(
            keptWithin({ photos: 350_000, hours: 40, documents: 120_000 }, slidersFor(1)),
        ).toEqual({ photos: 100_000, hours: 40, documents: 50_000 });
        expect(
            keptWithin({ photos: 350_000, hours: 640, documents: 120_000 }, slidersFor(3)),
        ).toEqual({ photos: 350_000, hours: 640, documents: 120_000 });
    });
});
