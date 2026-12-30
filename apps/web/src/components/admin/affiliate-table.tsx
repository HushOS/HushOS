import type { AffiliateView } from '@hushos/billing/api';
import { cn } from 'cn';
import {
    AffiliateMenu,
    type AffiliateActions,
    MarkAsPaid,
} from '@/components/admin/affiliate-actions';
import { OperatorTable, td, th } from '@/components/app/operator';
import { CopyValue } from '@/components/shared/copy-value';
import { type AffiliateRow, chainAbove, keeps, stateWords } from '@/lib/admin/affiliate-tree';
import { describeCommission } from '@/lib/billing/growth';
import { amountsOf, NOTHING, sumEarnings, waitingAmounts } from '@/lib/billing/earnings';

/*
 * Affiliates as the tree they are: one table on a wide screen. On a narrower one the same cells lie
 * in lines under the name, with only the money that is there, so nothing scrolls sideways.
 */
const lines =
    'max-xl:grid max-xl:grid-cols-[auto_minmax(0,1fr)_auto] max-xl:items-center max-xl:gap-x-3 max-xl:border-b max-xl:border-rule max-xl:px-2 max-xl:py-2';
const cell = cn(td, 'max-xl:h-auto max-xl:border-0 max-xl:p-0 xl:h-14');
const wide = 'max-xl:hidden';
const number = 'text-right font-mono whitespace-nowrap tabular-nums max-xl:text-left';
/* What a column's heading says on a wide screen. */
const said = 'font-sans text-muted-foreground xl:hidden';

export function AffiliateTable({
    rows,
    all,
    actions,
}: {
    rows: AffiliateRow[];
    all: AffiliateView[];
    actions: AffiliateActions;
}) {
    const total = sumEarnings(rows.map(({ affiliate }) => affiliate.stats.earnings));
    return (
        <OperatorTable>
            <thead className={wide}>
                <tr>
                    <th className={th}>Affiliate</th>
                    <th className={th}>Code</th>
                    <th className={th}>Commission</th>
                    <th className={cn(th, 'text-right')}>Paid orders</th>
                    <th className={cn(th, 'text-right')}>Waiting</th>
                    <th className={cn(th, 'text-right')}>Ready</th>
                    <th className={cn(th, 'text-right')}>Paid out</th>
                    <th className={th}>
                        <span className="sr-only">Actions</span>
                    </th>
                </tr>
            </thead>
            <tbody className="max-xl:block">
                {rows.map(({ affiliate, depth }) => (
                    <Row
                        key={affiliate.id}
                        affiliate={affiliate}
                        depth={depth}
                        all={all}
                        actions={actions}
                    />
                ))}
            </tbody>
            {rows.length > 1 && (
                <tfoot className="max-xl:block">
                    <tr className={cn(lines, 'border-0 font-semibold')}>
                        <th
                            scope="row"
                            colSpan={4}
                            className={cn(cell, 'border-0 text-left max-xl:col-span-3')}
                        >
                            Total
                        </th>
                        <Amounts
                            earnings={total}
                            side="waiting"
                            label="Waiting"
                            className="border-0"
                        />
                        <Amounts earnings={total} side="ready" label="Ready" className="border-0" />
                        <Amounts
                            earnings={total}
                            side="paid"
                            label="Paid out"
                            className="border-0"
                        />
                    </tr>
                </tfoot>
            )}
        </OperatorTable>
    );
}

