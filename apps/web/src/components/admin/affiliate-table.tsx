import type { AffiliateListedInvitation, AffiliateView } from '@hushos/billing/api';
import { Link, useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { RotateCcwIcon } from 'lucide-react';
import {
    AffiliateMenu,
    type AffiliateActions,
    MarkAsPaid,
} from '@/components/admin/affiliate-actions';
import { InvitationMenu } from '@/components/affiliates/invitation-menu';
import { AffiliateCode } from '@/components/affiliates/affiliate-code';
import {
    besideMarks,
    cell,
    depthOf,
    lines,
    menuBeside,
    NameCell,
    NoFigures,
    number,
    placesIn,
    said,
    treeRow,
    wide,
} from '@/components/affiliates/affiliate-rows';
import { OperatorTable, th } from '@/components/app/operator';
import { Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import {
    type AffiliateRow,
    inSight,
    type Invited,
    keeps,
    removedRows,
    stateWords,
} from '@/lib/admin/affiliate-tree';
import { useOpenBranches } from '@/lib/billing/affiliate-open';
import { chainAbove, type TreeRow, treeRows } from '@/lib/billing/affiliate-tree';
import { describeCommission } from '@/lib/billing/percent';
import {
    amountsOf,
    COMES_OFF,
    comesOffAll,
    NOTHING,
    sumEarnings,
    waitingAmounts,
} from '@/lib/billing/earnings';

/*
 * `people` as a tree, with whoever was invited below them, those removed who still need something
 * after everybody who works, and what all of them are owed and were paid together: whoever's branch
 * is closed, and whoever was removed.
 */
export function AffiliateTree({
    people,
    invitations,
    total,
    all,
    actions,
}: {
    people: AffiliateView[];
    /* Theirs, or below the one whose page this is. */
    invitations: AffiliateListedInvitation[];
    total: string;
    all: AffiliateView[];
    actions: AffiliateActions;
}) {
    const seen = inSight(people);
    const working = seen.filter(({ endedAt }) => !endedAt);
    const isOpen = useOpenBranches(working.length + invitations.length);
    const invited: Invited[] = invitations.map((one) => ({ ...one, parentId: one.affiliateId }));
    const ids = new Set([...working, ...invited].map(({ id }) => id));
    return (
        <AffiliateTable
            rows={[
                ...treeRows<AffiliateView | Invited>(
                    [...invited, ...all],
                    ({ id }) => ids.has(id),
                    isOpen,
                ),
                ...removedRows(seen),
            ]}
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
    rows: (AffiliateRow | TreeRow<AffiliateView | Invited>)[];
    /* What to call the last row, and whose money it is. */
    total: string;
    of: AffiliateView[];
    all: AffiliateView[];
    actions: AffiliateActions;
}) {
    const each = of.map(({ stats }) => stats.earnings);
    const sum = sumEarnings(each);
    const off = comesOffAll(each);
    const places = placesIn(rows);
    return (
        <OperatorTable>
            <thead className={wide}>
                <tr className={places}>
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
                {rows.map(({ affiliate, ...row }, index) => {
                    const shared = {
                        ends: !rows[index + 1]?.depth,
                        className: places,
                        all,
                        actions,
                    };
                    return 'email' in affiliate ? (
                        <InvitedRow key={affiliate.id} row={{ affiliate, ...row }} {...shared} />
                    ) : (
                        <Row key={affiliate.id} row={{ affiliate, ...row }} {...shared} />
                    );
                })}
            </tbody>
            {of.length > 1 && (
                <tfoot className="max-xl:block">
                    <tr
                        className={cn(
                            lines,
                            'font-semibold max-xl:border-b-0',
                            places,
                            'max-xl:ps-[calc(var(--base)+var(--slot))]',
                        )}
                    >
                        <th
                            scope="row"
                            colSpan={4}
                            className={cn(
                                cell,
                                'border-0 text-left max-xl:col-span-3',
                                besideMarks,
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
    const { affiliate } = row;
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
            style={depthOf(row)}
            className={cn('cursor-pointer hover:bg-hover', treeRow(ends), className)}
            onClick={(event) => {
                const { target, currentTarget } = event;
                // Also not from a menu or a question, which are the row's in React alone.
                if (!(target instanceof Element) || !currentTarget.contains(target)) return;
                if (target.closest('a, button') || getSelection()?.toString()) return;
                void navigate(to);
            }}
        >
            <NameCell row={row} name={affiliate.name} above={above?.name} state={state}>
                <Link
                    {...to}
                    className="shrink truncate font-semibold hover:underline max-xl:text-[15px]"
                >
                    {affiliate.name}
                </Link>
            </NameCell>
            <td className={cn(cell, 'max-xl:row-start-2')}>
                <AffiliateCode affiliate={{ ...affiliate, whose: `${affiliate.name}’s` }} />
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

/* Somebody who hasn't answered yet: their address, and what they were offered. */
function InvitedRow({
    row,
    ends,
    className,
    all,
    actions,
}: {
    row: TreeRow<Invited>;
    ends: boolean;
    className: string;
    all: AffiliateView[];
    actions: AffiliateActions;
}) {
    const { affiliate: invited } = row;
    const above = chainAbove(invited, all)[0];
    return (
        <tr style={depthOf(row)} className={cn(treeRow(ends), className)}>
            <NameCell row={row} name={invited.email} above={above?.name} state="Invited">
                <span className="shrink truncate font-semibold max-xl:text-[15px]">
                    {invited.email}
                </span>
            </NameCell>
            <td className={cn(cell, 'max-xl:row-start-2')}>
                <span className="font-mono">{invited.code}</span>
            </td>
            <td className={cn(cell, 'max-xl:col-span-2 max-xl:row-start-2 xl:max-w-[240px]')}>
                {describeCommission(invited.commissionBps)}
                <span className="text-xs text-muted-foreground max-xl:before:content-['_·_'] xl:block">
                    {keeps(above, invited.commissionBps)}
                </span>
            </td>
            <NoFigures columns={4} />
            <td className={cn(cell, menuBeside, 'xl:text-right')}>
                <InvitationMenu
                    email={invited.email}
                    busy={actions.busy === invited.id}
                    onTakeBack={() => void actions.takeBack(invited)}
                />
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
            <span className={menuBeside}>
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
