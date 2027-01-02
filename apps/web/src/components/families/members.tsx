import type { GroupRole, GroupView } from '@hushos/crypto';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckIcon, EllipsisIcon, MailIcon } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { ContactFlowDialog, type FlowStart } from '@/components/drive/sharing/contact-flow';
import { RowMenuButton } from '@/components/drive/file-list';
import { PendingLabel } from '@/components/shared/motion';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { SettingsGroup } from '@/components/account/settings';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/components/ui/toast';
import { guardRevision, settingsQueryOptions, type Pin } from '@/lib/trust/contacts';
import { formatDay } from '@/lib/drive/drive';
import {
    afterFamilyChange,
    afterMembershipChange,
    familiesQueryOptions,
    familyContext,
    familyKeys,
    firstName,
    pendingQueryOptions,
    rolesLine,
    withRole,
    type FamilyMember,
    type Invitation,
    type PendingPerson,
} from '@/lib/families/families';
import { readTakeoverAgain } from '@/lib/families/here';
import { useOwnKeys } from '@/lib/families/own-keys';
import { OwnTakeoverQuestion, TakeOverWhen, useOwnTakeover } from '@/components/families/take-over';
import { removeBlocker } from '@/lib/families/family-leave';
import {
    continueChecked,
    continueMembers,
    invitedRolesFor,
    letInWithoutWords,
    memberStandings,
    type MemberStanding,
} from '@/lib/families/family-trust';
import { GroupApiError, groupsApi, type GroupDetail } from '@/lib/groups/api';
import { errorCopy, leftDueCopy, namesInWords, outcomeCopy } from '@/lib/groups/copy';
import {
    dropKeptAdmission,
    stageChange,
    type OutboxEntry,
    type StageOutcome,
} from '@/lib/groups/outbox';
import { fetchIdentities } from '@/lib/groups/sync';
import { cue } from '@/lib/platform/sounds';
import { SeatHelp, SeatNote } from './family-billing';
import { FamilyCheckDialog, type FamilyMemberRef } from './family-check';
import { activeEntry, type FamilyEntry } from '@/lib/groups/kept-removals';
import { RemoveDialog } from './remove-dialog';
import { StandInItem, StandInQuestion, useStandIn } from './stand-in';

/*
 * The family page's three lists (docs/optional-verification.md 6.8, 6.9): who
 * waits to join (for managers, each with Let them in, one click, no words),
 * the members (route 3's names with their address beside them, roles in
 * words, and Verified at the right for someone this person checked), and
 * open invitations. Rows are at least 56px with 36px marks. Anyone's row menu
 * offers Check it's Sam, and says Not verified there: checking is optional, so
 * a row nobody checked says nothing. A manager's menu also changes roles and,
 * last, removes them. No role waits for a check (the manager rule was dropped
 * 2026-12-01, 3.6).
 */

/* A list on the family page, in the page's one section pattern (SettingsGroup); `footer` ends it. */
function Section({
    title,
    status,
    footer,
    children,
}: {
    title: string;
    /* Beside the title: how many wait. */
    status?: ReactNode;
    footer?: ReactNode;
    children: ReactNode;
}) {
    return (
        <SettingsGroup title={title} status={status}>
            <ul className="flex flex-col">{children}</ul>
            {footer}
        </SettingsGroup>
    );
}

/*
 * At least 56px, growing with what wraps: a long address truncates on its own
 * line, so it never hides the roles, which sit as small badges beside the
 * name (wrapping under it on a phone), or a note on a line of its own. What
 * sits at the right wraps under the name when the row runs out of room. Rows
 * are told apart by their spacing, never a rule between them.
 */
function Row({
    name,
    you = false,
    seed,
    line,
    badges,
    note,
    data,
    mark,
    below,
    wrap = false,
    children,
}: {
    /* The person's name alone: it is what their initials are drawn from. */
    name: string;
    /* The row is the viewer's own: "(you)" beside the name, never part of it. */
    you?: boolean;
    seed: string;
    line: string;
    badges?: ReactNode;
    /* Said whole on a line of its own, below the address, so truncating that never hides it. */
    note?: ReactNode;
    data?: Record<string, string>;
    /* In place of the person's initials: an invitation is an address, not yet anyone. */
    mark?: ReactNode;
    /* A block under the row: a refusal and what can be done about it. */
    below?: ReactNode;
    /* What sits at the right goes under the name when the row runs out of room (its buttons). */
    wrap?: boolean;
    children?: ReactNode;
}) {
    return (
        <li {...data} className="flex flex-col gap-2 py-2">
            <div
                className={`flex min-h-10 items-center gap-x-3 gap-y-2 ${wrap ? 'flex-wrap' : ''}`}
            >
                <span
                    className={`flex min-w-0 items-center gap-3 ${wrap ? 'flex-[1_1_14rem]' : 'flex-1'}`}
                >
                    {mark ?? <PersonAvatar name={name} seed={seed} />}
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="min-w-0 truncate text-[15px] font-medium">
                                {name}
                                {you && (
                                    <span className="font-normal text-muted-foreground">
                                        {' '}
                                        (you)
                                    </span>
                                )}
                            </span>
                            {badges}
                        </span>
                        <span className="truncate text-[13px] text-muted-foreground">{line}</span>
                        {note && (
                            <span className="text-[13px] text-pretty text-muted-foreground">
                                {note}
                            </span>
                        )}
                    </span>
                </span>
                {children && (
                    <span className="ml-auto flex shrink-0 items-center gap-2">{children}</span>
                )}
            </div>
            {below}
        </li>
    );
}

/*
 * A member's role in words, as a small badge: "Organizer", "Manages the family", or nothing; and
 * "Stand-in" for whom the member list names as that.
 */
function RoleBadges({ roles, standIn }: { roles: readonly string[]; standIn: boolean }) {
    const role = roles.includes('billing') || roles.includes('members');
    if (!role && !standIn) return null;
    return (
        <span className="flex flex-wrap gap-1" data-roles>
            {role && <Badge variant="secondary">{rolesLine(roles)}</Badge>}
            {standIn && <Badge variant="secondary">Stand-in</Badge>}
        </span>
    );
}