function Row({
    affiliate,
    depth,
    all,
    actions,
}: AffiliateRow & { all: AffiliateView[]; actions: AffiliateActions }) {
    const state = stateWords(affiliate, all);
    const kept = affiliate.earningEndedAt
        ? null
        : keeps(chainAbove(affiliate, all)[0], affiliate.commissionBps);
    return (
        <tr
            data-affiliate={affiliate.slug}
            style={{ '--depth': depth } as React.CSSProperties}
            className={cn('hover:bg-hover', lines, 'max-xl:ps-[calc(8px+var(--depth)*12px)]')}
        >
            <td
                className={cn(
                    cell,
                    'max-xl:col-span-2 max-xl:row-start-1 xl:max-w-[280px] xl:ps-[calc(8px+var(--depth)*24px)]',
                )}
            >
                <span className="flex min-w-0 items-baseline gap-2">
                    <span className="shrink truncate font-semibold max-xl:text-[15px]">
                        {affiliate.name}
                    </span>
                    {state && (
                        <span className="max-w-[60%] shrink-0 truncate text-xs text-muted-foreground">
                            {state}
                        </span>
                    )}
                </span>
            </td>
            <td className={cn(cell, 'max-xl:row-start-2')}>
                <span className="font-mono">
                    <CopyValue value={affiliate.code} label="Code" />
                </span>
                <CodeTrouble affiliate={affiliate} />
            </td>
            <td className={cn(cell, 'max-xl:col-span-2 max-xl:row-start-2 xl:max-w-[240px]')}>
                {affiliate.earningEndedAt ? (
                    'No commission'
                ) : (
                    <>
                        {describeCommission(affiliate.commissionBps)}
                        {kept && (
                            <span className="text-xs text-muted-foreground max-xl:before:content-['_·_'] xl:block">
                                {kept}
                            </span>
                        )}
                    </>
                )}
            </td>
            <td className={cn(cell, number, wide)}>{affiliate.stats.orders}</td>
            <Waiting earnings={affiliate.stats.earnings} />
            <Amounts earnings={affiliate.stats.earnings} side="ready" label="Ready" />
            <Amounts
                earnings={affiliate.stats.earnings}
                side="paid"
                label="Paid out"
                className={wide}
            />
            <td className={cn(cell, 'max-xl:contents xl:text-right')}>
                <Actions affiliate={affiliate} actions={actions} />
            </td>
        </tr>
    );
}

/* "Mark as paid" beside the menu; on a phone the menu is by the name, the button by the money. */
function Actions({ affiliate, actions }: { affiliate: AffiliateView; actions: AffiliateActions }) {
    return (
        <span className="inline-flex items-center justify-end gap-1 max-xl:contents">
            <span className="max-xl:col-start-3 max-xl:row-start-3 max-xl:justify-self-end max-xl:empty:hidden">
                <MarkAsPaid affiliate={affiliate} actions={actions} />
            </span>
            <span className="max-xl:col-start-3 max-xl:row-start-1 max-xl:-mr-2 max-xl:justify-self-end">
                <AffiliateMenu affiliate={affiliate} actions={actions} />
            </span>
        </span>
    );
}

/* What Polar has of their code where that isn't what the row says. */
function CodeTrouble({ affiliate }: { affiliate: AffiliateView }) {
    const words = !affiliate.providerDiscountId
        ? !affiliate.endedAt && 'No discount at Polar'
        : !affiliate.codeSettled &&
          (affiliate.live ? 'Not back at Polar yet' : 'Still works at Polar');
    return words && <span className="block text-xs text-destructive">{words}</span>;
}

type Earnings = AffiliateView['stats']['earnings'];

/* One kind of money, each currency on a line of its own. */
function Amounts({
    earnings,
    side,
    label,
    className,
}: {
    earnings: Earnings;
    side: 'waiting' | 'ready' | 'paid';
    label: string;
    className?: string;
}) {
    const amounts = amountsOf(earnings, side);
    return (
        <td
            className={cn(
                cell,
                number,
                side === 'ready' && amounts.length > 0 && 'font-semibold',
                'max-xl:col-span-2 max-xl:col-start-1',
                {
                    waiting: 'max-xl:row-start-4',
                    ready: 'max-xl:row-start-3',
                    paid: 'max-xl:row-start-5',
                }[side],
                amounts.length === 0 && wide,
                className,
            )}
        >
            {amounts.length === 0
                ? NOTHING
                : amounts.map(({ currency, amount }) => (
                      <span key={currency} className="block">
                          <span className={said}>{label} </span>
                          {amount}
                      </span>
                  ))}
        </td>
    );
}

/* What waits, with the day the first of it is ready. */
function Waiting({ earnings }: { earnings: Earnings }) {
    const waits = waitingAmounts(earnings);
    return (
        <td
            className={cn(
                cell,
                number,
                'max-xl:col-span-3 max-xl:row-start-4',
                waits.length === 0 && wide,
            )}
        >
            {waits.length === 0 && NOTHING}
            {waits.map(({ currency, amount, from }) => (
                <span key={currency} className="block xl:py-0.5">
                    <span className={said}>Waiting </span>
                    {amount}{' '}
                    <span className="font-sans text-xs text-muted-foreground xl:block">{from}</span>
                </span>
            ))}
        </td>
    );
}
