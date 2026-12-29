import { useQuery } from '@tanstack/react-query';
import { RotateCcwIcon, UsersIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { EmptyState, SkeletonRows } from '@/components/drive/file-list';
import { Button } from '@/components/ui/button';
import { useDrive } from '@/components/drive/drive-shell';
import { useDeviceFamily } from '@/lib/families/device-family-state';
import { capabilitiesQueryOptions, familiesQueryOptions } from '@/lib/families/families-shell';
import { neverAnswered, unreadable } from '@/lib/platform/no-answer';

/*
 * Every families page: shown only when the server says it serves families
 * (`/drive/capabilities` reports `groups: true`). Elsewhere the pages say so
 * plainly instead of offering buttons whose routes would answer 501. A family drawn from this
 * device shows before the answer: it was served here when this device last checked it.
 */
export function FamiliesGate({ children }: { children: ReactNode }) {
    const capabilities = useQuery(capabilitiesQueryOptions);
    const { userId } = useDrive();
    const drawn = useDeviceFamily(userId) !== null;
    // Asked by the pages inside; a server that lists the account's families serves them.
    const listed = useQuery({ ...familiesQueryOptions(userId), enabled: false }).data;
    if ((drawn || listed) && neverAnswered(capabilities)) return children;
    if (capabilities.isPending) return <SkeletonRows rows={3} />;
    if (unreadable(capabilities))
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
