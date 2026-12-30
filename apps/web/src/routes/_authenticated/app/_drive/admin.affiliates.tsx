import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router';
import { PlusIcon, RotateCcwIcon } from 'lucide-react';
import { AffiliateQuestions, useAffiliateActions } from '@/components/admin/affiliate-actions';
import { AffiliateTable } from '@/components/admin/affiliate-table';
import { FilterTabs, OperatorHeader } from '@/components/app/operator';
import { Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import { treeRows } from '@/lib/admin/affiliate-tree';
import { NOTHING, owed } from '@/lib/billing/earnings';

/*
 * The operator's affiliates: creators with a code, a page, a discount and a commission, and those
 * they brought in, as the tree they are. Somebody added has their discount registered with the
 * payment provider; earnings accrue per paid order, are ready 30 days after it was paid, and are
 * marked paid here once settled.
 */
type Show = 'removed';

export const Route = createFileRoute('/_authenticated/app/_drive/admin/affiliates')({
    validateSearch: (search: Record<string, unknown>): { show?: Show } =>
        search.show === 'removed' ? { show: 'removed' } : {},
    beforeLoad: ({ context }) => {
        if (context.user.role !== 'admin') throw redirect({ to: '/app/drive' });
    },
    head: () => ({ meta: [{ title: 'Affiliates · HushOS' }] }),
    component: AffiliatesPage,
});

function AffiliatesPage() {
    const { show } = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });
    const actions = useAffiliateActions();
    const { list, unread, ask } = actions;
    const all = list.data?.affiliates ?? [];
    const removed = all.filter(({ endedAt }) => endedAt);
    // Somebody removed who is still owed stays in the tree, or their money would be out of sight.
    const rows =
        show === 'removed'
            ? removed.map((affiliate) => ({ affiliate, depth: 0 }))
            : treeRows(all, (one) => !one.endedAt || owed(one.stats.earnings) !== NOTHING);
    return (
        <div className="flex flex-1 flex-col pb-10">
            <OperatorHeader title="Affiliates">
                <Button disabled={!list.data} onClick={() => ask('add')}>
                    <PlusIcon />
                    Add affiliate
                </Button>
            </OperatorHeader>
            <div className="flex flex-col gap-4 px-5 sm:px-8">
                {unread && (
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
                )}
                {(removed.length > 0 || show) && (
                    <div className="flex">
                        <FilterTabs
                            label="Which affiliates"
                            options={[
                                { value: 'now', label: 'Affiliates' },
                                { value: 'removed', label: 'Removed' },
                            ]}
                            value={show ?? 'now'}
                            onChange={(value) =>
                                void navigate({
                                    search: value === 'removed' ? { show: 'removed' } : {},
                                    replace: true,
                                })
                            }
                        />
                    </div>
                )}
                {!list.data ? (
                    !unread && (
                        <div className="flex items-center justify-center py-10 text-muted-foreground">
                            <Spinner />
                        </div>
                    )
                ) : rows.length === 0 ? (
                    <p className="py-12 text-center text-sm text-muted-foreground">
                        {show ? 'Nobody was removed.' : 'No affiliates yet.'}
                    </p>
                ) : (
                    <AffiliateTable rows={rows} all={all} actions={actions} />
                )}
            </div>
            <AffiliateQuestions actions={actions} />
        </div>
    );
}
