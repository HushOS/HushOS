import { Link } from '@tanstack/react-router';
import type { VisitorStanding } from '@/lib/families/visitor-standing';

/*
 * The one button for someone who can't start a family because they have one: open it, go on
 * joining it, or, where their families can't be read, the family page, which says which. Nothing
 * for anyone else, who is offered the plans.
 */
export function StandingAction({
    standing,
    className,
}: {
    standing: VisitorStanding | null;
    className: string;
}) {
    if (standing?.kind === 'waiting')
        return (
            <Link
                to="/app/families/$groupId/join"
                params={{ groupId: standing.groupId }}
                className={className}
            >
                Continue joining {standing.name}
            </Link>
        );
    if (standing?.kind === 'in' || standing?.kind === 'unknown')
        return (
            <Link to="/app/family" className={className}>
                {standing.kind === 'in' ? `Open ${standing.name}` : 'Family'}
            </Link>
        );
    return null;
}
