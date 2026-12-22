import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useRouteContext } from '@tanstack/react-router';
import { useDrive } from '@/components/drive/drive-shell';
import { FamilyPeople } from '@/components/families/family-page';
import { NoFamily } from '@/components/families/no-family';
import {
    activeFamily,
    familiesQueryOptions,
    familiesSyncQueryOptions,
} from '@/lib/families/families';
import { useCheckoutOpening } from '@/lib/families/family-checkout';

const LET_IN =
    /^(next|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const Route = createFileRoute('/_authenticated/app/_drive/family/_page/')({
    head: () => ({ meta: [{ title: 'Family · HushOS' }] }),
    // Back from Polar's checkout: `checkout_id` says a plan is on its way. From Plans on a locked
    // device, from the pricing page, or after signing up for one: `create` is the family tier
    // chosen there, priced in `currency` for `people`.
    // From a "waiting to join" notification: `letIn` is who waits (an account id), or `next`
    // for whoever has waited longest; their Let them in opens on the page.
    validateSearch: (
        search: Record<string, unknown>,
    ): {
        checkout_id?: string;
        create?: string;
        currency?: string;
        people?: number;
        letIn?: string;
        group?: string;
    } => ({
        ...(typeof search.checkout_id === 'string' ? { checkout_id: search.checkout_id } : {}),
        ...(typeof search.create === 'string' ? { create: search.create } : {}),
        ...(typeof search.currency === 'string' ? { currency: search.currency } : {}),
        ...(typeof search.people === 'number' &&
        Number.isInteger(search.people) &&
        search.people >= 1 &&
        search.people <= 10_000
            ? { people: search.people }
            : {}),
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
 * The People tab of the one family the account is in (docs/families-shared-pool.md 7.2), or, in
 * none, Create a family and the invitations sent to it. The app-wide pass's notices (the Drive
 * runtime runs it, and it empties the outbox before any family page syncs) are shown for every
 * family, including one the account has left; in a family its page shows them above the tabs.
 */
function FamilyRoute() {
    const { userId } = useDrive();
    const { user } = useRouteContext({ from: '/_authenticated' });
    const { checkout_id: checkoutId, create, currency, people } = Route.useSearch();
    // Read by the layout above, which holds this until they are in.
    const families = useQuery(familiesQueryOptions(userId));
    const pass = useQuery({ ...familiesSyncQueryOptions(userId), enabled: false });
    const opening = useCheckoutOpening(userId);
    const list = families.data ?? [];
    if (!opening && activeFamily(list)) return <FamilyPeople checkoutId={checkoutId} />;
    return (
        <NoFamily
            userId={userId}
            families={list}
            notices={pass.data?.notices ?? []}
            nameOf={(id) => list.find((at) => at.id === id)?.name}
            create={create ? { planId: create, currency, people } : undefined}
            accountName={user.name}
        />
    );
}
