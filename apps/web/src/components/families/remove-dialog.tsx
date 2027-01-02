import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckIcon } from 'lucide-react';
import { useState } from 'react';
import { Spinner } from '@/components/shared/motion';
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import {
    familyBillingQueryOptions,
    lapsedEndsWords,
    lapsedPlanShown,
} from '@/lib/families/family-billing';
import { cue } from '@/lib/platform/sounds';
import {
    afterMembershipChange,
    familyContext,
    firstName,
    type FamilyMember,
} from '@/lib/families/families';
import { errorCopy } from '@/lib/groups/copy';
import { removedWords, type FamilyEntry, type KeptRemoval } from '@/lib/groups/kept-removals';
import {
    heldWords,
    removeMember,
    type RemovalOutcome,
    type RemovalStep,
} from '@/lib/groups/removal';
import { answersOf, familyLinksKey, settleChosen, type Chosen } from '@/lib/families/family-links';
import {
    RemovalLinks,
    SettledLinks,
    useLinkChoices,
    type Settled,
} from '@/components/families/family-links';
// Loads the family folders' clients, which build a removal's rotations and walk them.
import '@/lib/families/spaces';

/*
 * "Remove from family" (1c step 7): asked once, then a sheet that shows the
 * removal going hold, finish (only when an earlier key change was running),
 * remove (lib/groups/removal.ts). The walk of
 * each family folder that follows runs in the background, and the family
 * page says how far it got. When someone paused this manager's changes, it
 * says so plainly; when that someone is the person being removed (they manage
 * the family too), it offers the way out: stop them managing first, then
 * remove them.
 */

type Phase =
    | { kind: 'confirm' }
    /* The server named a lapsed plan they pay for: it ends with the removal, asked first. */
    | { kind: 'confirm-plan'; line: string; ids: string[]; carried: KeptRemoval }
    | { kind: 'running'; step: RemovalStep | 'links'; demote: boolean; finished: boolean }
    | {
          kind: 'done';
          outcome: RemovalOutcome;
          demoted: boolean;
          finished: boolean;
          links?: Settled;
      }
    | { kind: 'error'; message: string };

const STEPS: { step: RemovalStep | 'links'; label: (who: string, addresses: number) => string }[] =
    [
        { step: 'demote', label: (who) => `Stopping ${who} managing the family` },
        { step: 'hold', label: (who) => `Pausing ${who}’s changes` },
        { step: 'finish', label: () => 'Finishing an earlier key change' },
        { step: 'remove', label: (who) => `Removing ${who}` },
        {
            step: 'links',
            label: (_, addresses) =>
                addresses === 1 ? 'Making a new address' : `Making ${addresses} new addresses`,
        },
    ];

