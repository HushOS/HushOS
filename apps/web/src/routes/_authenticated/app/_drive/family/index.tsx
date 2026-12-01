import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useRouteContext } from '@tanstack/react-router';
import { RotateCcwIcon } from 'lucide-react';
import { EmptyState, SkeletonRows } from '@/components/drive/file-list';
import { useDrive } from '@/components/drive/drive-shell';
import { FamilyPage } from '@/components/families/family-page';
import { NoFamily } from '@/components/families/no-family';
import { Button } from '@/components/ui/button';
import {
    activeFamily,
    familiesQueryOptions,
    familiesSyncQueryOptions,
} from '@/lib/families/families';
import { useBackFromCheckout, useCheckoutOpening } from '@/lib/families/family-checkout';
import { errorCopy } from '@/lib/groups/copy';

const LET_IN =
    /^(next|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const Route = createFileRoute('/_authenticated/app/_drive/family/')({
    head: () => ({ meta: [{ title: 'Family · HushOS' }] }),
    // Back from Polar's checkout: `checkout_id` says a plan is on its way. From Plans on a locked
    // device, from the pricing page, or after signing up for one: `create` is the family tier
    // chosen there, priced in `currency`.
    // From a "waiting to join" notification: `letIn` is who waits (an account id), or `next`
    // for whoever has waited longest; their Let them in opens on the page.
    validateSearch: (
        search: Record<string, unknown>,
    ): {
        checkout_id?: string;
        create?: string;
        currency?: string;
        letIn?: string;
        group?: string;
    } => ({
        ...(typeof search.checkout_id === 'string' ? { checkout_id: search.checkout_id } : {}),
        ...(typeof search.create === 'string' ? { create: search.create } : {}),
        ...(typeof search.currency === 'string' ? { currency: search.currency } : {}),
        ...(typeof search.letIn === 'string' && LET_IN.test(search.letIn)
            ? { letIn: search.letIn.toLowerCase() }
            : {}),
        ...(typeof search.group === 'string' && UUID.test(search.group)
            ? { group: search.group.toLowerCase() }
            : {}),
    }),
    component: FamilyRoute,
});

/*
 * Account → Family (docs/families-shared-pool.md 7.2): the family page of the
 * one family the account is in, or, in none, Create a family and the
 * invitations sent to it. The app-wide pass's notices (the Drive runtime runs
 * it, and it empties the outbox before any family page syncs) are shown here
 * for every family, including one the account has left.
 */
function FamilyRoute() {
    const { userId } = useDrive();
    const { user } = useRouteContext({ from: '/_authenticated' });
    const { checkout_id: checkoutId, create, currency, letIn, group } = Route.useSearch();
    const navigate = Route.useNavigate();
    const families = useQuery(familiesQueryOptions(userId));
    // Read here, never started: the Drive runtime runs it.
    const pass = useQuery({ ...familiesSyncQueryOptions(userId), enabled: false });
    // Back from a family's checkout, it goes on here, to the family (lib/families/family-checkout.ts); a
    // family being made for its checkout leaves this page as it was until the browser leaves.
    useBackFromCheckout(userId, { stay: !create });
    const opening = useCheckoutOpening(userId);
    if (families.isPending) return <SkeletonRows rows={3} />;
    // While a family is made for its checkout, this page stays "no family" (the dialog is on it),
    // whatever reading the families again answers, an error included.
    if (families.isError && !opening)
        return (
            <EmptyState title="Your family couldn’t be opened" body={errorCopy(families.error)}>
                <Button variant="outline" onClick={() => void families.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    const notices = pass.data?.notices ?? [];
    const list = families.data ?? [];
    const yours = opening ? undefined : activeFamily(list);
    if (yours)
        return (
            <FamilyPage
                key={yours.id}
                groupId={yours.id}
                checkoutId={checkoutId}
                appNotices={notices}
                letIn={letIn}
                letInGroup={group}
                onLetInOpened={() =>
                    void navigate({
                        search: ({ letIn: _done, group: _family, ...rest }) => rest,
                        replace: true,
                    })
                }
            />
        );
    return (
        <NoFamily
            userId={userId}
            families={list}
            notices={notices}
            nameOf={(id) => list.find((at) => at.id === id)?.name}
            create={create ? { planId: create, currency } : undefined}
            accountName={user.name}
        />
    );
}
