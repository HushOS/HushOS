import type { AffiliateView } from '@hushos/billing/api';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import { cn } from 'cn';
import { Fragment, type ReactNode, useId } from 'react';
import {
    AffiliateMenu,
    AffiliateQuestions,
    MarkAsPaid,
    useAffiliateActions,
} from '@/components/admin/affiliate-actions';
import { AffiliateChanges, AffiliateOrders } from '@/components/admin/affiliate-books';
import { AffiliateTree, codeTrouble, NotRead } from '@/components/admin/affiliate-table';
import { AffiliateCode } from '@/components/affiliates/affiliate-code';
import { OperatorHeader, OperatorTable, td, th } from '@/components/app/operator';
import { CopyValue } from '@/components/shared/copy-value';
import { inSight, keeps, stateWords } from '@/lib/admin/affiliate-tree';
import { allBelow, chainAbove } from '@/lib/billing/affiliate-tree';
import { describeDiscount } from '@/lib/billing/growth';
import { describeCommission } from '@/lib/billing/percent';
import { COMES_OFF, NOTHING } from '@/lib/billing/earnings';
import { formatDay } from '@/lib/drive/drive';
import { formatMoney } from '@/lib/platform/format';

/*
 * One affiliate: where they stand, their terms and account, their money by currency, those below
 * them, every order they earned from and every change made to them. Of one deleted since, the
 * changes are what is left.
 */
export const Route = createFileRoute('/_authenticated/app/_unlocked/admin/affiliates/$affiliateId')(
    {
        beforeLoad: ({ context }) => {
            if (context.user.role !== 'admin') throw redirect({ to: '/app/drive' });
        },
        head: () => ({ meta: [{ title: 'Affiliate · HushOS' }] }),
        component: AffiliatePage,
    },
);

function AffiliatePage() {
    const { affiliateId } = Route.useParams();
    const actions = useAffiliateActions();
    const { list } = actions;
    const all = list.data?.affiliates ?? [];
    const affiliate = all.find(({ id }) => id === affiliateId);
    const below = affiliate ? allBelow(affiliate, all) : [];
    const branch = new Set([affiliateId, ...below.map(({ id }) => id)]);
    const invitations = (list.data?.invitations ?? []).filter((one) => branch.has(one.affiliateId));
    const state = affiliate && stateWords(affiliate, all);
    return (
        <div className="flex flex-1 flex-col pb-10">
            <OperatorHeader
                back={<Path above={affiliate ? chainAbove(affiliate, all).reverse() : []} />}
                title={affiliate?.name ?? (list.data ? 'Deleted affiliate' : 'Affiliate')}
                description={state}
            >
                {affiliate && (
                    <>
                        <MarkAsPaid affiliate={affiliate} actions={actions} large />
                        <AffiliateMenu affiliate={affiliate} actions={actions} />
                    </>
                )}
            </OperatorHeader>
            <div className="flex flex-col gap-8 px-5 sm:px-8">
                <NotRead actions={actions} />
                {affiliate && <Facts affiliate={affiliate} all={all} />}
                {affiliate && <Money affiliate={affiliate} />}
                {affiliate && inSight(below).length + invitations.length > 0 && (
                    <Section title={`Below ${affiliate.name}`}>
                        <AffiliateTree
                            people={below}
                            invitations={invitations}
                            total="Everybody below"
                            all={all}
                            actions={actions}
                        />
                    </Section>
                )}
                {affiliate && (
                    <Section title="Orders">
                        <AffiliateOrders key={affiliateId} affiliate={affiliate} />
                    </Section>
                )}
                {list.data && (
                    <Section title="Changes">
                        <AffiliateChanges key={affiliateId} affiliateId={affiliateId} />
                    </Section>
                )}
            </div>
            <AffiliateQuestions actions={actions} />
        </div>
    );
}

/* The way back, through everybody above. */
function Path({ above }: { above: AffiliateView[] }) {
    return (
        <>
            <Link to="/app/admin/affiliates" className="hover:underline">
                Affiliates
            </Link>
            {above.map(({ id, name }) => (
                <Fragment key={id}>
                    {' › '}
                    <Link
                        to="/app/admin/affiliates/$affiliateId"
                        params={{ affiliateId: id }}
                        className="hover:underline"
                    >
                        {name}
                    </Link>
                </Fragment>
            ))}
        </>
    );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
    const id = useId();
    return (
        <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
            <h2 id={id} className="text-base font-bold wrap-anywhere">
                {title}
            </h2>
            {children}
        </section>
    );
}

// Facts that need the whole width of a phone.
const LONG = new Set(['Link', 'Discount', 'Account']);

