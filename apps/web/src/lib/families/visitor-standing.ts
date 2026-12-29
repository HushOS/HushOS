import { useQuery } from '@tanstack/react-query';
import { sessionQueryOptions } from '@/lib/auth/session';
import { familiesQueryOptions } from '@/lib/families/families-shell';
import { familyStanding } from '@/lib/families/family-signup';
import { unreadable } from '@/lib/platform/no-answer';

/*
 * Where a visitor of the site stands with families, for the buttons on Pricing and the family
 * page: signed out (a session cookie with no account behind it counts), in no family, in one,
 * waiting to join one (familyStanding), or unknown (the families can't be read). Null until that
 * is known, so nothing shows that the server would refuse or that would make a second family.
 */
export type VisitorStanding =
    | { kind: 'signed-out' }
    | { kind: 'none' }
    | { kind: 'in'; name: string }
    | { kind: 'waiting'; name: string; groupId: string }
    | { kind: 'unknown' };

export function useVisitorStanding(hasSession: boolean): VisitorStanding | null {
    const session = useQuery({ ...sessionQueryOptions, enabled: hasSession });
    const userId = session.data?.id;
    const families = useQuery({ ...familiesQueryOptions(userId ?? ''), enabled: Boolean(userId) });
    if (!hasSession || (session.isSuccess && !session.data)) return { kind: 'signed-out' };
    if (session.isError || unreadable(families)) return { kind: 'unknown' };
    if (!userId || !families.data) return null;
    const standing = familyStanding(families.data);
    if (standing.kind === 'in') return { kind: 'in', name: standing.family.name };
    if (standing.kind === 'waiting')
        return { kind: 'waiting', name: standing.family.name, groupId: standing.family.id };
    return { kind: 'none' };
}
