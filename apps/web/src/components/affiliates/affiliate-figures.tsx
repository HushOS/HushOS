import type { AffiliatePeriods, EarningTotals } from '@hushos/billing/api';
import { cn } from 'cn';
import { amountsOf, comesOff, NOTHING, waitingAmounts } from '@/lib/billing/earnings';
import { earnedLines, PERIODS } from '@/lib/billing/affiliate-people';

/* What an affiliate is owed and was paid: one box in three, or a row each on a phone. */
export function EarningsStrip({ earnings }: { earnings: EarningTotals }) {
    const off = comesOff(earnings);
    const ready = amountsOf(earnings, 'ready').filter(({ totals }) => totals.ready > 0);
    // Said once, however many currencies there are.
    const byUs = 'paid out by HushOS';
    const boxes = [
        { label: 'Waiting', amounts: waitingAmounts(earnings) },
        {
            label: 'Ready',
            amounts: ready.map((one) => ({ ...one, from: ready.length === 1 ? byUs : '' })),
            notes: [
                ready.length > 1 && byUs,
                off !== NOTHING && `${off} for refunded orders comes off the next payout`,
            ],
        },
        {
            label: 'Paid out',
            amounts: amountsOf(earnings, 'paid').map((one) => ({ ...one, from: '' })),
        },
    ];
    return (
        <dl className="grid divide-y divide-rule rounded-xl border border-rule sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {boxes.map(({ label, amounts, notes = [] }) => (
                <div
                    key={label}
                    data-earnings={label}
                    className="flex min-h-15 items-center justify-between gap-4 px-4 py-2.5 sm:flex-col sm:items-start sm:justify-start sm:gap-1 sm:py-4"
                >
                    <dt className="text-sm font-semibold">{label}</dt>
                    {amounts.length === 0 && !notes.some(Boolean) && (
                        <dd className="text-xl font-bold">{NOTHING}</dd>
                    )}
                    {(amounts.length > 0 || notes.some(Boolean)) && (
                        <dd className="flex flex-col gap-1 max-sm:text-right">
                            {amounts.map(({ currency, amount, from }) => (
                                <span
                                    key={currency}
                                    className="flex flex-wrap items-baseline gap-x-2 max-sm:flex-col max-sm:items-end"
                                >
                                    <span className="text-xl font-bold tabular-nums">{amount}</span>
                                    {from && (
                                        <span className="text-sm text-muted-foreground">
                                            {from}
                                        </span>
                                    )}
                                </span>
                            ))}
                            {notes.filter(Boolean).map((note) => (
                                <span key={String(note)} className="text-sm text-muted-foreground">
                                    {note}
                                </span>
                            ))}
                        </dd>
                    )}
                </div>
            ))}
        </dl>
    );
}

/* What came through somebody in each period, for a card. */
export function ResultsTable({ figures }: { figures: AffiliatePeriods }) {
    const rows = [
        {
            label: 'Earned',
            of: ({ earned }: AffiliatePeriods['all']) =>
                earnedLines(earned).map((amount) => (
                    <span key={amount} className="block">
                        {amount}
                    </span>
                )),
        },
        {
            label: 'People brought in',
            of: ({ brought }: AffiliatePeriods['all']) => brought,
        },
        { label: 'Paid orders', of: ({ orders }: AffiliatePeriods['all']) => orders },
    ];
    const cell = 'px-2 last:pe-4 max-md:text-right md:px-0';
    return (
        <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm md:table-fixed">
                <thead>
                    <tr className="h-10 text-muted-foreground">
                        <th scope="col" className="md:w-[calc(var(--setting-label)+2.5rem)]">
                            <span className="sr-only">Result</span>
                        </th>
                        {PERIODS.map(({ value, label }) => (
                            <th
                                key={value}
                                scope="col"
                                className={cn(
                                    cell,
                                    'label text-left whitespace-nowrap max-md:text-right',
                                )}
                            >
                                {value !== 'all' && <span className="max-md:hidden">Last </span>}
                                {label}
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {rows.map(({ label, of }) => (
                        <tr key={label} className="h-14 border-t border-rule">
                            <th scope="row" className="ps-4 text-left font-semibold">
                                {label}
                            </th>
                            {PERIODS.map(({ value }) => (
                                <td
                                    key={value}
                                    className={cn(
                                        cell,
                                        'whitespace-nowrap tabular-nums',
                                        label === 'Earned' && 'font-semibold md:text-base',
                                    )}
                                >
                                    {of(figures[value])}
                                </td>
                            ))}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