function Facts({ affiliate, all }: { affiliate: AffiliateView; all: AffiliateView[] }) {
    const above = chainAbove(affiliate, all);
    const top = above.at(-1);
    const discount = describeDiscount(affiliate, 'their');
    const topDiscount = top && describeDiscount(top, 'their');
    const kept = keeps(above[0], affiliate.commissionBps);
    const trouble = codeTrouble(affiliate);
    const facts: [string, ReactNode][] = [
        [
            'Code',
            <>
                <AffiliateCode affiliate={{ ...affiliate, whose: `${affiliate.name}’s` }} />
                {trouble && <span className="block text-destructive">{trouble}</span>}
            </>,
        ],
        [
            'Link',
            affiliate.live ? (
                <CopyValue value={affiliate.url} label="Link" wrap />
            ) : (
                <span className="font-mono">{affiliate.url}</span>
            ),
        ],
        [
            'Discount',
            <>
                {discount}
                {topDiscount && topDiscount !== discount && (
                    <span className="block text-muted-foreground">
                        {top.name}: {topDiscount}
                    </span>
                )}
            </>,
        ],
        [
            'Commission',
            affiliate.earningEndedAt ? (
                `Stopped ${formatDay(affiliate.earningEndedAt)}`
            ) : (
                <>
                    {describeCommission(affiliate.commissionBps)}
                    {kept && <span className="block text-muted-foreground">{kept}</span>}
                </>
            ),
        ],
        ['May bring in others', affiliate.mayBringIn ? 'Yes' : 'No'],
        [
            'Account',
            affiliate.accountDeleted
                ? 'Deleted'
                : (affiliate.accountEmail ??
                  (affiliate.pendingEmail
                      ? `Waiting for ${affiliate.pendingEmail} to sign up`
                      : 'None')),
        ],
        ['People brought in', affiliate.stats.signups],
        ['Paid orders', affiliate.stats.orders],
        ['Added', formatDay(affiliate.createdAt)],
        ...(affiliate.endedAt
            ? [['Removed', formatDay(affiliate.endedAt)] as [string, ReactNode]]
            : []),
        ...(affiliate.notes
            ? [
                  [
                      'Notes',
                      <span key="notes" className="whitespace-pre-line">
                          {affiliate.notes}
                      </span>,
                  ] as [string, ReactNode],
              ]
            : []),
    ];
    return (
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 text-sm xl:grid-cols-4">
            {facts.map(([label, value]) => (
                <div
                    key={label}
                    className={cn(
                        'min-w-0',
                        LONG.has(label) && 'max-sm:col-span-2',
                        label === 'Notes' && 'col-span-2',
                    )}
                >
                    <dt className="text-[13px] text-muted-foreground">{label}</dt>
                    <dd className="wrap-anywhere tabular-nums">{value}</dd>
                </div>
            ))}
        </dl>
    );
}

/* What they are owed and were paid, a line for each currency. */
function Money({ affiliate }: { affiliate: AffiliateView }) {
    const earnings = Object.entries(affiliate.stats.earnings);
    const amount = 'text-right tabular-nums';
    return (
        <Section title="Earnings">
            {earnings.length === 0 ? (
                <p className="py-2 text-sm text-muted-foreground">Nothing yet.</p>
            ) : (
                <OperatorTable>
                    <thead>
                        <tr>
                            <th className={th}>Currency</th>
                            <th className={`${th} text-right`}>Waiting</th>
                            <th className={`${th} text-right`}>Ready</th>
                            <th className={`${th} text-right`}>Paid out</th>
                        </tr>
                    </thead>
                    <tbody>
                        {earnings.map(([currency, { waiting, nextReadyAt, ready, paid }]) => (
                            <tr key={currency}>
                                <td className={`${td} py-2`}>{currency.toUpperCase()}</td>
                                <td className={`${td} py-2 ${amount}`}>
                                    {waiting ? formatMoney(waiting, currency) : NOTHING}
                                    {waiting > 0 && nextReadyAt && (
                                        <span className="block text-xs text-muted-foreground">
                                            from {formatDay(nextReadyAt)}
                                        </span>
                                    )}
                                </td>
                                <td className={`${td} py-2 font-semibold ${amount}`}>
                                    {ready ? formatMoney(ready, currency) : NOTHING}
                                    {ready < 0 && (
                                        <span className="block text-xs font-normal text-muted-foreground">
                                            {COMES_OFF}
                                        </span>
                                    )}
                                </td>
                                <td className={`${td} py-2 ${amount}`}>
                                    {paid ? formatMoney(paid, currency) : NOTHING}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </OperatorTable>
            )}
        </Section>
    );
}
