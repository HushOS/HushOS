import type { EarningTotals } from '@hushos/billing/api';
import { expect, test } from 'vitest';
import { NOTHING, owed, sumEarnings } from './earnings';

/*
 * What an operator reads as owed, and as the sum of several affiliates: too little here and somebody
 * isn't paid, too much and somebody is paid what isn't theirs.
 */
const ada: EarningTotals = {
    eur: { waiting: 600, nextReadyAt: '2027-01-17T10:00:00.000Z', ready: 0, paid: 0 },
    usd: { waiting: 600, nextReadyAt: '2027-01-09T10:00:00.000Z', ready: 5960, paid: 300 },
};
// Removed, and paid out whole.
const lukas: EarningTotals = {
    eur: { waiting: 0, nextReadyAt: null, ready: 0, paid: 150 },
    usd: { waiting: 0, nextReadyAt: null, ready: 0, paid: 200 },
};

test('what is owed is what waits and what is ready, by currency, and nothing once all is paid out', () => {
    expect(owed(ada)).toBe('€6 · $65.60');
    expect(owed(lukas)).toBe(NOTHING);
});

test('a sum keeps currencies, and what waits, is ready and was paid, apart, with the first day anything is ready', () => {
    const later = { usd: { ...ada.usd!, nextReadyAt: '2027-01-20T10:00:00.000Z' } };
    expect(sumEarnings([later, ada, lukas])).toEqual({
        eur: { waiting: 600, nextReadyAt: '2027-01-17T10:00:00.000Z', ready: 0, paid: 150 },
        usd: { waiting: 1200, nextReadyAt: '2027-01-09T10:00:00.000Z', ready: 11_920, paid: 800 },
    });
});
