import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Navigate, Outlet } from '@tanstack/react-router';
import { RotateCcwIcon } from 'lucide-react';
import { EmptyState, SkeletonRows } from '@/components/drive/file-list';
import { useDrive } from '@/components/drive/drive-shell';
import { FamilySpaceScope } from '@/components/families/family-space';
import { Button } from '@/components/ui/button';
import { activeFamily, familiesQueryOptions } from '@/lib/families/families';
import { errorCopy } from '@/lib/groups/copy';

/*
 * The family's folders (components/families/family-space.tsx), at the family's own address:
 * the one family the account is in (docs/families-shared-pool.md decision 2), as /app/family
 * is its page. In none, the family page says so and offers to make one.
 */
export const Route = createFileRoute('/_authenticated/app/_drive/family/folders')({
    head: () => ({ meta: [{ title: 'Family folders · HushOS' }] }),
    component: FamilyFoldersLayout,
});

function FamilyFoldersLayout() {
    const { userId } = useDrive();
    const families = useQuery(familiesQueryOptions(userId));
    if (families.isPending) return <SkeletonRows rows={3} />;
    if (families.isError)
        return (
            <EmptyState title="Your family couldn’t be opened" body={errorCopy(families.error)}>
                <Button variant="outline" onClick={() => void families.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    const family = activeFamily(families.data);
    if (!family) return <Navigate to="/app/family" replace />;
    return (
        <FamilySpaceScope key={family.id} groupId={family.id}>
            <Outlet />
        </FamilySpaceScope>
    );
}
