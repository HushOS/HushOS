import { useQuery } from '@tanstack/react-query';
import {
    createFileRoute,
    Navigate,
    Outlet,
    useLocation,
    useMatch,
    useNavigate,
} from '@tanstack/react-router';
import { RotateCcwIcon, UsersIcon } from 'lucide-react';
import { EmptyState, SkeletonRows } from '@/components/drive/file-list';
import { useDrive } from '@/components/drive/drive-shell';
import { FamilyPage, type FamilyTab } from '@/components/families/family-page';
import { ROUTE_2_POLL_MS } from '@/components/families/family-space';
import { Button } from '@/components/ui/button';
import {
    activeFamily,
    familiesQueryOptions,
    familiesSyncQueryOptions,
} from '@/lib/families/families';
import { useBackFromCheckout, useCheckoutOpening } from '@/lib/families/family-checkout';
import { errorCopy } from '@/lib/groups/copy';
import { unreadable } from '@/lib/platform/no-answer';

/*
 * The family's page, around its tabs: Folders (/app/family/folders), People (/app/family, where
 * links to the family have always led), Sharing, and Plan and storage. In no family, People is
 * where one is made or joined, and the other tabs lead there.
 */
export const Route = createFileRoute('/_authenticated/app/_drive/family/_page')({
    component: FamilyTabs,
});

const PAGE = '/_authenticated/app/_drive/family/_page';
/* Which tab is on screen, from the route that matched, never the address: a click moves that first. */
function useTab(): FamilyTab {
    const folders = useMatch({ from: `${PAGE}/folders/`, shouldThrow: false });
    const sharing = useMatch({ from: `${PAGE}/sharing`, shouldThrow: false });
    const plan = useMatch({ from: `${PAGE}/plan`, shouldThrow: false });
    return folders ? 'folders' : sharing ? 'sharing' : plan ? 'plan' : 'people';
}

function FamilyTabs() {
    const { userId } = useDrive();
    const navigate = useNavigate();
    const tab = useTab();
    const { create, letIn, group } =
        useMatch({ from: `${PAGE}/`, shouldThrow: false })?.search ?? {};
    const hash = useLocation({ select: (location) => location.hash });
    const families = useQuery({
        ...familiesQueryOptions(userId),
        // While someone is in a family, asked again every so often: a removal, or a change another
        // manager made, shows on whichever tab is open.
        refetchInterval: (query) => (activeFamily(query.state.data) ? ROUTE_2_POLL_MS : false),
    });
    // Read here, never started: the Drive runtime runs it.
    const pass = useQuery({ ...familiesSyncQueryOptions(userId), enabled: false });
    // Back from a family's checkout, it goes on here, to the family (lib/families/family-checkout.ts); a
    // family being made for its checkout leaves this page as it was until the browser leaves.
    useBackFromCheckout(tab === 'people' ? userId : undefined, { stay: !create });
    const opening = useCheckoutOpening(userId);
    if (families.isPending) return <SkeletonRows rows={3} />;
    // While a family is made for its checkout, this page stays "no family" (the dialog is on it),
    // whatever reading the families again answers, an error included.
    if (unreadable(families) && !opening)
        return (
            <EmptyState
                icon={UsersIcon}
                title="Your family couldn’t be opened"
                body={errorCopy(families.error)}
            >
                <Button variant="outline" onClick={() => void families.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    const yours = opening ? undefined : activeFamily(families.data);
    if (!yours) return tab === 'people' ? <Outlet /> : <Navigate to="/app/family" replace />;
    // Billing was a section of this address before it had a tab.
    if (tab === 'people' && hash === 'billing')
        return <Navigate to="/app/family/plan" hash="billing" replace />;
    return (
        <FamilyPage
            key={yours.id}
            summary={yours}
            families={families.data ?? []}
            tab={tab}
            appNotices={pass.data?.notices}
            letIn={letIn}
            letInGroup={group}
            onLetInOpened={() =>
                void navigate({
                    to: '/app/family',
                    search: ({ letIn: _done, group: _family, ...rest }) => rest,
                    replace: true,
                })
            }
        >
            <Outlet />
        </FamilyPage>
    );
}
