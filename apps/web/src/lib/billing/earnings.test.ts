import type { EarningTotals } from '@hushos/billing/api';
import { expect, test } from 'vitest';
import { money, NOTHING, readyAmounts, waiting } from './earnings';

/* What an operator pays out by: each currency by itself, and never what still waits. */
const earnings: EarningTotals = {
    usd: { waiting: 2000, nextReadyAt: '2020-01-09T12:00:00.000Z', ready: 5760, paid: 300 },
    eur: { waiting: 600, nextReadyAt: '2020-01-18T12:00:00.000Z', ready: 0, paid: 0 },
};

test('says what is ready apart from what waits, and sends back only what was ready', () => {
    expect(money(earnings, 'ready')).toBe('$57.60');
    expect(waiting(earnings)).toMatch(/^\$20 from .*9.* · €6 from .*18.*$/);
    expect(readyAmounts(earnings)).toEqual({ usd: 5760 });
    expect(money({}, 'ready')).toBe(NOTHING);
});
