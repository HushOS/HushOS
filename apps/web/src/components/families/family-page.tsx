import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Link, Navigate, useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import {
    EllipsisIcon,
    FileTextIcon,
    FolderPlusIcon,
    LogOutIcon,
    PencilIcon,
    RotateCcwIcon,
    Trash2Icon,
    UserPlusIcon,
    UsersIcon,
} from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState, SkeletonRows } from '@/components/drive/file-list';
import {
    CheckAgain,
    CheckingLine,
    ForkAlert,
    NotInFamily,
    NoticeList,
    useFamilyNotices,
} from '@/components/families/family-alerts';
import { FamilyVersions } from '@/components/account/remove-versions';
import { VersionTimeSetting } from '@/components/drive/version-time';
import { FamilyPlan, FamilyStorage, useFamilyPlanGate } from '@/components/families/family-billing';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { FamilyLinkLines } from '@/components/families/family-links';
import { CarriedShares, FamilySharing } from '@/components/families/family-sharing';
import { KEY_CHANGE_POLL_MS } from '@/components/families/family-space';
import { InviteDialog } from '@/components/families/invite-dialog';
import { KeyChangeNotice } from '@/components/families/key-changes';
import { LeaveDialog } from '@/components/families/leave-dialog';
import {
    ChangedMembers,
    InvitationList,
    MemberList,
    PendingList,
    notificationIsFor,
} from '@/components/families/members';
import { NewFamilyFolderDialog } from '@/components/families/new-folder-dialog';
import { RenameFamilyDialog } from '@/components/families/rename-dialog';
import { TakeOverButton } from '@/components/families/take-over';
import { TechnicalDetailsDialog } from '@/components/families/technical-details';
import { SettingsPage } from '@/components/account/settings';
import { PageHeader } from '@/components/shared/page-header';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
    familiesQueryOptions,
    canManage,
    familiesSyncQueryOptions,
    familyQueryOptions,
    firstName,
    firstNames,
    foreignListingsQueryOptions,
    invitationsQueryOptions,
    pendingQueryOptions,
    useFamilySync,
    waitingOn,
    type FamilyDetail,
} from '@/lib/families/families';
import {
    familyBillingQueryOptions,
    paymentNeedsYou,
    placesOf,
    planTabShown,
} from '@/lib/families/family-billing';
import { leaveBlocker } from '@/lib/families/family-leave';
import { useTakeoverTold } from '@/lib/families/takeover-told';
import { useFamilyWork } from '@/lib/families/family-work';
import type { GroupSummary } from '@/lib/groups/api';
import type { GroupNotice } from '@/lib/groups/context';
import { errorCopy, leftDueCopy, leftWho } from '@/lib/groups/copy';
import { authError } from '@/lib/platform/form';
import { unreadable } from '@/lib/platform/no-answer';

/* The organizer's first name when it is someone else: who the hard warning says to tell. */
function organizerOf(
    detail:
        | { members: { userId: string; name: string; state: string; roles: string[] }[] }
        | undefined,
    userId: string,
) {
    const organizer = detail?.members.find(
        (member) => member.state === 'active' && member.roles.includes('billing'),
    );
    return organizer && organizer.userId !== userId ? firstName(organizer.name) : null;
}

/* The family's tabs, each at an address of its own; People keeps the one the page always had. */
export type FamilyTab = 'folders' | 'people' | 'sharing' | 'plan';
const TABS = [
    { tab: 'folders', to: '/app/family/folders', label: 'Folders' },
    { tab: 'people', to: '/app/family', label: 'People' },
    { tab: 'sharing', to: '/app/family/sharing', label: 'Sharing' },
    { tab: 'plan', to: '/app/family/plan', label: 'Plan and storage' },
] as const;

