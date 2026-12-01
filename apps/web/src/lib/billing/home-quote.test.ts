import type { Catalogue } from '@hushos/billing/api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { LocaleHint } from '@/lib/billing/currency';
import { quoteWithin } from './home-quote';

const GB = 2 ** 30;
const catalogue: Catalogue = {
    enabled: true,
    freeQuotaBytes: String(2 * GB),
    plans: [
        {
            id: 'plus-month',
            name: 'Plus (monthly)',
            description: null,
            interval: 'month',
            amount: 500,
            currency: 'usd',
            prices: { usd: 500 },
            quotaBytes: String(200 * GB),
            recommended: false,
        },
        {
            id: 'plus-year',
            name: 'Plus (yearly)',
            description: null,
            interval: 'year',
            amount: 4800,
            currency: 'usd',
            prices: { usd: 4800 },
            quotaBytes: String(200 * GB),
            recommended: false,
        },
    ],
    families: [],
};
const hint: LocaleHint = { country: 'US', acceptLanguage: 'en-US', trusted: true };
const after = <T>(ms: number, value: T) =>
    new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
const failAfter = (ms: number) =>
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('down')), ms));

/* Settles `promise` under fake timers, reporting what it gave and how long that took. */
async function settle<T>(promise: Promise<T>) {
    const start = Date.now();
    let outcome: { value?: T; error?: unknown } | undefined;
    promise.then(
        (value) => (outcome = { value }),
        (error) => (outcome = { error }),
    );
    while (!outcome) await vi.advanceTimersByTimeAsync(50);
    return { ...outcome, ms: Date.now() - start };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('quoteWithin', () => {
    test('quotes the price, with the catalogue and when it was read, when both reads are in time', async () => {
        const { value, ms } = await settle(
            quoteWithin(
                { catalogue: () => after(200, catalogue), hint: () => after(100, hint) },
                1_500,
            ),
        );
        expect(value).toMatchObject({
            price: { paid: '200 GB from $4 a month, billed yearly.', currency: 'usd' },
            catalogue,
        });
        expect(value?.readAt).toBe(Date.now());
        expect(ms).toBeLessThan(1_500);
    });

    test('a catalogue with family plans only still comes back, to seed /pricing, without a price', async () => {
        const familiesOnly: Catalogue = {
            ...catalogue,
            plans: [],
            families: [
                {
                    id: 'family-plus-year',
                    name: 'Family Plus (yearly)',
                    description: null,
                    interval: 'year',
                    tier: 'plus',
                    recommended: false,
                    prices: { usd: { base: 9600, perMember: 1500 } },
                    includedMembers: 4,
                    maxMembers: 20,
                    quotaBytes: String(800 * GB),
                },
            ],
        };
        const { value } = await settle(
            quoteWithin(
                { catalogue: () => after(100, familiesOnly), hint: () => after(0, hint) },
                1_500,
            ),
        );
        expect(value).toEqual({ price: null, catalogue: familiesOnly, readAt: Date.now() });
    });

    test('a catalogue slower than the deadline gives no price, at the deadline', async () => {
        const { value, ms } = await settle(
            quoteWithin(
                { catalogue: () => after(5_000, catalogue), hint: () => after(0, hint) },
                1_500,
            ),
        );
        expect(value).toBeNull();
        expect(ms).toBeLessThanOrEqual(1_550);
    });

    test('a locale lookup slower than the deadline gives no price either, never a late one', async () => {
        const { value, ms } = await settle(
            quoteWithin(
                { catalogue: () => after(0, catalogue), hint: () => after(5_000, hint) },
                1_500,
            ),
        );
        expect(value).toBeNull();
        expect(ms).toBeLessThanOrEqual(1_550);
    });

    test('a failing locale lookup gives no price instead of an error for the page', async () => {
        const { value, error } = await settle(
            quoteWithin(
                { catalogue: () => after(0, catalogue), hint: () => failAfter(100) },
                1_500,
            ),
        );
        expect(error).toBeUndefined();
        expect(value).toBeNull();
    });

    test('a failing catalogue, or one that throws before it starts, gives no price', async () => {
        const failing = await settle(
            quoteWithin({ catalogue: () => failAfter(100), hint: () => after(0, hint) }, 1_500),
        );
        expect(failing).toMatchObject({ value: null });
        const throwing = await settle(
            quoteWithin(
                {
                    catalogue: () => {
                        throw new Error('not configured');
                    },
                    hint: () => after(0, hint),
                },
                1_500,
            ),
        );
        expect(throwing).toMatchObject({ value: null });
        expect(throwing.error).toBeUndefined();
    });
});
