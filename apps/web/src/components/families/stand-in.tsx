import type { GroupView } from '@hushos/crypto';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { stageFailure } from '@/components/families/members';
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
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { toast } from '@/components/ui/toast';
import {
    afterFamilyChange,
    familyContext,
    firstName,
    type FamilyMember,
} from '@/lib/families/families';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { changeStandIn, type StandInChange } from '@/lib/families/stand-in';
import { errorCopy } from '@/lib/groups/copy';
import { cue } from '@/lib/platform/sounds';

/*
 * Naming a family's stand-in from a member's row (docs/groups-design.md 3.7): asked once, since everybody
 * in the family sees it and they could take over; ending it takes nothing from anybody, so it just goes.
 */
export function useStandIn({
    userId,
    groupId,
    family,
    members,
    names,
    view,
    manager,
    onBusy,
}: {
    userId: string;
    groupId: string;
    family: string;
    members: readonly FamilyMember[];
    names: Record<string, string>;
    view: GroupView | null;
    manager: boolean;
    onBusy: (busy: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const { data: offered } = useQuery({
        ...capabilitiesQueryOptions,
        select: (can) => can.identityV3 === true,
    });
    const [asking, setAsking] = useState<{ member: FamilyMember; replaces: string | null } | null>(
        null,
    );
    const knownAs = (id: string) => {
        const member = members.find((at) => at.userId === id);
        return member ? firstName(member.name) : names[id];
    };
    const nameOf = (id: string) => knownAs(id) ?? 'Someone';
    const named = view?.policies.standIn ?? null;
    // A list newer than the names read: the question can't say yet whom it replaces.
    const sayable = named === null || knownAs(named) !== undefined;
    const open = manager && view !== null && !view.unknownPolicies;
    const holds = (member: FamilyMember) =>
        view?.members.some(
            (entry) =>
                entry.userId === member.userId &&
                entry.status === 'active' &&
                !entry.roles.includes('members'),
        ) === true;

    async function change(to: StandInChange) {
        const who = nameOf(to.userId);
        onBusy(true);
        try {
            const staged = await changeStandIn(familyContext(userId), groupId, to, nameOf);
            const failed = stageFailure(staged, { family, person: who, names });
            if (failed) throw new Error(failed);
            cue('success');
            toast.add({
                type: 'success',
                title:
                    to.kind === 'name'
                        ? `${who} is the stand-in`
                        : `${who} is no longer the stand-in`,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t change that',
                description: errorCopy(cause, { family, person: who, names }),
            });
        } finally {
            onBusy(false);
            void afterFamilyChange(queryClient, userId);
        }
    }

    return {
        /* What `member`'s menu offers. Ending it is offered whatever the server takes now. */
        offers: (member: FamilyMember): 'name' | 'stop' | null =>
            !open
                ? null
                : named === member.userId
                  ? 'stop'
                  : offered === true && sayable && holds(member)
                    ? 'name'
                    : null,
        ask: (member: FamilyMember) => setAsking({ member, replaces: named }),
        stop: (member: FamilyMember) => void change({ kind: 'stop', userId: member.userId }),
        question: asking && {
            who: nameOf(asking.member.userId),
            replaces: asking.replaces && nameOf(asking.replaces),
            close: () => setAsking(null),
            confirm: () => {
                setAsking(null);
                void change({
                    kind: 'name',
                    userId: asking.member.userId,
                    replaces: asking.replaces,
                });
            },
        },
    };
}
type StandIn = ReturnType<typeof useStandIn>;

export function StandInItem({
    standIn,
    member,
    checking,
}: {
    standIn: StandIn;
    member: FamilyMember;
    checking: boolean;
}) {
    const offer = standIn.offers(member);
    if (!offer) return null;
    return (
        <DropdownMenuItem
            disabled={checking}
            onClick={() => (offer === 'name' ? standIn.ask(member) : standIn.stop(member))}
        >
            {offer === 'name' ? 'Make them the stand-in' : 'Remove as stand-in'}
        </DropdownMenuItem>
    );
}

export function StandInQuestion({
    standIn,
    family,
    checking,
}: {
    standIn: StandIn;
    family: string;
    /* Opened before a newer member list turned up: confirming waits until it is checked. */
    checking: boolean;
}) {
    const { question } = standIn;
    return (
        <AlertDialog open={question !== null} onOpenChange={(open) => !open && question?.close()}>
            <AlertDialogContent>
                {question && (
                    <>
                        <AlertDialogHeader>
                            <AlertDialogTitle>Make {question.who} the stand-in?</AlertDialogTitle>
                            <AlertDialogDescription>
                                {question.who} can ask to take over. If nobody who manages {family}{' '}
                                opens HushOS in the 30 days after that, {question.who} can manage
                                it. Everyone in the family sees this.
                                {question.replaces &&
                                    ` ${question.who} replaces ${question.replaces}.`}
                            </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <Button disabled={checking} onClick={question.confirm}>
                                Make stand-in
                            </Button>
                        </AlertDialogFooter>
                    </>
                )}
            </AlertDialogContent>
        </AlertDialog>
    );
}