/*
 * One family (docs/families-shared-pool.md 7.2): its name, its menu, and its tabs. The member
 * list is synced on this device first (after the outbox), and a list shown differently is the
 * hard warning. What concerns the whole family is said above every tab: its checks and warnings,
 * a member whose account changed, a key change under way, and who waits to join. `appNotices`
 * are the app-wide pass's notices, shown here too, since that pass empties the outbox before
 * this page syncs. The route picks the family and the tab; `children` is the tab's own content,
 * which reads the family from `useFamilyPage`.
 */
export function FamilyPage({
    summary,
    families,
    tab,
    appNotices = [],
    letIn,
    letInGroup,
    onLetInOpened,
    children,
}: {
    /* The family this account is active in. */
    summary: GroupSummary;
    /* Every family in this account's list: a notice may name another. */
    families: readonly GroupSummary[];
    tab: FamilyTab;
    appNotices?: readonly GroupNotice[];
    /* From a "waiting to join" notification: whose Let them in opens (an account id, or `next`). */
    letIn?: string;
    /* The family the notification is about: one other than this family opens nothing. */
    letInGroup?: string;
    /* The notification's ask was answered (opened, or nobody of that id waits): forget it. */
    onLetInOpened?: () => void;
    children: ReactNode;
}) {
    const navigate = useNavigate();
    const { userId } = useDrive();
    const groupId = summary.id;
    const family = summary.name;
    // A notification about another family than this one (an older family's, say): nothing opens.
    const elsewhere = letIn !== undefined && !notificationIsFor(groupId, letInGroup);
    useEffect(() => {
        if (elsewhere) onLetInOpened?.();
        // Once per notification.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [elsewhere]);
    const detail = useQuery(familyQueryOptions(userId, groupId));
    const sync = useFamilySync(userId, groupId, summary, { pollWhileWalking: KEY_CHANGE_POLL_MS });
    // The app-wide pass the Drive runtime runs (read here, never started): folders this family's
    // member list names that aren't its own are asked after it, so their owner has been opened.
    const pass = useQuery({ ...familiesSyncQueryOptions(userId), enabled: false });
    const foreign = useQuery({
        ...foreignListingsQueryOptions(userId, groupId, pass.dataUpdatedAt),
        enabled: sync.data?.result.status === 'accepted' && pass.data !== undefined,
    });
    const notices = useFamilyNotices(groupId, [appNotices, sync.data?.notices, foreign.data]);
    // Who is in it is asked again once its member list has moved past the answer held here: another
    // manager let someone in or removed them while this page stayed open.
    const listed = detail.data?.head.version;
    const checked = sync.data?.result.status === 'accepted' ? sync.data.result.view : null;
    const newest = Math.max(summary.rosterVersion, checked?.rosterVersion ?? 0);
    const { refetch: askAgain } = detail;
    useEffect(() => {
        if (listed !== undefined && listed < newest) void askAgain();
    }, [listed, newest, askAgain]);
    // And while the list of families tells otherwise of a stand-in's take-over than the answer held here.
    const { dataUpdatedAt: listAt } = useQuery({ ...familiesQueryOptions(userId), enabled: false });
    useTakeoverTold({
        list: { at: listAt, readyAt: summary.takeover?.readyAt },
        family: { at: detail.dataUpdatedAt, readyAt: detail.data?.takeover?.readyAt },
        ask: askAgain,
    });
    const work = useFamilyWork(groupId);
    const manager = canManage(summary.roles);
    const pending = useQuery({
        ...pendingQueryOptions(userId, groupId),
        enabled: manager,
        // Someone who accepts while this page is open turns up without a reload.
        refetchInterval: 10_000,
    });
    const [inviting, setInviting] = useState(false);
    const [making, setMaking] = useState(false);
    const [leaving, setLeaving] = useState(false);
    const [renaming, setRenaming] = useState(false);
    const [technical, setTechnical] = useState(false);
    // Inviting waits for a plan where plans are sold: nobody could be let in without one. So does a
    // new family folder: the pool is empty until it is paid.
    const plan = useFamilyPlanGate(userId, groupId);
    const billing = useQuery(familyBillingQueryOptions(userId, groupId));
    const keptMore = useQuery(capabilitiesQueryOptions);

    const result = sync.data?.result;
    // Let in, but this device holds nothing of the family yet: the join screen joins it.
    if (result?.status === 'unchecked')
        return <Navigate to="/app/families/$groupId/join" params={{ groupId }} replace />;
    // Nothing for this person in Plan and storage (no plan, or none sold): People, where a plan is chosen.
    // Its managers find there how long the folders' versions are kept, whatever is sold.
    const keeps = manager && keptMore.data?.keepVersions === true;
    const planTab =
        planTabShown(billing.data) ||
        (keeps && result?.status === 'accepted' && result.areas.length > 0);
    const mayYet = manager && (keptMore.isPending || (keeps && sync.isPending));
    if (tab === 'plan' && billing.data && !planTab && !mayYet)
        return <Navigate to="/app/family" replace />;

    const names = firstNames(detail.data);
    const unchecked = sync.data?.fromPass === true;
    const view = result?.status === 'accepted' ? result.view : null;
    const areas = result?.status === 'accepted' ? result.areas : [];
    const markLeft = detail.data?.due?.markLeft ?? [];
    const ownWrong = view ? view.ownEntryWrongAt.length > 0 : false;
    const ownBehind = view ? view.ownEntryBehindAt.length > 0 : false;
    const activeCount = detail.data?.members.filter((member) => member.state === 'active').length;
    // Known up front from the member list: Leave family is off with the reason, rather than
    // offered and refused. The server still decides (an unsealed manager or the payer), and its
    // refusal shows in the dialog.
    const cantLeave = detail.data ? leaveBlocker(userId, detail.data.members) : null;
    // One blue button on the page (6.1): Let them in, or a changed member's Continue, while either
    // waits; the tab's own (New family folder, Invite someone) otherwise.
    // The sidebar's family item counts the same (waitingOn).
    const waiting = waitingOn({
        userId,
        manager,
        pending: pending.data ?? [],
        members: detail.data?.members ?? [],
        needsCheck: work.needsCheck,
    });
    // Without a plan, "Choose a plan" on People says it, and nobody is invited and no folder made.
    const offered = manager && !plan.waiting;
    const page: FamilyPageState = {
        userId,
        groupId,
        family,
        summary,
        manager,
        detail,
        names,
        sync,
        needsCheck: work.needsCheck,
        plan,
    };

    return (
        <SettingsPage className="flex-1" data-family-tab={tab}>
            <PageHeader
                // Beside the title, not in it: a title is read as its words alone.
                back={<PersonAvatar name={family} seed={groupId} className="mr-2" />}
                title={family}
            >
                {!unchecked && (
                    <TakeOverButton
                        userId={userId}
                        groupId={groupId}
                        family={family}
                        view={view}
                        takeover={detail.data?.takeover}
                        checking={sync.isPlaceholderData}
                    />
                )}
                {tab === 'folders' && offered && view && !unchecked && (
                    <Button
                        variant={waiting > 0 ? 'outline' : 'default'}
                        onClick={() => setMaking(true)}
                    >
                        <FolderPlusIcon />
                        New family folder
                    </Button>
                )}
                {tab === 'people' && offered && (
                    <Button
                        // Outline while you must fix a failed payment (Billing's button is the blue
                        // one), or while someone waits to be let in or back in.
                        variant={
                            paymentNeedsYou(plan.summary) || waiting > 0 ? 'outline' : 'default'
                        }
                        onClick={() => setInviting(true)}
                    >
                        <UserPlusIcon />
                        Invite someone
                    </Button>
                )}
                <DropdownMenu>
                    <DropdownMenuTrigger
                        render={
                            <Button
                                variant="ghost"
                                size="icon"
                                aria-label="Family menu"
                                // Over the rows' own menus, which hang into the gutter.
                                className="sm:-mr-3"
                            />
                        }
                    >
                        <EllipsisIcon className="size-5" aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-64">
                        <DropdownMenuGroup>
                            {manager && (
                                <DropdownMenuItem onClick={() => setRenaming(true)}>
                                    <PencilIcon aria-hidden="true" />
                                    Rename family
                                </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                                render={<Link to="/app/trash" search={{ view: 'family' }} />}
                            >
                                <Trash2Icon aria-hidden="true" />
                                Family Trash
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setTechnical(true)}>
                                <FileTextIcon aria-hidden="true" />
                                Technical details
                            </DropdownMenuItem>
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                            {/*
                             * Off, it still takes focus (Base UI) and its reason is part of its
                             * name, so the keyboard and a screen reader reach why; and the reason
                             * keeps its full colour, which a faded item's would not.
                             */}
                            <DropdownMenuItem
                                variant={cantLeave ? 'default' : 'destructive'}
                                disabled={!detail.data || cantLeave !== null}
                                className="items-start data-disabled:opacity-100"
                                onClick={() => setLeaving(true)}
                            >
                                <LogOutIcon
                                    aria-hidden="true"
                                    className="mt-0.5 group-data-disabled/dropdown-menu-item:opacity-50"
                                />
                                <span className="flex min-w-0 flex-col gap-0.5">
                                    <span className="group-data-disabled/dropdown-menu-item:opacity-50">
                                        Leave family
                                    </span>{' '}
                                    {cantLeave && (
                                        <span
                                            id="leave-blocked"
                                            className="text-[13px] text-muted-foreground"
                                        >
                                            {cantLeave}
                                        </span>
                                    )}
                                </span>
                            </DropdownMenuItem>
                        </DropdownMenuGroup>
                    </DropdownMenuContent>
                </DropdownMenu>
            </PageHeader>
            <Tabs family={family} tab={tab} plan={planTab} sold={billing.data?.enabled !== false} />

            {/* Spaced by what is in it, so it takes no room when nothing is. */}
            <div
                className={cn(
                    'flex flex-col px-5 *:mt-6 sm:px-8',
                    // The folders are a list from edge to edge, with no heading to space it off.
                    tab === 'folders' && 'has-[>div:not(:empty)]:pb-5 has-[>section]:pb-5',
                )}
            >
                <div className="flex flex-col gap-2 empty:hidden">
                    {sync.isPlaceholderData &&
                        !unchecked &&
                        !sync.isError &&
                        result?.status === 'accepted' && <CheckingLine family={family} />}
                    {result?.status === 'fork' && (
                        <ForkAlert
                            family={family}
                            fork={result.fork}
                            organizer={organizerOf(detail.data, userId)}
                        />
                    )}
                    {sync.isError && (
                        <Alert variant="warning">
                            <AlertTitle>Couldn’t check {family}</AlertTitle>
                            <AlertDescription>{errorCopy(sync.error, { family })}</AlertDescription>
                            <AlertAction>
                                <CheckAgain error={sync.error} again={sync.refetch} />
                            </AlertAction>
                        </Alert>
                    )}
                    {result?.status === 'wiped' && <NotInFamily family={family} />}
                    {ownWrong && (
                        <Alert variant="warning" data-own-entry="wrong">
                            <AlertTitle>{family} has your account wrong on this device</AlertTitle>
                            <AlertDescription>
                                Ask someone who manages the family to check it’s you.
                            </AlertDescription>
                        </Alert>
                    )}
                    {!ownWrong && ownBehind && (
                        <Alert variant="info" data-own-entry="behind">
                            <AlertDescription>
                                {family} still has your old account. That updates the next time a
                                manager opens the family.
                            </AlertDescription>
                        </Alert>
                    )}
                    {manager && detail.data && (
                        <ChangedMembers
                            userId={userId}
                            groupId={groupId}
                            family={family}
                            members={detail.data.members}
                            view={view}
                            needsCheck={work.needsCheck}
                            names={names}
                        />
                    )}
                    {markLeft.length > 0 && (
                        <Alert variant="warning" data-left-due>
                            <AlertTitle>
                                {leftWho({ userIds: markLeft }, { names })} left the family
                            </AlertTitle>
                            <AlertDescription>
                                Until that’s finished, nobody can join and roles can’t change.{' '}
                                {manager
                                    ? work.running
                                        ? 'HushOS is finishing it now.'
                                        : 'HushOS tries again by itself.'
                                    : 'It finishes the next time a manager opens the family.'}
                            </AlertDescription>
                        </Alert>
                    )}
                    {result?.status === 'accepted' && (
                        <KeyChangeNotice
                            groupId={groupId}
                            family={family}
                            areas={areas}
                            manager={manager}
                        />
                    )}
                    <NoticeList
                        notices={notices}
                        nameOf={(id) =>
                            id === groupId ? family : families.find((at) => at.id === id)?.name
                        }
                        personOf={(id) => {
                            const waiting = pending.data?.find((at) => at.userId === id);
                            return waiting ? firstName(waiting.name) : names[id];
                        }}
                    />
                    <FamilyLinkLines
                        userId={userId}
                        groupId={groupId}
                        manager={manager}
                        names={names}
                    />
                </div>
                {/* The sidebar's count, said as it changes: a status, so it never cuts into what is being read. */}
                <output className="sr-only mt-0!" data-family-waiting-notice>
                    {waiting === 0
                        ? ''
                        : waiting === 1
                          ? 'Someone is waiting for you'
                          : `${waiting} people are waiting for you`}
                </output>
                {manager && pending.data && (
                    <PendingList
                        userId={userId}
                        groupId={groupId}
                        family={family}
                        pending={pending.data}
                        opening={elsewhere ? undefined : letIn}
                        onOpened={onLetInOpened}
                        names={names}
                        waitingForPlan={plan.waiting}
                        blocked={
                            markLeft.length > 0
                                ? leftDueCopy({ userIds: markLeft }, { names })
                                : null
                        }
                        onChoosePlan={() => {
                            const plans = document.getElementById('choose-plan');
                            if (plans) plans.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            else void navigate({ to: '/app/family', hash: 'choose-plan' });
                        }}
                    />
                )}
            </div>

            <FamilyPageContext.Provider value={page}>{children}</FamilyPageContext.Provider>

            {manager && renaming && (
                <RenameFamilyDialog
                    userId={userId}
                    groupId={groupId}
                    family={family}
                    open
                    onOpenChange={setRenaming}
                />
            )}
            {manager && (
                <InviteDialog
                    userId={userId}
                    groupId={groupId}
                    family={family}
                    open={inviting}
                    onOpenChange={setInviting}
                />
            )}
            {manager && (
                <NewFamilyFolderDialog
                    userId={userId}
                    groupId={groupId}
                    family={family}
                    open={making}
                    onOpenChange={setMaking}
                />
            )}
            <TechnicalDetailsDialog
                userId={userId}
                groupId={groupId}
                family={family}
                view={view}
                areas={areas}
                manager={manager}
                names={names}
                open={technical}
                onOpenChange={setTechnical}
            />
            <LeaveDialog
                userId={userId}
                groupId={groupId}
                family={family}
                alone={activeCount === 1}
                open={leaving}
                onOpenChange={setLeaving}
            />
        </SettingsPage>
    );
}

/*
 * Links, as Shared's and Trash's tabs are, so each opens in a new window and Back works. Four of
 * them are wider than a small phone: the row scrolls sideways, and the open one is brought into view.
 */
function Tabs({
    family,
    tab,
    plan,
    sold,
}: {
    family: string;
    tab: FamilyTab;
    plan: boolean;
    /* Whether this server sells plans at all. */
    sold: boolean;
}) {
    const row = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const at = row.current;
        if (!at) return;
        // As it gets its width, too: the page is laid out only once the drive has opened. The row
        // alone is moved: scrollIntoView would move the page with it.
        const shown = new ResizeObserver(() => {
            const open = at.querySelector<HTMLElement>('[aria-selected="true"]');
            if (open) at.scrollLeft = open.offsetLeft - (at.clientWidth - open.clientWidth) / 2;
        });
        shown.observe(at);
        return () => shown.disconnect();
    }, [tab, plan]);
    return (
        <div
            ref={row}
            role="tablist"
            aria-label={family}
            className="relative -mt-3 flex shrink-0 gap-6 overflow-x-auto border-b border-rule px-5 [scrollbar-width:none] sm:gap-7 sm:px-8"
        >
            {TABS.filter((at) => at.tab !== 'plan' || plan || tab === 'plan').map((at) => (
                <Link
                    key={at.tab}
                    to={at.to}
                    role="tab"
                    aria-selected={at.tab === tab}
                    className={cn(
                        'flex h-11 shrink-0 items-center border-b-2 text-[15px] font-semibold whitespace-nowrap transition-colors outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring',
                        at.tab === tab
                            ? 'border-primary text-foreground'
                            : 'border-transparent text-muted-foreground hover:text-foreground',
                    )}
                >
                    {at.tab === 'plan' && !sold ? 'Storage' : at.label}
                </Link>
            ))}
        </div>
    );
}

type FamilyPageState = {
    userId: string;
    groupId: string;
    family: string;
    summary: GroupSummary;
    manager: boolean;
    detail: UseQueryResult<FamilyDetail>;
    /* First names by user id. */
    names: Record<string, string>;
    sync: ReturnType<typeof useFamilySync>;
    needsCheck: readonly string[];
    plan: ReturnType<typeof useFamilyPlanGate>;
};
const FamilyPageContext = createContext<FamilyPageState | null>(null);
/* The family a tab is about, as its page read it: what the page asks, its tabs never ask again. */
export function useFamilyPage() {
    const page = useContext(FamilyPageContext);
    if (!page) throw new Error('useFamilyPage must be used inside a FamilyPage.');
    return page;
}

/* A tab's sections: a heading each, then rows told apart by their spacing, as Account's. */
function Sections({ children }: { children: ReactNode }) {
    return <div className="flex flex-col gap-9 px-5 pt-6 pb-10 sm:px-8">{children}</div>;
}

/*
 * Who is in the family: its members, the places they take, and open invitations. Where plans are
 * sold and there is none, "Choose a plan" comes first: nobody can be let in before it.
 */
export function FamilyPeople({ checkoutId }: { checkoutId?: string }) {
    const navigate = useNavigate();
    const { userId, groupId, family, summary, manager, detail, names, sync, needsCheck, plan } =
        useFamilyPage();
    const invitations = useQuery({
        ...invitationsQueryOptions(userId, groupId),
        enabled: manager,
        // An invitation someone accepts leaves this list for Waiting to join.
        refetchInterval: 10_000,
    });
    const result = sync.data?.result;
    // One source with Billing (placesOf); without a plan, "Choose a plan" says it.
    const seats = placesOf(detail.data?.seats, plan.summary);
    const places = seats && !plan.waiting ? `${seats.used} of ${seats.limit} places taken.` : null;
    return (
        <Sections>
            <FamilyPlan
                place="top"
                userId={userId}
                groupId={groupId}
                family={family}
                roles={summary.roles}
                // Back from Polar's checkout: a plan is on its way.
                checkoutId={checkoutId}
                onCheckoutSeen={() =>
                    void navigate({ to: '/app/family', search: {}, replace: true })
                }
            />
            {detail.isPending && (
                <div className="-mx-5 sm:-mx-8">
                    <SkeletonRows rows={2} />
                </div>
            )}
            {unreadable(detail) && (
                <EmptyState
                    icon={UsersIcon}
                    title="This family couldn’t be opened"
                    body={errorCopy(detail.error, { family })}
                >
                    <Button variant="outline" onClick={() => void detail.refetch()}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </EmptyState>
            )}
            {detail.data && (
                <MemberList
                    userId={userId}
                    groupId={groupId}
                    family={family}
                    members={detail.data.members}
                    view={result?.status === 'accepted' ? result.view : null}
                    manager={manager}
                    names={names}
                    needsCheck={needsCheck}
                    checking={sync.isPlaceholderData}
                    takeover={detail.data.takeover}
                    footer={
                        <div className="flex flex-col gap-1 pt-3 empty:hidden">
                            {places && (
                                <p className="text-sm text-muted-foreground" data-places>
                                    {places}
                                </p>
                            )}
                            <CarriedShares groupId={groupId} />
                        </div>
                    }
                />
            )}
            {manager && invitations.data && (
                <InvitationList
                    userId={userId}
                    groupId={groupId}
                    invitations={invitations.data}
                    members={detail.data?.members ?? []}
                />
            )}
        </Sections>
    );
}

/* Who may share from the family's folders and, for its managers, everything shared outside it. */
export function FamilySharingTab() {
    const { userId, groupId, family, manager, sync } = useFamilyPage();
    const result = sync.data?.result;
    if (sync.isPending) return <SkeletonRows rows={2} />;
    // Not checked here: the page says why, above.
    if (result?.status !== 'accepted') return null;
    return (
        <Sections>
            <FamilySharing
                userId={userId}
                groupId={groupId}
                family={family}
                manager={manager}
                sharing={result.view.policies.sharing}
                checking={sync.isPlaceholderData || sync.isError || sync.isPaused}
                unknownPolicies={result.view.unknownPolicies}
            />
        </Sections>
    );
}

/*
 * Billing, for whoever holds it, and the family's storage. A plan is chosen on People, which is
 * what letting anyone in waits for. What is wrong with the one there is (a payment, an end, a
 * charge the bank holds) is said there and here, beside the rows it sends them to.
 */
export function FamilyPlanTab() {
    const { userId, groupId, family, summary, manager, sync } = useFamilyPage();
    const billing = useQuery(familyBillingQueryOptions(userId, groupId));
    const { data: capabilities } = useQuery(capabilitiesQueryOptions);
    const result = sync.data?.result;
    // One time for all of them, and removed together: any folder answers for the others. Only as this page's own check
    // found them (`fromPass`), like whatever else a manager changes here.
    const folders =
        manager &&
        sync.data?.fromPass !== true &&
        capabilities?.keepVersions &&
        result?.status === 'accepted'
            ? result.areas.map((area) => area.workspaceId)
            : [];
    if (billing.isPending) return <SkeletonRows rows={3} />;
    if (!billing.data)
        return (
            <EmptyState
                icon={UsersIcon}
                title="This page couldn’t be opened"
                body={authError(billing.error)}
            >
                <Button variant="outline" onClick={() => void billing.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    return (
        <Sections>
            <FamilyPlan
                place="top"
                userId={userId}
                groupId={groupId}
                family={family}
                roles={summary.roles}
                onCheckoutSeen={() => undefined}
            />
            <FamilyPlan
                place="bottom"
                userId={userId}
                groupId={groupId}
                family={family}
                roles={summary.roles}
                onCheckoutSeen={() => undefined}
            />
            <FamilyStorage userId={userId} groupId={groupId}>
                {folders[0] && (
                    <>
                        <FamilyVersions userId={userId} family={family} folders={folders} />
                        <VersionTimeSetting workspaceId={folders[0]} />
                    </>
                )}
            </FamilyStorage>
        </Sections>
    );
}
