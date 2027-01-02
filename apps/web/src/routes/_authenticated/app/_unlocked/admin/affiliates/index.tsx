import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router';
import { PercentIcon, PlusIcon } from 'lucide-react';
import { AffiliateQuestions, useAffiliateActions } from '@/components/admin/affiliate-actions';
import { AffiliateChanges } from '@/components/admin/affiliate-books';
import { AffiliateTable, AffiliateTree, NotRead } from '@/components/admin/affiliate-table';
import { FilterTabs, OperatorHeader } from '@/components/app/operator';
import { EmptyState } from '@/components/drive/file-list';
import { Button } from '@/components/ui/button';
import { inSight, removedRows } from '@/lib/admin/affiliate-tree';

/*
 * The operator's affiliates: creators with a code, a page, a discount and a commission, and those
 * they brought in, as the tree they are. Somebody added has their discount registered with the
 * payment provider; earnings accrue per paid order, are ready 30 days after it was paid, and are
 * marked paid here once settled.
 */
const SHOWN = ['removed', 'changes'] as const;
type Show = (typeof SHOWN)[number];

export const Route = createFileRoute('/_authenticated/app/_unlocked/admin/affiliates/')({
    validateSearch: (search: Record<string, unknown>): { show?: Show } => {
        const show = SHOWN.find((one) => one === search.show);
        return show ? { show } : {};
    },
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
    const { list, ask } = actions;
    const all = list.data?.affiliates ?? [];
    const removed = all.filter(({ endedAt }) => endedAt);
    const table = { total: 'Total', all, actions };
    return (
        <div className="flex flex-1 flex-col pb-10">
            <OperatorHeader title="Affiliates">
                <Button disabled={!list.data} onClick={() => ask('add')}>
                    <PlusIcon />
                    Add affiliate
                </Button>
            </OperatorHeader>
            <div className="flex flex-1 flex-col gap-4 px-5 sm:px-8">
                <div className="flex">
                    <FilterTabs
                        label="Show"
                        options={[
                            { value: 'now', label: 'Affiliates' },
                            { value: 'removed', label: 'Removed' },
                            { value: 'changes', label: 'Changes' },
                        ]}
                        value={show ?? 'now'}
                        onChange={(value) =>
                            void navigate({
                                search: value === 'now' ? {} : { show: value },
                                replace: true,
                            })
                        }
                    />
                </div>
                {show === 'changes' ? (
                    <AffiliateChanges />
                ) : (
                    <>
                        <NotRead actions={actions} />
                        {list.data &&
                            ((show ? removed : inSight(all)).length === 0 ? (
                                <EmptyState
                                    icon={PercentIcon}
                                    title={show ? 'Nobody was removed' : 'No affiliates yet'}
                                />
                            ) : show ? (
                                <AffiliateTable rows={removedRows(all)} of={removed} {...table} />
                            ) : (
                                <AffiliateTree
                                    people={all}
                                    invitations={list.data.invitations}
                                    {...table}
                                />
                            ))}
                    </>
                )}
            </div>
            <AffiliateQuestions actions={actions} />
        </div>
    );
}
