import type { AffiliateView } from '@hushos/billing/api';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { PercentIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { failure } from '@/components/admin/affiliate-dialog';
import { cell, lines, said, wide } from '@/components/affiliates/affiliate-rows';
import { OperatorTable, Pager, th } from '@/components/app/operator';
import { EmptyState } from '@/components/drive/file-list';
import { CopyValue } from '@/components/shared/copy-value';
import { Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import { changedBy, changeWords } from '@/lib/admin/affiliate-changes';
import { orderStands } from '@/lib/admin/affiliate-orders';
import { affiliateChangesQueryOptions, affiliateOrdersQueryOptions } from '@/lib/billing/growth';
import { formatDay, formatTime } from '@/lib/drive/drive';
import { formatMoney } from '@/lib/platform/format';

/*
 * What is on record, a page at a time and the newest first: the changes operators and affiliates
 * made, and the orders an affiliate earned from.
 */

/* Which page is open. One that is gone, as there are fewer by now, gives way to the last there is. */
function usePage() {
    const [offset, setOffset] = useState(0);
    const settle = ({
        data,
        isPlaceholderData,
    }: {
        data?: { total: number; pageSize: number };
        isPlaceholderData: boolean;
    }) => {
        if (!data || isPlaceholderData) return;
        const last = Math.max(0, Math.ceil(data.total / data.pageSize) - 1) * data.pageSize;
        if (offset > last) setOffset(last);
    };
    return { offset, setOffset, settle };
}

/* A list while it loads, when it couldn't, when it is empty, and its pages. */
function Pages({
    query,
    empty,
    offset,
    onOffset,
    children,
}: {
    query: {
        data?: { total: number; pageSize: number };
        isError: boolean;
        error: unknown;
        isFetching: boolean;
        refetch: () => Promise<unknown>;
    };
    empty: ReactNode;
    offset: number;
    onOffset: (offset: number) => void;
    children: ReactNode;
}) {
    if (query.isError)
        return (
            <div className="flex flex-wrap items-center justify-between gap-3 py-2">
                <p role="alert" className="text-sm text-destructive">
                    {failure(query.error)}
                </p>
                <Button
                    variant="outline"
                    disabled={query.isFetching}
                    onClick={() => void query.refetch()}
                >
                    Try again
                </Button>
            </div>
        );
    if (!query.data)
        return (
            <div className="flex justify-center py-6 text-muted-foreground">
                <Spinner />
            </div>
        );
    if (query.data.total === 0) return empty;
    return (
        <div>
            {children}
            <Pager
                offset={offset}
                pageSize={query.data.pageSize}
                total={query.data.total}
                onOffset={onOffset}
            />
        </div>
    );
}

/* Nothing in one part of an affiliate's page. A tab with nothing in it has an EmptyState. */
const None = ({ children }: { children: string }) => (
    <p className="py-2 text-sm text-muted-foreground">{children}</p>
);

/* Everybody's changes, or one affiliate's. Somebody deleted since keeps theirs. */
export function AffiliateChanges({ affiliateId }: { affiliateId?: string }) {
    const { offset, setOffset, settle } = usePage();
    const changes = useQuery({
        ...affiliateChangesQueryOptions(affiliateId, offset),
        placeholderData: keepPreviousData,
    });
    settle(changes);
    return (
        <Pages
            query={changes}
            empty={
                affiliateId ? (
                    <None>No changes yet.</None>
                ) : (
                    <EmptyState icon={PercentIcon} title="No changes yet" />
                )
            }
            offset={offset}
            onOffset={setOffset}
        >
            <OperatorTable>
                <thead className={wide}>
                    <tr>
                        <th className={cn(th, 'xl:w-52')}>When</th>
                        {!affiliateId && <th className={cn(th, 'xl:w-64')}>Affiliate</th>}
                        <th className={th}>Change</th>
                        <th className={cn(th, 'xl:w-64')}>By</th>
                    </tr>
                </thead>
                <tbody className="max-xl:block">
                    {changes.data?.changes.map((change) => (
                        <tr key={change.id} className={cn(lines, 'max-xl:grid-cols-1')}>
                            <td
                                className={cn(
                                    cell,
                                    'whitespace-nowrap text-muted-foreground tabular-nums max-xl:row-start-3',
                                )}
                            >
                                {formatDay(change.at)}, {formatTime(change.at)}
                                <span className="xl:hidden"> · {changedBy(change.by)}</span>
                            </td>
                            {!affiliateId && (
                                <td className={cn(cell, 'min-w-0 xl:max-w-64')}>
                                    <Link
                                        to="/app/admin/affiliates/$affiliateId"
                                        params={{ affiliateId: change.affiliateId }}
                                        className="block truncate font-semibold hover:underline"
                                    >
                                        {change.affiliateName}
                                    </Link>
                                </td>
                            )}
                            <td className={cn(cell, 'wrap-anywhere')}>{changeWords(change)}</td>
                            <td className={cn(cell, wide, 'wrap-anywhere')}>
                                {changedBy(change.by)}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </OperatorTable>
        </Pages>
    );
}

/* Every order they earned from, their own sales and those of whoever is below, with each one's part. */
export function AffiliateOrders({ affiliate }: { affiliate: AffiliateView }) {
    const { offset, setOffset, settle } = usePage();
    const orders = useQuery({
        ...affiliateOrdersQueryOptions(affiliate.id, offset),
        placeholderData: keepPreviousData,
    });
    settle(orders);
    return (
        <Pages
            query={orders}
            empty={<None>No orders yet.</None>}
            offset={offset}
            onOffset={setOffset}
        >
            <OperatorTable>
                <thead className={wide}>
                    <tr>
                        <th className={cn(th, 'xl:w-52')}>Paid on</th>
                        <th className={th}>Order</th>
                        <th className={cn(th, 'text-right')}>Net</th>
                        <th className={cn(th, 'xl:ps-8')}>Commission</th>
                        <th className={th}>State</th>
                    </tr>
                </thead>
                <tbody className="max-xl:block">
                    {orders.data?.orders.map((order) => (
                        <tr
                            key={order.orderId}
                            className={cn(lines, 'max-xl:grid-cols-[auto_minmax(0,1fr)]')}
                        >
                            <td className={cn(cell, 'whitespace-nowrap tabular-nums')}>
                                {formatDay(order.orderPaidAt)}
                            </td>
                            <td
                                className={cn(
                                    cell,
                                    'min-w-0 font-mono text-xs max-xl:col-span-2 max-xl:row-start-4 xl:max-w-[200px]',
                                )}
                            >
                                <CopyValue value={order.orderId} label="Order id" />
                            </td>
                            <td className={cn(cell, 'tabular-nums xl:text-right')}>
                                <span className={said}>Net </span>
                                {formatMoney(order.netAmount, order.currency)}
                            </td>
                            <td className={cn(cell, 'max-xl:col-span-2 xl:ps-8')}>
                                {order.parts.map((part) => (
                                    <span
                                        key={part.affiliateId}
                                        className={cn(
                                            'block wrap-anywhere tabular-nums',
                                            part.affiliateId !== affiliate.id &&
                                                'text-muted-foreground',
                                        )}
                                    >
                                        {part.name} {formatMoney(part.amount, order.currency)}
                                    </span>
                                ))}
                            </td>
                            <td className={cn(cell, 'max-xl:col-span-2')}>{orderStands(order)}</td>
                        </tr>
                    ))}
                </tbody>
            </OperatorTable>
        </Pages>
    );
}
