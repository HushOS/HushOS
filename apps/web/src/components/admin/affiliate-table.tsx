import type { AffiliateView } from '@hushos/billing/api';
import { Link, useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { ChevronRightIcon, RotateCcwIcon } from 'lucide-react';
import {
    AffiliateMenu,
    type AffiliateActions,
    MarkAsPaid,
} from '@/components/admin/affiliate-actions';
import { AffiliateCode } from '@/components/admin/affiliate-code';
import { TreeLines } from '@/components/admin/affiliate-lines';
import { OperatorTable, td, th } from '@/components/app/operator';
import { Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import { setBranchOpen, useOpenBranches } from '@/lib/admin/affiliate-open';
import {
    type AffiliateRow,
    chainAbove,
    inSight,
    keeps,
    removedRows,
    stateWords,
    treeRows,
} from '@/lib/admin/affiliate-tree';
import { describeCommission } from '@/lib/billing/growth';
import {
    amountsOf,
    COMES_OFF,
    comesOffAll,
    NOTHING,
    sumEarnings,
    waitingAmounts,
} from '@/lib/billing/earnings';

/*
 * Affiliates as the tree they are: one table on a wide screen. On a narrower one the same cells lie
 * in lines under the name, with only the money that is there, so nothing scrolls sideways.
 */
export const lines =
    'max-xl:grid max-xl:grid-cols-[auto_minmax(0,1fr)_auto] max-xl:items-center max-xl:gap-x-3 max-xl:border-b max-xl:border-rule max-xl:px-2 max-xl:py-2';
export const cell = cn(td, 'max-xl:h-auto max-xl:border-0 max-xl:p-0 xl:h-14 xl:py-2.5');
export const wide = 'max-xl:hidden';
const number = 'text-right whitespace-nowrap tabular-nums max-xl:text-left';
/* What a column's heading says on a wide screen. */
export const said = 'font-normal text-muted-foreground xl:hidden';

// Where the marks, the names and the lines between them are; see TreeLines.
const places =
    '[--base:4px] [--mark:12px] [--slot:26px] [--step:20px] xl:[--step:28px] [--mid:26px] pointer-coarse:[--mid:30px] xl:[--mid:50%]';
const flat = '[--base:8px] [--slot:0px]';

/*
 * `people` as a tree, those removed who still need something after everybody who works, and what all of
 * them are owed and were paid together: whoever's branch is closed, and whoever was removed.
 */
export function AffiliateTree({
    people,
    total,
    all,
    actions,
}: {
    people: AffiliateView[];
    total: string;
    all: AffiliateView[];
    actions: AffiliateActions;
}) {
    const seen = inSight(people);
    const working = seen.filter(({ endedAt }) => !endedAt);
    const isOpen = useOpenBranches(working.length);
    const ids = new Set(working.map(({ id }) => id));
    return (
        <AffiliateTable
            rows={[...treeRows(all, ({ id }) => ids.has(id), isOpen), ...removedRows(seen)]}
            total={total}
            of={people}
            all={all}
            actions={actions}
        />
    );
}

export function AffiliateTable({
    rows,
    total,
    of,
    all,
    actions,
}: {
    rows: AffiliateRow[];
    /* What to call the last row, and whose money it is. */
    total: string;
    of: AffiliateView[];
    all: AffiliateView[];
    actions: AffiliateActions;
}) {
    const each = of.map(({ stats }) => stats.earnings);
    const sum = sumEarnings(each);
    const off = comesOffAll(each);
    const tree = rows.some(({ below }) => below > 0);
    return (
        <OperatorTable>
            <thead className={wide}>
                <tr className={cn(places, !tree && flat)}>
                    <th className={cn(th, 'ps-[calc(var(--base)+var(--slot))]')}>Affiliate</th>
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
                {rows.map((row, index) => (
                    <Row
                        key={row.affiliate.id}
                        row={row}
                        ends={!rows[index + 1]?.depth}
                        className={cn(places, !tree && flat)}
                        all={all}
                        actions={actions}
                    />
                ))}
            </tbody>
            {of.length > 1 && (
                <tfoot className="max-xl:block">
                    <tr
                        className={cn(
                            lines,
                            'font-semibold max-xl:border-b-0',
                            places,
                            !tree && flat,
                            'max-xl:ps-[calc(var(--base)+var(--slot))]',
                        )}
                    >
                        <th
                            scope="row"
                            colSpan={4}
                            className={cn(
                                cell,
                                'border-0 text-left max-xl:col-span-3',
                                'xl:ps-[calc(var(--base)+var(--slot))]',
                            )}
                        >
                            {total}
                        </th>
                        <Amounts
                            earnings={sum}
                            side="waiting"
                            label="Waiting"
                            className="border-0"
                        />
                        <Amounts
                            earnings={sum}
                            side="ready"
                            label="Ready"
                            off={off === NOTHING ? undefined : `${off} comes off later payouts`}
                            className="border-0"
                        />
                        <Amounts earnings={sum} side="paid" label="Paid out" className="border-0" />
                    </tr>
                </tfoot>
            )}
        </OperatorTable>
    );
}

/*
 * One person. The name is the link to their page, and a click anywhere in the row that isn't on a
 * control of its own goes there too.
 */
function Row({
    row,
    ends,
    className,
    all,
    actions,
}: {
    row: AffiliateRow;
    /* Whether the branch ends here: only there does a divider follow. */
    ends: boolean;
    className: string;
    all: AffiliateView[];
    actions: AffiliateActions;
}) {
    const navigate = useNavigate();
    const { affiliate, depth, below, open } = row;
    const state = stateWords(affiliate, all);
    const trouble = codeTrouble(affiliate);
    const above = chainAbove(affiliate, all)[0];
    const kept = affiliate.earningEndedAt ? null : keeps(above, affiliate.commissionBps);
    const to = {
        to: '/app/admin/affiliates/$affiliateId',
        params: { affiliateId: affiliate.id },
    } as const;
    return (
        <tr
            data-affiliate={affiliate.slug}
            style={{ '--depth': depth } as React.CSSProperties}
            className={cn(
                'cursor-pointer hover:bg-hover',
                lines,
                className,
                'max-xl:relative max-xl:ps-[calc(var(--base)+var(--depth)*var(--step)+var(--slot))]',
                !ends && 'max-xl:border-b-0 xl:[&>td]:border-b-0',
            )}
            onClick={(event) => {
                const { target, currentTarget } = event;
                // Also not from a menu or a question, which are the row's in React alone.
                if (!(target instanceof Element) || !currentTarget.contains(target)) return;
                if (target.closest('a, button') || getSelection()?.toString()) return;
                void navigate(to);
            }}
        >
            <td
                className={cn(
                    cell,
                    'max-xl:col-span-2 max-xl:row-start-1 xl:relative xl:max-w-[340px]',
                    'xl:ps-[calc(var(--base)+var(--depth)*var(--step)+var(--slot))]',
                )}
            >
                <TreeLines row={row} marked={below > 0} />
                <span className="flex min-w-0 items-center gap-2 max-xl:min-h-9 max-xl:pointer-coarse:min-h-11">
                    {below > 0 && (
                        <button
                            type="button"
                            aria-expanded={open}
                            aria-label={`Show those below ${affiliate.name}`}
                            className="absolute start-[calc(var(--base)+var(--depth)*var(--step))] top-[calc(var(--mid)-12px)] flex size-6 items-center justify-center rounded-sm text-muted-foreground outline-none after:absolute after:-inset-1.5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:after:-inset-y-2.5 pointer-coarse:after:-start-1 pointer-coarse:after:-end-4"
                            onClick={() => setBranchOpen(affiliate.id, !open)}
                        >
                            <ChevronRightIcon
                                aria-hidden="true"
                                className={cn(
                                    'size-4 transition-transform duration-150 motion-reduce:transition-none',
                                    open && 'rotate-90',
                                )}
                            />
                        </button>
                    )}
                    <Link
                        {...to}
                        className="shrink truncate font-semibold hover:underline max-xl:text-[15px]"
                    >
                        {affiliate.name}
                    </Link>
                    {depth > 0 && above && <span className="sr-only">below {above.name}</span>}
                    {(state || (below > 0 && !open)) && (
                        <span className="max-w-[60%] shrink-0 truncate text-xs text-muted-foreground">
                            {[state, below > 0 && !open && `${below} below`]
                                .filter(Boolean)
                                .join(' · ')}
                        </span>
                    )}
                </span>
            </td>
            <td className={cn(cell, 'max-xl:row-start-2')}>
                <AffiliateCode affiliate={affiliate} />
                {trouble && <span className="block text-xs text-destructive">{trouble}</span>}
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
export function codeTrouble(affiliate: AffiliateView) {
    if (!affiliate.providerDiscountId) return affiliate.endedAt ? null : 'No discount at Polar';
    if (affiliate.codeSettled) return null;
    return affiliate.live ? 'Not back at Polar yet' : 'Still works at Polar';
}

/* Where the list would be: that it couldn't be read, or read again, or that it is coming. */
export function NotRead({ actions: { list, unread } }: { actions: AffiliateActions }) {
    if (!unread)
        return (
            !list.data && (
                <div className="flex items-center justify-center py-10 text-muted-foreground">
                    <Spinner />
                </div>
            )
        );
    return (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md bg-destructive-soft px-4 py-2">
            <p role="alert" className="text-sm text-destructive">
                {list.data
                    ? 'This list couldn’t be updated. Amounts may be paid already.'
                    : 'The affiliates didn’t load.'}
            </p>
            <Button
                variant="outline"
                disabled={list.isFetching}
                onClick={() => void list.refetch()}
            >
                <RotateCcwIcon />
                Try again
            </Button>
        </div>
    );
}

type Earnings = AffiliateView['stats']['earnings'];

/* One kind of money: each currency on a line of its own, or beside the other on a narrow screen. */
function Amounts({
    earnings,
    side,
    label,
    off,
    className,
}: {
    earnings: Earnings;
    side: 'waiting' | 'ready' | 'paid';
    label: string;
    /* In a sum of several: what comes off for some of them. */
    off?: string;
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
                amounts.length === 0 && !off && wide,
                className,
            )}
        >
            <span className={said}>{label} </span>
            {amounts.length === 0 && NOTHING}
            <span>
                {amounts.map(({ currency, amount, totals }) => (
                    <span
                        key={currency}
                        className="max-xl:not-first:before:content-['_·_'] xl:block"
                    >
                        {amount}
                        {totals[side] < 0 && (
                            <span className="text-xs font-normal text-muted-foreground max-xl:before:content-['_'] xl:block">
                                {COMES_OFF}
                            </span>
                        )}
                    </span>
                ))}
            </span>
            {off && <span className="block text-xs font-normal text-muted-foreground">{off}</span>}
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
                    {amount} <span className="text-xs text-muted-foreground xl:block">{from}</span>
                </span>
            ))}
        </td>
    );
}