/*
 * What the row says of the check, muted 13px text, never a badge (6.1): "Verified" with its
 * tick, or that this device couldn't read who was checked. Someone not verified has nothing
 * here: that is the row menu's to say, beside Check it's Sam.
 */
function CheckedLabel({
    standing,
    unread,
}: {
    standing: MemberStanding | undefined;
    unread: boolean;
}) {
    const verified = standing === 'verified';
    if (!verified && !unread) return null;
    return (
        <span
            className="inline-flex shrink-0 items-center gap-1 text-[13px] text-muted-foreground"
            data-checked={verified ? 'verified' : 'unread'}
        >
            {verified && <CheckIcon className="size-3.5" aria-hidden="true" />}
            {verified ? 'Verified' : 'Couldn’t check'}
        </span>
    );
}

/*
 * Who this person has checked in the family, as this device judges it (3.8),
 * read again whenever the member list, the settings or the guard move.
 */
export function useMemberStandings(userId: string, groupId: string, view: GroupView | null) {
    const settings = useQuery(settingsQueryOptions(userId));
    return useQuery({
        queryKey: [
            ...familyKeys.family(userId, groupId),
            'standings',
            view?.rosterDigest ?? '',
            settings.dataUpdatedAt,
            guardRevision(),
        ],
        queryFn: () =>
            memberStandings(userId, view!, () => fetchIdentities(familyContext(userId), groupId)),
        enabled: view !== null,
        staleTime: Infinity,
        retry: false,
    });
}

/* A `seats` refusal's reason and, when the bank wants a confirmation, where. */
function seatOf(data: unknown) {
    const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
    return {
        reason: typeof body.reason === 'string' ? body.reason : 'full',
        url: typeof body.url === 'string' ? body.url : null,
    };
}

/*
 * Whose Let them in a "waiting to join" notification opens (6.8): the person
 * it names, or for `next` whoever has waited longest (route 16 lists them
 * oldest first) and can be let in now. Nobody when the one named is not
 * waiting any more (another manager let them in): the page shows as it is.
 */
export function letInTarget(pending: readonly PendingPerson[], opening: string | undefined) {
    if (!opening) return null;
    if (opening === 'next') return pending.find((person) => !person.inFamily)?.userId ?? null;
    return pending.find((person) => person.userId.toLowerCase() === opening)?.userId ?? null;
}

/*
 * Whether a "waiting to join" notification's deep link is about family `groupId`, the one the
 * account is in: one naming another family (an older family's event) opens nothing here. Links
 * from before they named the family are taken as this one's.
 */
export function notificationIsFor(groupId: string, letInGroup: string | undefined) {
    return letInGroup === undefined || letInGroup.toLowerCase() === groupId.toLowerCase();
}

/* How long after a read of who waits that got no answer a notification's ask reads again. */
const ASK_AGAIN_MS = 10_000;