export function RemoveDialog({
    userId,
    groupId,
    family,
    member,
    entry,
    entryNow,
    names = {},
    onClose,
}: {
    userId: string;
    groupId: string;
    family: string;
    member: FamilyMember;
    /* Their entry on the member list as the page showed it: all the removal is held to. */
    entry: FamilyEntry;
    /* Their entry as the page shows it now, for a try after one that failed: asked again over it. */
    entryNow: () => FamilyEntry | undefined;
    /* First names by user id, as route 3 gives them: who paused this manager, when it says. */
    names?: Record<string, string>;
    onClose: () => void;
}) {
    const queryClient = useQueryClient();
    const who = firstName(member.name);
    const billing = useQuery(familyBillingQueryOptions(userId, groupId));
    const planShown = lapsedPlanShown(billing.data, { userId: member.userId, you: false });
    const planLine = planShown
        ? lapsedEndsWords(family, [planShown], { you: false, name: who })
        : null;
    const [phase, setPhase] = useState<Phase>({ kind: 'confirm' });
    const [confirmed, setConfirmed] = useState(entry);
    const busy = phase.kind === 'running';
    const links = useLinkChoices(userId, groupId, member.userId, phase.kind === 'confirm');
    const [lacks, setLacks] = useState<string | null>(null);
    /* As chosen when the removal was pressed: the list moves on as it lands. */
    const [chosen, setChosen] = useState<Chosen[]>([]);
    const addresses = chosen.filter(({ choice }) => choice === 'address').length;

    // `endsLapsed`: the plans (ids) the person has read end: the line shown, or the plans the
    // server named when it asked first.
    async function run(
        demote: boolean,
        endsLapsed: string[] = planShown?.ids ?? [],
        carried?: KeptRemoval,
        decided: Chosen[] = chosen,
    ) {
        // Whether an earlier key change was running and had to be finished: its step shows then.
        let finished = false;
        setPhase({ kind: 'running', step: demote ? 'demote' : 'hold', demote, finished });
        try {
            const outcome = await removeMember(familyContext(userId), groupId, {
                confirmed,
                first: who,
                family,
                demoteFirst: demote,
                endsLapsed,
                ...(decided.length ? { addLinks: answersOf(decided) } : {}),
                carried,
                onStep: (step) => {
                    if (step === 'finish') finished = true;
                    setPhase({ kind: 'running', step, demote, finished });
                },
            });
            if (outcome.status === 'ends-lapsed') {
                setPhase({
                    kind: 'confirm-plan',
                    line: lapsedEndsWords(family, outcome.plans, { you: false, name: who }),
                    ids: outcome.plans.map((plan) => plan.id),
                    carried: outcome.carried,
                });
                return;
            }
            // Once they are out, what the removal didn't say by itself: a new address is made once the
            // folder has its new keys, which this device has read by then.
            let settled: Settled | undefined;
            if (decided.length && ['removed', 'changed'].includes(outcome.status)) {
                if (decided.some(({ choice }) => choice === 'address'))
                    setPhase({ kind: 'running', step: 'links', demote, finished });
                await afterMembershipChange(queryClient, userId).catch(() => {});
                settled = await settleChosen(decided);
            }
            cue(outcome.status === 'removed' ? 'success' : 'error');
            setPhase({ kind: 'done', outcome, demoted: demote, finished, links: settled });
        } catch (cause) {
            cue('error');
            setPhase({ kind: 'error', message: errorCopy(cause, { family, person: who }) });
        } finally {
            void afterMembershipChange(queryClient, userId);
            void queryClient.invalidateQueries({ queryKey: familyLinksKey });
        }
    }

    if (phase.kind === 'confirm')
        return (
            <AlertDialog open onOpenChange={(open) => !open && onClose()}>
                <AlertDialogContent
                    className={
                        links.theirs.length
                            ? 'max-h-[92svh] overflow-y-auto sm:max-w-[480px]'
                            : undefined
                    }
                >
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            Remove {who} from {family}?
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {who} loses the family folders straight away.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    {planLine && (
                        <p className="text-sm" data-remove-plan-ends>
                            {planLine}
                        </p>
                    )}
                    <RemovalLinks who={who} choices={links} error={lacks && links.missing} />
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            disabled={links.waits}
                            onClick={() => {
                                setLacks(links.missing);
                                if (links.missing) return;
                                setChosen(links.chosen);
                                void run(false, undefined, undefined, links.chosen);
                            }}
                        >
                            Remove from family
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        );

    if (phase.kind === 'confirm-plan')
        return (
            <AlertDialog open onOpenChange={(open) => !open && onClose()}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Remove {who} and end the plan?</AlertDialogTitle>
                        <AlertDialogDescription data-remove-plan-ends>
                            {phase.line}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            onClick={() => void run(phase.carried.demote, phase.ids, phase.carried)}
                        >
                            Remove and end the plan
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        );

    const steps = STEPS.filter((entry) => {
        if (phase.kind !== 'running' && phase.kind !== 'done')
            return !['demote', 'finish', 'links'].includes(entry.step);
        if (entry.step === 'demote') return phase.kind === 'running' ? phase.demote : phase.demoted;
        if (entry.step === 'finish') return phase.finished;
        if (entry.step === 'links') return addresses > 0;
        return true;
    });
    const at = phase.kind === 'running' ? steps.findIndex((s) => s.step === phase.step) : -1;
    const removed = phase.kind === 'done' && phase.outcome.status === 'removed';
    const unmade =
        phase.kind === 'done' && phase.links?.failed.some(({ choice }) => choice === 'address');
    return (
        <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
            <DialogContent className="sm:max-w-[480px]" data-removal={phase.kind}>
                <DialogHeader>
                    <DialogTitle>Remove {who}</DialogTitle>
                    {(busy || removed) && (
                        <DialogDescription>
                            {who} loses the family folders straight away.
                        </DialogDescription>
                    )}
                </DialogHeader>
                <ol className="flex flex-col gap-2 text-[15px]" aria-label="Progress">
                    {steps.map((entry, index) => {
                        const finished =
                            (removed && !(entry.step === 'links' && unmade)) ||
                            (at >= 0 && index < at);
                        const current = index === at;
                        return (
                            <li
                                key={entry.step}
                                data-step={entry.step}
                                data-state={finished ? 'done' : current ? 'current' : 'waiting'}
                                className="flex items-center gap-2"
                            >
                                <span className="flex size-5 items-center justify-center">
                                    {finished ? (
                                        <CheckIcon className="size-4 text-primary" aria-hidden />
                                    ) : current ? (
                                        <Spinner className="size-4 text-muted-foreground" />
                                    ) : (
                                        <span className="size-1.5 rounded-full bg-muted-foreground/40" />
                                    )}
                                </span>
                                <span
                                    className={current || finished ? '' : 'text-muted-foreground'}
                                >
                                    {entry.label(who, addresses)}
                                </span>
                            </li>
                        );
                    })}
                </ol>
                {phase.kind === 'done' && (
                    <Outcome
                        outcome={phase.outcome}
                        who={who}
                        family={family}
                        targetId={member.userId}
                        names={names}
                        onDemote={() => void run(true)}
                    />
                )}
                {phase.kind === 'done' && phase.links && (
                    <SettledLinks {...phase.links} chosen={chosen} />
                )}
                {phase.kind === 'error' && (
                    <p role="alert" className="text-sm text-destructive">
                        {phase.message}
                    </p>
                )}
                <DialogFooter>
                    {phase.kind === 'error' && (
                        <Button
                            variant="outline"
                            onClick={() => {
                                // Part of it may have been done: confirmed again, over the family as it is now.
                                setConfirmed(entryNow() ?? confirmed);
                                setPhase({ kind: 'confirm' });
                            }}
                        >
                            Try again
                        </Button>
                    )}
                    <Button
                        variant={removed ? 'default' : 'outline'}
                        disabled={busy}
                        onClick={onClose}
                    >
                        {busy ? (
                            <>
                                <Spinner className="size-4" />
                                Remove
                            </>
                        ) : removed ? (
                            'Done'
                        ) : (
                            'Close'
                        )}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function Outcome({
    outcome,
    who,
    family,
    targetId,
    names,
    onDemote,
}: {
    outcome: RemovalOutcome;
    who: string;
    family: string;
    targetId: string;
    names: Record<string, string>;
    onDemote: () => void;
}) {
    switch (outcome.status) {
        case 'removed':
            return (
                <p className="text-sm" data-outcome="removed">
                    {removedWords(who, family)}
                </p>
            );
        case 'held': {
            const by = outcome.heldBy;
            // Named only as route 3 names them; nobody is blamed on a guess.
            const holder = by && by !== targetId ? (names[by] ?? null) : null;
            if (by !== targetId || !outcome.targetManages)
                return (
                    <p className="text-sm" data-outcome="held">
                        {heldWords(who, family, holder)}
                    </p>
                );
            return (
                <div className="flex flex-col gap-3 text-sm" data-outcome="held">
                    <p>
                        {who} also manages {family} and paused your changes. Stop them managing it
                        first; then HushOS removes them.
                    </p>
                    <div>
                        <Button variant="destructive-outline" onClick={onDemote}>
                            Stop managing, then remove
                        </Button>
                    </div>
                </div>
            );
        }
        case 'changed':
            return (
                <p className="text-sm" data-outcome="changed">
                    {who} isn’t in {family} any more.
                </p>
            );
        case 'moved':
            return (
                <p className="text-sm" data-outcome="moved">
                    {family} changed while you were working on it. Try again.
                </p>
            );
        case 'pending':
            return (
                <p className="text-sm" data-outcome="pending">
                    {outcome.message}
                </p>
            );
        case 'wiped':
            return (
                <p className="text-sm" data-outcome="wiped">
                    You’re not in {family} any more.
                </p>
            );
        case 'failed':
            return (
                <p role="alert" className="text-sm text-destructive" data-outcome="failed">
                    {outcome.message}
                </p>
            );
        case 'ends-lapsed':
            // Asked in its own step (confirm-plan), never shown as an outcome.
            return null;
    }
}
