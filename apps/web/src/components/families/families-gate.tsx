import { useQuery } from '@tanstack/react-query';
import { RotateCcwIcon, UsersIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { EmptyState, SkeletonRows } from '@/components/drive/file-list';
import { Button } from '@/components/ui/button';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';

/*
 * Every families page: shown only when the server says it serves families
 * (`/drive/capabilities` reports `groups: true`). Elsewhere the pages say so
 * plainly instead of offering buttons whose routes would answer 501.
 */
export function FamiliesGate({ children }: { children: ReactNode }) {
    const capabilities = useQuery(capabilitiesQueryOptions);
    if (capabilities.isPending) return <SkeletonRows rows={3} />;
    if (capabilities.isError)
        return (
            <EmptyState
                icon={UsersIcon}
                title="This page couldn’t be opened"
                body="Couldn’t reach HushOS. Check your connection and try again."
            >
                <Button variant="outline" onClick={() => void capabilities.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    if (capabilities.data?.groups !== true)
        return (
            <EmptyState
                icon={UsersIcon}
                title="Families aren’t available here"
                body="This HushOS server doesn’t offer families."
            />
        );
    return children;
}