/* "Waiting to join": accepted, not let in. */
export function PendingList({
    userId,
    groupId,
    family,
    pending,
    names,
    blocked = null,
    waitingForPlan = false,
    opening,
    onOpened,
    onChoosePlan,
}: {
    userId: string;
    groupId: string;
    family: string;
    pending: PendingPerson[];
    names: Record<string, string>;
    /* Why nobody can be let in right now (a departure to finish first). */
    blocked?: string | null;
    /* No live plan where plans are sold: admission would be refused, so it isn't offered. */
    waitingForPlan?: boolean;
    /* From a notification: whose Let them in to open (an account id, or `next`). */
    opening?: string;
    /* Called once `opening` was acted on, opened or not. */
    onOpened?: () => void;
    /* Choose a plan, from a refusal for want of one: where the plans are. */
    onChoosePlan?: () => void;
}) {
    const queryClient = useQueryClient();
    const target = letInTarget(pending, opening);
    // Nobody of that id in the list held here: route 16 is asked again before that is believed
    // (the list may be from before they accepted).
    const [refetched, setRefetched] = useState<string | null>(null);
    // One that gets no answer says nothing about who waits: asked again in a while, the ask kept.
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!opening || target !== null || refetched === opening) return;
        let live = true;
        let again: ReturnType<typeof setTimeout> | undefined;
        void queryClient.fetchQuery({ ...pendingQueryOptions(userId, groupId), staleTime: 0 }).then(
            () => live && setRefetched(opening),
            () => {
                if (live) again = setTimeout(() => setAttempt((n) => n + 1), ASK_AGAIN_MS);
            },
        );
        return () => {
            live = false;
            clearTimeout(again);
        };
    }, [opening, target, refetched, attempt, queryClient, userId, groupId]);
    // Settled once the row has opened its dialog (it can be let in now), or nobody of that id
    // waits on the list just read: then the notification's ask is forgotten. A family still
    // waiting for a plan (or whose plan is still loading) keeps it until Let them in can be offered.
    const settled =
        opening !== undefined && (target === null ? refetched === opening : !waitingForPlan);
    useEffect(() => {
        if (settled) onOpened?.();
        // Once per notification: the ask is read on the render that settles it.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [settled]);
    if (pending.length === 0) return null;
    return (
        <Section
            title="Waiting to join"
            status={
                <Badge variant="secondary" data-waiting-count className="tabular-nums">
                    {pending.length}
                </Badge>
            }
        >
            {pending.map((person) => (
                <PendingRow
                    key={person.userId}
                    userId={userId}
                    groupId={groupId}
                    family={family}
                    person={person}
                    names={names}
                    blocked={blocked}
                    waitingForPlan={waitingForPlan}
                    openAtFirst={target === person.userId}
                    onChoosePlan={onChoosePlan}
                />
            ))}
        </Section>
    );
}

/*
 * One person waiting (6.8): Let them in, the screen's blue button, opens the
 * Let them in dialog, which says plainly what will happen ("Sam will manage
 * the family" when the invitation asked for it and its signed statement holds
 * here); Not now; and in the row's menu, Check it's Sam first (their twelve
 * words, 6.6, which the entry is then built from). Letting someone in pins
 * them as first seen when this account has no pin of them, and applies the
 * roles their invitation's statement gives in the same admission (3.2). A
 * change of their account met on the way is the changed-account notice, and
 * the admission runs once that is settled.
 */
function PendingRow({
    userId,
    groupId,
    family,
    person,
    names,
    blocked,
    waitingForPlan,
    openAtFirst = false,
    onChoosePlan = () => {},
}: {
    userId: string;
    groupId: string;
    family: string;
    person: PendingPerson;
    names: Record<string, string>;
    blocked: string | null;
    waitingForPlan: boolean;
    /* A notification asked for this person's Let them in: it opens with the row. */
    openAtFirst?: boolean;
    onChoosePlan?: () => void;
}) {
    const queryClient = useQueryClient();
    const ctx = familyContext(userId);
    const first = firstName(person.name);
    const [busy, setBusy] = useState<'send' | 'decline' | null>(null);
    const [error, setError] = useState('');
    const [seat, setSeat] = useState<{ reason: string; url: string | null } | null>(null);
    // A kept admission made before their account changed: dropped only on this person's say.
    const [keptOther, setKeptOther] = useState<OutboxEntry | null>(null);
    const [flow, setFlow] = useState<{ start: FlowStart; after?: 'let-in' } | null>(null);
    const [confirmingDecline, setConfirmingDecline] = useState(false);
    const offered = !person.inFamily && !waitingForPlan;
    const [asking, setAsking] = useState(false);
    /* Each opening of the dialog asks for itself: nothing an earlier one was told is shown or sent. */
    const [opening, setOpening] = useState(0);
    function ask() {
        setAsking(true);
        setOpening((n) => n + 1);
    }
    // A notification asked for this person: the dialog opens once Let them in can be offered,
    // once (set while rendering, as React adjusts state to a prop that changed).
    const [askedFor, setAskedFor] = useState(false);
    if (openAtFirst && offered && !askedFor) {
        setAskedFor(true);
        ask();
    }
    // What their invitation gives, as this device checks it: said in the dialog before Let them in,
    // on the member list as it is for this opening, since whoever asked for it may manage no more.
    // An admission kept from before may land in that check: they are in, and the row goes.
    const invited = useQuery({
        queryKey: [
            ...familyKeys.pending(userId, groupId),
            'invited',
            person.userId,
            person.invitation?.id ?? null,
            opening,
        ],
        queryFn: async () => {
            const given = await invitedRolesFor(ctx, groupId, person);
            const waiting = await queryClient.fetchQuery({
                ...pendingQueryOptions(userId, groupId),
                staleTime: 0,
                networkMode: 'always',
            });
            if (!waiting.some((at) => at.userId === person.userId))
                void afterMembershipChange(queryClient, userId);
            return given;
        },
        enabled: asking,
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
        // Offline it fails, and says so with Try again, rather than wait without a word.
        networkMode: 'always',
    });
    const roles =
        useQuery(familiesQueryOptions(userId)).data?.find((at) => at.id === groupId)?.roles ?? [];
    // The roles the dialog said they get, kept from the press for the admission (and for one that
    // waits on a changed account's notice): a staged admission giving others is never sent.
    const [shown, setShown] = useState<GroupRole[]>([]);

    async function letThemIn(expectRoles: readonly GroupRole[] = shown) {
        setBusy('send');
        setError('');
        setSeat(null);
        try {
            for (let attempt = 0; attempt < 3; attempt++) {
                const fresh = (
                    await queryClient.fetchQuery({
                        ...pendingQueryOptions(userId, groupId),
                        staleTime: 0,
                    })
                ).find((at) => at.userId === person.userId);
                if (!fresh?.identity) {
                    // Let in meanwhile (another manager, or a send this device never heard back from).
                    if (attempt > 0) return landed();
                    throw new Error(`${first} isn’t waiting to join any more.`);
                }
                const result = await letInWithoutWords(queryClient, userId, ctx, groupId, {
                    userId: person.userId,
                    email: person.email,
                    identity: fresh.identity,
                    invitation: fresh.invitation,
                    expectRoles,
                });
                if (result.outcome === 'changed') {
                    // 6.7 takes the row's place; the admission runs once it is settled.
                    setFlow({ start: { kind: 'changed', change: result.change }, after: 'let-in' });
                    return;
                }
                const { staged } = result;
                if (staged.status === 'roles-changed') {
                    throw new Error(`${first}’s invitation changed. Open Let them in again.`);
                }
                if (staged.status === 'kept-other-keys') {
                    setKeptOther(staged.entry);
                    return;
                }
                if (staged.status === 'not-synced' && staged.sync.status === 'fork')
                    throw new Error(
                        `${family} looks different on this device, so nobody can be let in yet.`,
                    );
                if (staged.status !== 'sent')
                    throw new Error(`Couldn’t check ${family}. Try again.`);
                const outcome = staged.outcome;
                void afterMembershipChange(queryClient, userId);
                switch (outcome.status) {
                    case 'landed':
                        return landed();
                    case 'stale':
                        // Dropped and synced by the outbox: signed again over the new head.
                        continue;
                    case 'pending':
                        toast.add({
                            type: 'info',
                            title: 'Saved on this device',
                            description: 'HushOS sends this when it can.',
                        });
                        return;
                    case 'membership-moved':
                        cue('error');
                        setError(
                            outcome.code === 'left-due'
                                ? leftDueCopy(outcome.data, { names })
                                : (outcomeCopy(outcome, { family, person: first, names }) ?? ''),
                        );
                        return;
                    default:
                        cue('error');
                        if (outcome.status === 'refused' && outcome.code === 'seats')
                            setSeat(seatOf(outcome.data));
                        setError(outcomeCopy(outcome, { family, person: first, names }) ?? '');
                        return;
                }
            }
            throw new Error(`${family} keeps changing. Try again in a moment.`);
        } catch (cause) {
            cue('error');
            if (cause instanceof GroupApiError && cause.code === 'seats')
                setSeat(seatOf(cause.data));
            setError(errorCopy(cause, { family, person: first, names }));
        } finally {
            setBusy(null);
        }
    }

    function landed() {
        cue('success');
        toast.add({
            type: 'success',
            title: `${first} is in ${family}`,
        });
    }

    /* The kept admission with the old keys goes; they are still waiting, so it never landed. */
    async function dropAndLetIn() {
        if (!keptOther) return;
        setBusy('send');
        setError('');
        try {
            const fresh = (
                await queryClient.fetchQuery({
                    ...pendingQueryOptions(userId, groupId),
                    staleTime: 0,
                })
            ).find((at) => at.userId === person.userId);
            if (!fresh) throw new Error(`${first} isn’t waiting to join any more.`);
            await dropKeptAdmission(ctx, keptOther);
            setKeptOther(null);
        } catch (cause) {
            cue('error');
            setError(errorCopy(cause, { family, person: first, names }));
            setBusy(null);
            return;
        }
        setBusy(null);
        await letThemIn();
    }

    async function notNow() {
        setBusy('decline');
        setError('');
        try {
            await groupsApi.decline(groupId, person.userId);
            cue('close');
            toast.add({
                type: 'success',
                title: `${first} won’t join ${family}`,
            });
            void queryClient.invalidateQueries({ queryKey: familyKeys.pending(userId, groupId) });
        } catch (cause) {
            cue('error');
            setError(errorCopy(cause, { family, person: first }));
        } finally {
            setBusy(null);
        }
    }

    const gives = invited.isSuccess && !invited.isFetching ? invited.data : null;
    const willManage = gives?.roles.includes('members');
    return (
        <>
            <Row
                name={person.name}
                seed={person.userId}
                data={{ 'data-pending': person.email }}
                line={person.email}
                wrap
                below={
                    (error || seat || keptOther || (offered && !blocked)) && (
                        <div className="flex flex-col gap-2 pl-12 empty:hidden">
                            {offered && !blocked && !error && !seat && (
                                <SeatNote userId={userId} groupId={groupId} first={first} />
                            )}
                            {keptOther && (
                                <div
                                    role="alert"
                                    className="flex flex-col items-start gap-2 rounded-xl bg-warning-soft px-3.5 py-3 text-sm text-foreground"
                                >
                                    <p>
                                        An earlier Let them in for {first} wasn’t sent, and {first}
                                        ’s account has changed since. Drop it and start again.
                                    </p>
                                    <Button
                                        variant="outline"
                                        disabled={busy !== null}
                                        onClick={() => void dropAndLetIn()}
                                    >
                                        Drop it and let them in
                                    </Button>
                                </div>
                            )}
                            {error && (
                                <p role="alert" className="text-[13px] text-destructive">
                                    {error}
                                </p>
                            )}
                            {seat && (
                                <SeatHelp
                                    userId={userId}
                                    groupId={groupId}
                                    roles={roles}
                                    reason={seat.reason}
                                    url={seat.url}
                                    onChoosePlan={onChoosePlan}
                                />
                            )}
                        </div>
                    )
                }
            >
                {person.inFamily ? (
                    // One family per account: they joined or made another since accepting. That
                    // family is never named here.
                    <span className="text-[13px] text-muted-foreground" data-in-family>
                        Already in a family
                    </span>
                ) : waitingForPlan ? (
                    <span className="text-[13px] text-muted-foreground" data-waits-for-plan>
                        Can join once there’s a plan
                    </span>
                ) : (
                    <>
                        <Button
                            variant="outline"
                            disabled={busy !== null}
                            onClick={() => setConfirmingDecline(true)}
                        >
                            <PendingLabel
                                pending={busy === 'decline'}
                                idle="Not now"
                                busy="Turning down"
                            />
                        </Button>
                        <Button
                            // A departure to finish first: the server would refuse the admission.
                            disabled={busy !== null || Boolean(blocked) || Boolean(keptOther)}
                            title={blocked ?? undefined}
                            onClick={ask}
                        >
                            <PendingLabel
                                pending={busy === 'send'}
                                idle="Let them in"
                                busy="Letting them in"
                            />
                        </Button>
                        <span className="-mr-2 sm:-mr-3">
                            <DropdownMenu>
                                <DropdownMenuTrigger
                                    render={
                                        <RowMenuButton
                                            aria-label={`More for ${person.name}`}
                                            disabled={busy !== null}
                                        />
                                    }
                                >
                                    <EllipsisIcon className="size-5" aria-hidden="true" />
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="w-60">
                                    <DropdownMenuItem
                                        onClick={() =>
                                            setFlow({
                                                start: {
                                                    kind: 'check',
                                                    person: {
                                                        email: person.email,
                                                        name: person.name,
                                                    },
                                                },
                                            })
                                        }
                                    >
                                        Check it’s {first} first
                                    </DropdownMenuItem>
                                </DropdownMenuContent>
                            </DropdownMenu>
                        </span>
                    </>
                )}
            </Row>
            <ContactFlowDialog
                userId={userId}
                start={flow?.start ?? null}
                onOpenChange={(open) => !open && setFlow(null)}
                onResolved={() => {
                    // A change settled (Continue, or a check): the admission that met it runs now.
                    if (flow?.after === 'let-in') void letThemIn();
                }}
            />
            <AlertDialog open={asking} onOpenChange={setAsking}>
                <AlertDialogContent data-let-in={person.email}>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Let {first} in?</AlertDialogTitle>
                        <AlertDialogDescription>
                            {person.name} ({person.email}) joins {family} and gets the family
                            folders.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    {willManage && (
                        <p className="text-sm" data-will-manage>
                            {first} will manage the family.
                        </p>
                    )}
                    {gives?.withoutManaging && (
                        <p className="text-sm" data-without-managing>
                            {first} joins without managing {family}.
                        </p>
                    )}
                    {blocked && (
                        <p role="alert" className="text-[13px] text-destructive">
                            {blocked}
                        </p>
                    )}
                    {invited.isError && !invited.isFetching && (
                        <div className="flex items-center gap-3" data-invitation-unchecked>
                            <p role="alert" className="text-[13px] text-muted-foreground">
                                HushOS couldn’t check this invitation right now.
                            </p>
                            <Button variant="outline" onClick={() => void invited.refetch()}>
                                Try again
                            </Button>
                        </div>
                    )}
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <Button
                            // Only once this device has checked what the invitation gives: what it
                            // says is what is sent.
                            disabled={
                                busy !== null ||
                                Boolean(blocked) ||
                                Boolean(keptOther) ||
                                !invited.isSuccess ||
                                invited.isFetching
                            }
                            onClick={() => {
                                const roles = invited.data?.roles ?? [];
                                setShown(roles);
                                setAsking(false);
                                void letThemIn(roles);
                            }}
                        >
                            Let them in
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            <AlertDialog open={confirmingDecline} onOpenChange={setConfirmingDecline}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Turn {first} down?</AlertDialogTitle>
                        <AlertDialogDescription>
                            They’ll need a new invitation to join {family}.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            onClick={() => {
                                setConfirmingDecline(false);
                                void notNow();
                            }}
                        >
                            Turn down
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}

type RoleChange = {
    member: FamilyMember;
    kind: 'manage' | 'stop' | 'organizer';
};

/* Who a member is, for the checks: their name and address as route 3 gives them. */
const refOf = (member: FamilyMember): FamilyMemberRef => ({
    userId: member.userId,
    name: member.name,
    email: member.email ?? '',
});

/* The members, each with whether this person checked them, and role changes for managers. */
export function MemberList({
    userId,
    groupId,
    family,
    members,
    view,
    manager,
    names,
    needsCheck = [],
    checking = false,
    takeover,
    footer,
}: {
    userId: string;
    groupId: string;
    family: string;
    members: FamilyMember[];
    /* The stand-in's take-over that runs, as the server last said. */
    takeover?: GroupDetail['takeover'];
    /* What ends the list: the places taken. */
    footer?: ReactNode;
    view: GroupView | null;
    manager: boolean;
    names: Record<string, string>;
    /* Members whose account changed with no signed chain (route 3's fold-ins this device could not do). */
    needsCheck?: readonly string[];
    /*
     * A newer member list is being checked and `view` is the last one: a role change builds the
     * member's next roles from it, so it waits until the check lands.
     */
    checking?: boolean;
}) {
    const queryClient = useQueryClient();
    const [confirming, setConfirming] = useState<RoleChange | null>(null);
    const [removing, setRemoving] = useState<{
        member: FamilyMember;
        entry: FamilyEntry;
    } | null>(null);
    const [busy, setBusy] = useState(false);
    const [checkingWith, setCheckingWith] = useState<FamilyMember | null>(null);
    // Their own twelve words (6.10).
    const [words, setWords] = useState<FamilyMember | null>(null);
    const standings = useMemberStandings(userId, groupId, view);
    const settings = useQuery(settingsQueryOptions(userId));
    // Roles as the member list this device checked says, where it has one; else the server's.
    const rolesOf = (member: FamilyMember, at: GroupView | null = view): GroupRole[] =>
        (at?.members.find((entry) => entry.userId === member.userId)?.roles ??
            member.roles) as GroupRole[];
    const standIn = useStandIn({
        userId,
        groupId,
        family,
        members,
        names,
        view,
        manager,
        onBusy: setBusy,
    });
    const own = useOwnTakeover({ userId, groupId, family, view, takeover, onBusy: setBusy });
    // The organizer first, then everyone else in the order the server gives.
    const organizer = (member: FamilyMember) => (rolesOf(member).includes('billing') ? 0 : 1);
    const active = members
        .filter((member) => member.state === 'active')
        .sort((a, b) => organizer(a) - organizer(b));
    const me = active.find((member) => member.userId === userId);
    const myName = me ? firstName(me.name) : 'you';
    const iAmOrganizer = me ? rolesOf(me).includes('billing') : false;
    const theOrganizer = active.find(
        (member) => member.userId !== userId && rolesOf(member).includes('billing'),
    );
    // The family's only `billing` holder can't be removed (the server refuses it): someone else
    // must manage the plan first, so the menu says that instead of offering the removal.
    const withRoles = active.map((member) => ({ ...member, roles: rolesOf(member) }));
    const removeBlocked = (member: FamilyMember) =>
        removeBlocker(member.userId, firstName(member.name), withRoles);
    const entryOf = (id: string) => (view ? activeEntry(view, id) : undefined);
    const standingOf = (member: FamilyMember) => standings.data?.get(member.userId);
    const changed = (member: FamilyMember) =>
        needsCheck.includes(member.userId) || standingOf(member) === 'changed';
    // After a family check that matched over keys that changed since they joined, their own
    // twelve words are the way to check them (6.10).
    const checkedFamilyWith = (member: FamilyMember) => {
        const record = settings.data?.settings.familyChecks?.[groupId];
        return Boolean(record && 'with' in record && record.with === member.userId);
    };
    function check(member: FamilyMember) {
        if (changed(member) || (checkedFamilyWith(member) && standingOf(member) !== 'verified'))
            setWords(member);
        else setCheckingWith(member);
    }

    /*
     * Check it's Sam from the row menu (6.9), They match, for someone whose account changed:
     * they go back into the family folders as on the notice's Continue, over the keys just
     * checked, when they're the only one. With others whose accounts changed too, or if theirs
     * has changed again since, everyone waits for Continue.
     */
    async function backIn(member: FamilyMember, checked: Pin) {
        const alone =
            needsCheck.includes(member.userId) &&
            !active.some(
                (other) =>
                    other.userId !== member.userId &&
                    other.userId !== userId &&
                    needsCheck.includes(other.userId),
            );
        if (!alone) return void afterFamilyChange(queryClient, userId);
        const who = firstName(member.name);
        setBusy(true);
        try {
            const staged = await continueChecked(familyContext(userId), groupId, checked, names);
            if (!staged) return;
            const failed = stageFailure(staged, { family, person: who, names });
            if (failed) throw new Error(failed);
            cue('success');
            toast.add({
                type: 'success',
                title: !listAfter(staged)
                    ? UNCONFIRMED
                    : hasLeft(staged, member.userId)
                      ? `${who} left the family`
                      : `${who} has the family folders again`,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t do that',
                description: errorCopy(cause, { family, person: who, names }),
            });
        } finally {
            setBusy(false);
            void afterMembershipChange(queryClient, userId);
        }
    }

    /*
     * A stand-in's take-over ended by hand. This app ends it by itself as a manager opens it (here.ts), so
     * this is left where it got no answer, and only for whoever that would do it for (own-keys.ts).
     */
    const mayStop = useOwnKeys(userId, groupId, manager && takeover !== undefined) === 'held';
    async function stopTakeover(member: FamilyMember) {
        setBusy(true);
        try {
            const { stopped } = await groupsApi.stopTakeover(groupId);
            if (!stopped) return;
            cue('success');
            toast.add({
                type: 'success',
                title: `${firstName(member.name)}’s takeover was stopped`,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t stop that',
                description: errorCopy(cause, { family, person: firstName(member.name), names }),
            });
        } finally {
            setBusy(false);
            readTakeoverAgain(queryClient, userId, groupId);
        }
    }

    /* A role change, built on the member list this device checked. */
    async function apply(change: RoleChange, at: GroupView | null = view) {
        const ctx = familyContext(userId);
        const { member, kind } = change;
        const who = firstName(member.name);
        const ctxCopy = { family, person: who, names };
        setBusy(true);
        try {
            const roles = rolesOf(member, at);
            const next =
                kind === 'manage'
                    ? withRole(roles, 'members', true)
                    : kind === 'stop'
                      ? withRole(roles, 'members', false)
                      : withRole(roles, 'billing', true);
            const first = await stageChange(ctx, groupId, {
                kind: 'roles',
                userId: member.userId,
                roles: next,
            });
            const failed = stageFailure(first, ctxCopy);
            if (failed) throw new Error(failed);
            // Handing over: the new organizer holds billing first, then this account lets go of it.
            if (kind === 'organizer' && me) {
                const second = await stageChange(ctx, groupId, {
                    kind: 'roles',
                    userId,
                    roles: withRole(rolesOf(me, at), 'billing', false),
                });
                const stillMine = stageFailure(second, ctxCopy);
                if (stillMine)
                    throw new Error(
                        `${who} is an organizer now, and so are you still: ${stillMine}`,
                    );
            }
            cue('success');
            toast.add({
                type: 'success',
                title:
                    kind === 'manage'
                        ? `${who} can manage the family`
                        : kind === 'stop'
                          ? `${who} no longer manages the family`
                          : `${who} is the organizer`,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t change that',
                description: errorCopy(cause, ctxCopy),
            });
        } finally {
            setBusy(false);
            void afterFamilyChange(queryClient, userId);
        }
    }

    return (
        <Section title="Members" footer={footer}>
            {active.map((member) => {
                const roles = rolesOf(member);
                const self = member.userId === userId;
                const who = firstName(member.name);
                const verified = standingOf(member) === 'verified';
                const accountChanged = !self && changed(member);
                const takesOver = takeover?.userId === member.userId ? takeover : null;
                return (
                    <Row
                        key={member.userId}
                        name={member.name}
                        you={self}
                        seed={member.userId}
                        data={{ 'data-member': member.email ?? member.userId }}
                        line={member.email ?? ''}
                        badges={
                            <RoleBadges
                                roles={roles}
                                standIn={view?.policies.standIn === member.userId}
                            />
                        }
                        note={
                            (accountChanged || takesOver) && (
                                <>
                                    {accountChanged && (
                                        <span className="block">Account changed</span>
                                    )}
                                    {takesOver && (
                                        <span className="block" data-takes-over>
                                            <TakeOverWhen readyAt={takesOver.readyAt} />
                                        </span>
                                    )}
                                </>
                            )
                        }
                    >
                        {!self && (
                            <CheckedLabel
                                standing={standingOf(member)}
                                // The last reading stands while there is one.
                                unread={standings.isError && !standings.data}
                            />
                        )}
                        {!self && (
                            // A bare ⋯ sits where Drive's, People's and Shared's do: the row's
                            // gutter is for bordered buttons, which a ghost button would sit inside.
                            <span className="-mr-2 sm:-mr-3">
                                <DropdownMenu>
                                    <DropdownMenuTrigger
                                        render={
                                            <RowMenuButton
                                                aria-label={`More for ${member.name}`}
                                                disabled={busy}
                                            />
                                        }
                                    >
                                        <EllipsisIcon className="size-5" aria-hidden="true" />
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end" className="w-64">
                                        <DropdownMenuGroup>
                                            <DropdownMenuItem
                                                onClick={() => check(member)}
                                                className="flex-col items-start gap-0.5"
                                            >
                                                <span>
                                                    {verified ? 'Check again' : `Check it’s ${who}`}
                                                </span>{' '}
                                                {standingOf(member) && !verified && (
                                                    <span
                                                        className="text-[13px] text-muted-foreground"
                                                        data-checked="not-verified"
                                                    >
                                                        Not verified
                                                    </span>
                                                )}
                                            </DropdownMenuItem>
                                            {manager &&
                                                (roles.includes('members') ? (
                                                    <DropdownMenuItem
                                                        disabled={checking}
                                                        onClick={() =>
                                                            setConfirming({ member, kind: 'stop' })
                                                        }
                                                    >
                                                        Stop them managing the family
                                                    </DropdownMenuItem>
                                                ) : (
                                                    <DropdownMenuItem
                                                        disabled={checking}
                                                        onClick={() =>
                                                            setConfirming({
                                                                member,
                                                                kind: 'manage',
                                                            })
                                                        }
                                                    >
                                                        Let them manage the family
                                                    </DropdownMenuItem>
                                                ))}
                                            <StandInItem
                                                standIn={standIn}
                                                member={member}
                                                checking={checking}
                                            />
                                            {manager &&
                                                iAmOrganizer &&
                                                !roles.includes('billing') && (
                                                    <DropdownMenuItem
                                                        disabled={checking}
                                                        onClick={() =>
                                                            setConfirming({
                                                                member,
                                                                kind: 'organizer',
                                                            })
                                                        }
                                                    >
                                                        Make them the organizer
                                                    </DropdownMenuItem>
                                                )}
                                            {manager && takesOver && mayStop && (
                                                <DropdownMenuItem
                                                    onClick={() => void stopTakeover(member)}
                                                >
                                                    Stop the takeover
                                                </DropdownMenuItem>
                                            )}
                                        </DropdownMenuGroup>
                                        {manager && (
                                            <>
                                                <DropdownMenuSeparator />
                                                <DropdownMenuGroup>
                                                    {removeBlocked(member) ? (
                                                        <DropdownMenuItem
                                                            disabled
                                                            data-remove-blocked="last-billing"
                                                            className="flex-col items-start gap-0.5"
                                                        >
                                                            <span>Remove from family</span>
                                                            <span className="text-xs text-muted-foreground">
                                                                {removeBlocked(member)}
                                                            </span>
                                                        </DropdownMenuItem>
                                                    ) : (
                                                        <DropdownMenuItem
                                                            variant="destructive"
                                                            disabled={!entryOf(member.userId)}
                                                            onClick={() =>
                                                                setRemoving({
                                                                    member,
                                                                    entry: entryOf(member.userId)!,
                                                                })
                                                            }
                                                        >
                                                            Remove from family
                                                        </DropdownMenuItem>
                                                    )}
                                                </DropdownMenuGroup>
                                            </>
                                        )}
                                    </DropdownMenuContent>
                                </DropdownMenu>
                            </span>
                        )}
                        {self && own.item && (
                            <span className="-mr-2 sm:-mr-3">
                                <DropdownMenu>
                                    <DropdownMenuTrigger
                                        render={
                                            <RowMenuButton
                                                aria-label={`More for ${member.name}`}
                                                disabled={busy}
                                            />
                                        }
                                    >
                                        <EllipsisIcon className="size-5" aria-hidden="true" />
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end" className="w-64">
                                        <DropdownMenuItem
                                            disabled={checking}
                                            onClick={own.item.act}
                                        >
                                            {own.item.label}
                                        </DropdownMenuItem>
                                    </DropdownMenuContent>
                                </DropdownMenu>
                            </span>
                        )}
                    </Row>
                );
            })}
            <AlertDialog
                open={confirming !== null}
                onOpenChange={(open) => !open && setConfirming(null)}
            >
                <AlertDialogContent>
                    {confirming && (
                        <RoleConfirm
                            change={confirming}
                            family={family}
                            checking={checking}
                            onConfirm={() => {
                                const change = confirming;
                                setConfirming(null);
                                void apply(change);
                            }}
                        />
                    )}
                </AlertDialogContent>
            </AlertDialog>
            <StandInQuestion standIn={standIn} family={family} checking={checking} />
            <OwnTakeoverQuestion own={own} family={family} checking={checking} />
            {checkingWith && (
                <FamilyCheckDialog
                    userId={userId}
                    groupId={groupId}
                    family={family}
                    member={refOf(checkingWith)}
                    me={myName}
                    organizer={theOrganizer ? firstName(theOrganizer.name) : null}
                    onClose={() => setCheckingWith(null)}
                    onCheckWords={() => {
                        // Their own words instead.
                        const member = checkingWith;
                        setCheckingWith(null);
                        setWords(member);
                    }}
                    onChecked={() => {}}
                />
            )}
            <ContactFlowDialog
                userId={userId}
                start={
                    words
                        ? {
                              kind: 'check',
                              person: { email: words.email ?? '', name: words.name },
                          }
                        : null
                }
                onOpenChange={(open) => !open && setWords(null)}
                onResolved={(pin) => {
                    // They match: someone whose account changed, and the only one, goes back in
                    // as on Continue.
                    if (words) void backIn(words, pin);
                    else void afterFamilyChange(queryClient, userId);
                }}
            />
            {removing && (
                <RemoveDialog
                    userId={userId}
                    groupId={groupId}
                    family={family}
                    member={removing.member}
                    entry={removing.entry}
                    entryNow={() => entryOf(removing.member.userId)}
                    names={names}
                    onClose={() => setRemoving(null)}
                />
            )}
        </Section>
    );
}

/*
 * "Sam's account changed" on the family page (6.9), for someone who manages
 * the family: one notice naming every member whose account changed with no
 * signed chain from the keys their entry names ("Sam’s and Ana’s accounts
 * changed"). Continue puts them all back in the family folders in one change,
 * every folder getting new keys in it (3.3): every folder's new keys go to
 * every member, so no one of them can be let back in while another waits.
 * Continue is the notice's only button, at every width: Check it's Sam is in
 * Sam's row menu (MemberList), where a check of Sam's own words lets Sam back
 * in as Continue does when Sam is the only one. A manager among them is let
 * back in as a member: any manager can let them manage the family again, with
 * no check first.
 */
export function ChangedMembers({
    userId,
    groupId,
    family,
    members,
    view,
    needsCheck,
    names,
}: {
    userId: string;
    groupId: string;
    family: string;
    members: FamilyMember[];
    view: GroupView | null;
    needsCheck: readonly string[];
    /* First names by user id: another member whose account changed too is named. */
    names: Record<string, string>;
}) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const changed = members.filter(
        (member) =>
            member.state === 'active' &&
            member.userId !== userId &&
            needsCheck.includes(member.userId),
    );
    if (changed.length === 0) return null;
    const whos = changed.map((member) => firstName(member.name));

    async function carryOn(list: readonly FamilyMember[]) {
        const who = namesInWords(list.map((member) => firstName(member.name)));
        const managed = list.filter((member) =>
            view?.members
                .find((entry) => entry.userId === member.userId)
                ?.roles.includes('members'),
        );
        setBusy(true);
        try {
            const staged = await continueMembers(
                queryClient,
                userId,
                familyContext(userId),
                groupId,
                list.map(refOf),
                names,
            );
            const failed = stageFailure(staged, { family, person: who });
            if (failed) throw new Error(failed);
            const kept = listAfter(staged);
            if (!kept) {
                cue('success');
                toast.add({ type: 'success', title: UNCONFIRMED });
                return;
            }
            const back = list.filter((member) => !hasLeft(staged, member.userId));
            const theirs = namesInWords(back.map((member) => firstName(member.name)));
            const waiting = managed
                .filter(
                    (member) =>
                        back.includes(member) &&
                        !kept.members
                            .find((entry) => entry.userId === member.userId)
                            ?.roles.includes('members'),
                )
                .map((member) => firstName(member.name));
            cue('success');
            toast.add({
                type: 'success',
                title:
                    back.length === 0
                        ? `${who} left the family`
                        : `${theirs} ${back.length === 1 ? 'has' : 'have'} the family folders again`,
                description:
                    waiting.length === 1
                        ? `You can let ${waiting[0]} manage again from their row.`
                        : waiting.length > 1
                          ? `You can let ${namesInWords(waiting)} manage again from their rows.`
                          : undefined,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t do that',
                description: errorCopy(cause, { family, person: who }),
            });
        } finally {
            setBusy(false);
            void afterMembershipChange(queryClient, userId);
        }
    }

    return (
        <>
            <Alert
                variant="info"
                data-account-changed={changed
                    .map((member) => member.email ?? member.userId)
                    .join(' ')}
            >
                <AlertTitle>
                    {changed.length === 1
                        ? `${whos[0]}’s account changed`
                        : `${namesInWords(whos.map((who) => `${who}’s`))} accounts changed`}
                </AlertTitle>
                <AlertDescription>
                    <p>
                        This happens when someone starts their account over. Continue to give{' '}
                        {namesInWords(whos)} the family folders again.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                        <Button disabled={busy} onClick={() => void carryOn(changed)}>
                            <PendingLabel pending={busy} idle="Continue" busy="Continuing" />
                        </Button>
                    </div>
                </AlertDescription>
            </Alert>
        </>
    );
}

/* A change landed, and the family read after it had no answer: nobody is said to be back, or to have left. */
const UNCONFIRMED = 'Saved. HushOS is still checking the family.';

/* The member list after a change that landed, once this device accepted it, or the one that needed none. */
const listAfter = (staged: StageOutcome) => {
    if (staged.status === 'nothing') return staged.view;
    return staged.status === 'sent' &&
        staged.outcome.status === 'landed' &&
        staged.outcome.sync?.status === 'accepted'
        ? staged.outcome.sync.view
        : null;
};

/* Whether they have left: marked so by this change, or by another manager before it. */
const hasLeft = (staged: StageOutcome, userId: string) => {
    const list = listAfter(staged);
    return list !== null && !activeEntry(list, userId);
};

/* What a stageChange gave, as a sentence when it did not land. */
export function stageFailure(staged: StageOutcome, ctx: Parameters<typeof outcomeCopy>[1]) {
    if (staged.status === 'sent') return outcomeCopy(staged.outcome, ctx);
    if (staged.status === 'not-synced')
        return staged.sync.status === 'fork'
            ? `${ctx?.family ?? 'The family'} looks different on this device.`
            : `Couldn’t check ${ctx?.family ?? 'the family'}. Try again.`;
    if (staged.status === 'nothing') return null;
    return 'An earlier change to them hasn’t been sent yet. Try Let them in again.';
}

function RoleConfirm({
    change,
    family,
    checking,
    onConfirm,
}: {
    change: RoleChange;
    family: string;
    /* Opened before a newer member list turned up: confirming waits until it is checked. */
    checking: boolean;
    onConfirm: () => void;
}) {
    const who = firstName(change.member.name);
    const copy = {
        manage: {
            title: `Let ${who} manage the family?`,
            body: `${who} can invite people, let them in and change who manages ${family}.`,
            action: 'Let them manage',
        },
        stop: {
            title: `Stop ${who} managing the family?`,
            body: `${who} keeps the family folders, but can’t change who’s in ${family} any more.`,
            action: 'Stop managing',
        },
        organizer: {
            title: `Make ${who} the organizer?`,
            body: `${who} takes over the family’s billing.`,
            action: 'Make organizer',
        },
    }[change.kind];
    return (
        <>
            <AlertDialogHeader>
                <AlertDialogTitle>{copy.title}</AlertDialogTitle>
                <AlertDialogDescription>{copy.body}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <Button disabled={checking} onClick={onConfirm}>
                    {copy.action}
                </Button>
            </AlertDialogFooter>
        </>
    );
}

/* Open invitations, each with "Cancel invitation". */
export function InvitationList({
    userId,
    groupId,
    invitations,
    members,
}: {
    userId: string;
    groupId: string;
    invitations: Invitation[];
    /* The family's members, to name an inviter with their address beside the name. */
    members: FamilyMember[];
}) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState<string | null>(null);
    // Asked once, as Not now and Remove from family are: an email can't be unsent, so no undo.
    const [confirming, setConfirming] = useState<Invitation | null>(null);
    const inviter = (id: string | null) => {
        const member = id ? members.find((at) => at.userId === id) : undefined;
        return member ? `${member.name}${member.email ? ` (${member.email})` : ''}` : 'a manager';
    };
    if (invitations.length === 0) return null;

    async function cancel(invitation: Invitation) {
        setBusy(invitation.id);
        try {
            await groupsApi.revokeInvitation(groupId, invitation.id);
            cue('close');
            toast.add({
                type: 'success',
                title: invitation.email
                    ? `Invitation to ${invitation.email} cancelled`
                    : 'Invitation cancelled',
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t cancel it',
                description: errorCopy(cause),
            });
        } finally {
            setBusy(null);
            void queryClient.invalidateQueries({
                queryKey: familyKeys.invitations(userId, groupId),
            });
        }
    }

    return (
        <Section title="Invitations">
            {invitations.map((invitation) => (
                <Row
                    key={invitation.id}
                    name={invitation.email ?? 'Someone invited'}
                    seed={invitation.email ?? invitation.id}
                    data={{ 'data-invitation': invitation.email ?? invitation.id }}
                    mark={
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                            <MailIcon className="size-4" aria-hidden="true" />
                        </span>
                    }
                    line={`Open until ${formatDay(invitation.expiresAt)}`}
                    note={`Invited by ${inviter(invitation.invitedBy)}`}
                    wrap
                >
                    <Button
                        variant="destructive-ghost"
                        // Its words line up with the column's edge, as an outline button's do.
                        className="-mr-3.5 pointer-coarse:-mr-4"
                        disabled={busy !== null}
                        onClick={() => setConfirming(invitation)}
                    >
                        {busy === invitation.id ? 'Cancelling…' : 'Cancel invitation'}
                    </Button>
                </Row>
            ))}
            <AlertDialog
                open={confirming !== null}
                onOpenChange={(open) => !open && setConfirming(null)}
            >
                <AlertDialogContent>
                    {confirming && (
                        <>
                            <AlertDialogHeader>
                                <AlertDialogTitle>
                                    {confirming.email
                                        ? `Cancel the invitation to ${confirming.email}?`
                                        : 'Cancel this invitation?'}
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                    The link in their email stops working.
                                </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel>Keep invitation</AlertDialogCancel>
                                <Button
                                    variant="destructive"
                                    onClick={() => {
                                        const invitation = confirming;
                                        setConfirming(null);
                                        void cancel(invitation);
                                    }}
                                >
                                    Cancel invitation
                                </Button>
                            </AlertDialogFooter>
                        </>
                    )}
                </AlertDialogContent>
            </AlertDialog>
        </Section>
    );
}
