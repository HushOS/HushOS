import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { familiesQueryOptions } from '@/lib/families/families-shell';

/*
 * A family that drops off this account's list while the tab is open, whichever page reads the list:
 * the screen follows the list, and whether the family is over, with what this browser then lets go of,
 * is asked at once, once a drop (families.ts familyDropped). One already off the list at the first
 * answer is the app-wide pass's to ask about. Mounted with it (drive-shell.tsx), and off the families
 * layer, which loads only for a drop.
 */
export function useDroppedFamilies(userId: string, unlocked: boolean) {
    const queryClient = useQueryClient();
    const listed = useQuery({ ...familiesQueryOptions(userId), enabled: false }).data;
    const before = useRef<ReadonlySet<string>>(new Set());
    useEffect(() => {
        if (!unlocked) before.current = new Set();
        // A list that was refused names nobody, and says of nobody that they left it.
        if (!unlocked || !listed) return;
        const now = new Set(listed.map((family) => family.id));
        const dropped = [...before.current].filter((id) => !now.has(id));
        before.current = now;
        for (const groupId of dropped)
            void import('@/lib/families/families')
                .then(({ afterMembershipChange, familyDropped }) =>
                    familyDropped(
                        userId,
                        groupId,
                        () => void afterMembershipChange(queryClient, userId, { listOnly: true }),
                    ),
                )
                // Asked again as the page loads or comes back.
                .catch(() => {});
    }, [listed, unlocked, userId, queryClient]);
}
