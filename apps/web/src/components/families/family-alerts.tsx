import type { RosterFork } from '@hushos/crypto';
import { ChevronDownIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { GroupNotice } from '@/lib/groups/context';
import { useFamilyWork } from '@/lib/families/family-work-state';
import { noticeCopy, noticeTitle } from '@/lib/groups/copy';
import { needsUpdate } from '@/lib/groups/refused';

/*
 * The app-wide pass's notices with this page's own. Each reports separate events (whichever
 * runs first deletes the unreadable rows it counts, so two "changes lost" are four changes),
 * except a reset of the family's saved check: both may meet the same unreadable record if they
 * run at once, and it is one fact about the family, so it is said once. So is a folder's document
 * left empty, which a sync that sent the change and this tab both tell of.
 */
function withPageNotices(notices: readonly GroupNotice[]) {
    const said = new Set<string>();
    return notices.filter((notice) => {
        if (notice.kind !== 'record-reset' && notice.kind !== 'documents-cleared') return true;
        const fact = JSON.stringify(notice);
        if (said.has(fact)) return false;
        said.add(fact);
        return true;
    });
}

/* Every notice of the family there is, those of changes signed in this tab with them, whoever asked for them. */
export function useFamilyNotices(
    groupId: string,
    found: readonly (readonly GroupNotice[] | undefined)[],
) {
    const { cleared } = useFamilyWork(groupId);
    return withPageNotices([...found.flatMap((notices) => notices ?? []), ...cleared]);
}

const FROM: Record<string, string> = {
    pin: 'your account’s earlier check',
    cache: 'this device’s earlier check',
    join: 'the join code you compared',
    pair: 'the family check you made',
    served: 'what the server shows now',
};

/*
 * A newer member list is being checked, and the page shows the family as last checked meanwhile
 * (a removal's check can wait on a key change): one quiet line, no alert. A fork, an error or
 * not being in the family replaces it.
 */
export function CheckingLine({ family }: { family: string }) {
    return (
        <output className="block text-[13px] text-muted-foreground" data-family-checking>
            Checking {family}
        </output>
    );
}

/* An answer said this person isn't in the family. What this device kept of it may still be going. */
export function NotInFamily({ family }: { family: string }) {
    return (
        <Alert variant="warning">
            <AlertTitle>You’re not in {family} any more</AlertTitle>
        </Alert>
    );
}

/*
 * What a family that couldn't be checked offers: another try, or, when only a newer HushOS can
 * read what it was sent, the page again, which gets that.
 */
export function CheckAgain({ error, again }: { error: unknown; again: () => unknown }) {
    return needsUpdate(error) ? (
        <Button variant="outline" onClick={() => window.location.reload()}>
            Reload
        </Button>
    ) : (
        <Button variant="outline" onClick={() => void again()}>
            Try again
        </Button>
    );
}

/*
 * The hard warning (docs/optional-verification.md 6.11): an inline alert in
 * the warning role, never destructive and never a toast. Both sides' digests
 * and where each came from go under Technical details. Nothing resolves it
 * automatically (decision D5); changes from this device stop, since staging
 * needs a chain that accepted.
 */
export function ForkAlert({
    family,
    fork,
    organizer = null,
}: {
    family: string;
    fork: RosterFork;
    /* The organizer's first name, when it is someone else: who to tell. */
    organizer?: string | null;
}) {
    return (
        <Alert variant="warning" data-fork={fork.version}>
            <AlertTitle>{family} looks different on this device</AlertTitle>
            <AlertDescription>
                <p>
                    Changes are paused here. Tell {organizer ?? 'the others'}, and check each other
                    from People.
                </p>
                <details className="group mt-2">
                    <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-[13px] font-semibold text-foreground [&::-webkit-details-marker]:hidden">
                        Technical details
                        <ChevronDownIcon
                            aria-hidden="true"
                            className="size-3.5 transition-transform group-open:rotate-180"
                        />
                    </summary>
                    <dl className="mt-2 flex flex-col gap-2 text-[13px]">
                        <div>
                            <dt className="text-muted-foreground">
                                {fork.of === 'roster' ? 'Member list' : 'Family key'} version
                            </dt>
                            <dd className="font-mono">{fork.version}</dd>
                        </div>
                        {fork.sides.map((side) => (
                            <div key={side.digest + side.from.join()}>
                                <dt className="text-muted-foreground">
                                    From {side.from.map((from) => FROM[from] ?? from).join(', ')}
                                </dt>
                                <dd className="font-mono break-all">{side.digest}</dd>
                            </div>
                        ))}
                    </dl>
                </details>
            </AlertDescription>
        </Alert>
    );
}

/* What the data layer did on its own, said once per sync. */
export function NoticeList({
    notices,
    nameOf,
    personOf,
}: {
    notices: readonly GroupNotice[];
    /* The family a notice is about, by its id, when the page knows it. */
    nameOf?: (groupId: string) => string | undefined;
    /* A person a notice names, by their user id, when the page knows them. */
    personOf?: (userId: string) => string | undefined;
}) {
    if (notices.length === 0) return null;
    return (
        <div className="flex flex-col gap-2">
            {notices.map((notice, index) => {
                const family = 'groupId' in notice ? nameOf?.(notice.groupId) : undefined;
                const title = noticeTitle(notice, family);
                return (
                    <Alert
                        key={`${notice.kind}-${index}`}
                        variant={
                            notice.kind === 'changes-lost' ||
                            notice.kind === 'admission-dropped' ||
                            notice.kind === 'foreign-listing'
                                ? 'warning'
                                : 'info'
                        }
                        data-notice={notice.kind}
                    >
                        {title && <AlertTitle>{title}</AlertTitle>}
                        <AlertDescription>
                            {noticeCopy(notice, family, personOf, nameOf)}
                        </AlertDescription>
                    </Alert>
                );
            })}
        </div>
    );
}
