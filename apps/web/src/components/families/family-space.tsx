import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate } from '@tanstack/react-router';
import { RotateCcwIcon, UsersIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { EmptyState, SkeletonRows, useSince } from '@/components/drive/file-list';
import { useDrive } from '@/components/drive/drive-shell';
import { CheckingLine, ForkAlert } from '@/components/families/family-alerts';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
    canManage,
    capabilitiesQueryOptions,
    familiesQueryOptions,
    familyKeys,
    familyQueryOptions,
    useFamilySync,
    type FamilyDetail,
} from '@/lib/families/families';
import { useDeviceFamily, type DeviceFamily } from '@/lib/families/device-family-state';
import type { GroupSummary } from '@/lib/groups/api';
import { errorCopy } from '@/lib/groups/copy';
import {
    FamilySpaceProvider,
    followFamily,
    maySharePer,
    type FamilySpace,
} from '@/lib/families/spaces';
import { neverAnswered, unreadable } from '@/lib/platform/no-answer';
import { cn } from '@/lib/utils';

/*
 * A family's space (groups 1c step 6): its folders, each a Drive of its own.
 * The family is synced here first (after the outbox), which opens each
 * folder's key in the worker and lists its root; only then does a folder's
 * Drive client open, and only a folder the worker found writable takes
 * anything. While it is mounted, route 2 is read every so often, so a change
 * another manager made (a removal, which starts a key change) syncs the
 * family again; while a key change walks one of the folders the family is
 * synced again every so often too, so the pages see it end (a manager's
 * device walks it meanwhile: lib/families/family-work.ts). Uploads into a folder the
 * walk has not reached wait in the queue and go once it has.
 *
 * A family folder's page (/app/family/folders/<folder>) sits inside it, and so does the family
 * folders' tab of Trash (/app/trash?view=family), beside My files' tab
 * (docs/families-shared-pool.md 7.1). The family's own page has already asked for all of it, so
 * its Folders tab takes FamilySpaceView alone.
 */
export const KEY_CHANGE_POLL_MS = 15_000;
export const ROUTE_2_POLL_MS = 30_000;

export function FamilySpaceScope({
    groupId,
    children,
    joinScreen = true,
    waiting: asked,
}: {
    groupId: string;
    children: ReactNode;
    /* Drawn while nothing of the family is known yet: what of the page stands above its list, too. */
    waiting?: ReactNode;
    /* Whether a family still being joined leads to its join screen; Trash shows nothing instead. */
    joinScreen?: boolean;
}) {
    const { userId } = useDrive();
    const since = useSince(groupId);
    // The same from here on and while the family is checked (FamilySpaceView).
    const waiting = asked === undefined ? <SkeletonRows rows={3} since={since} /> : asked;
    const capabilities = useQuery(capabilitiesQueryOptions);
    const families = useQuery({
        ...familiesQueryOptions(userId),
        refetchInterval: ROUTE_2_POLL_MS,
    });
    const summary = families.data?.find((family) => family.id === groupId);
    const active = summary?.state === 'active';
    const detail = useQuery({ ...familyQueryOptions(userId, groupId), enabled: active });
    const sync = useFamilySync(userId, groupId, summary, {
        pollWhileWalking: KEY_CHANGE_POLL_MS,
    });

    const kept = useDeviceFamily(userId);
    const device = kept?.groupId === groupId ? kept : null;

    // Before the server says how the account stands, the folders as this device last kept them.
    const served = capabilities.data
        ? capabilities.data.groups !== false
        : neverAnswered(capabilities);
    if (device && neverAnswered(families) && served)
        return (
            <FamilySpaceView
                userId={userId}
                groupId={groupId}
                summary={undefined}
                detail={undefined}
                sync={sync}
                unanswered={{
                    isError: families.isError,
                    error: families.error,
                    refetch: () =>
                        Promise.all([
                            families.refetch(),
                            capabilities.isError && capabilities.refetch(),
                        ]),
                }}
                device={device}
                joinScreen={joinScreen}
                waiting={waiting}
            >
                {children}
            </FamilySpaceView>
        );
    if (families.isPending || (capabilities.isPending && !families.data)) return waiting;
    if (capabilities.data && capabilities.data.groups !== true)
        return (
            <EmptyState
                icon={UsersIcon}
                title="Families aren’t available here"
                body="This HushOS server doesn’t offer families."
            />
        );
    if (unreadable(families))
        return (
            <EmptyState
                icon={UsersIcon}
                title="This family couldn’t be opened"
                body={errorCopy(families.error)}
            >
                <Button variant="outline" onClick={() => void families.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    if (!summary)
        return (
            <EmptyState
                icon={UsersIcon}
                title="You’re not in this family"
                body="It may have ended, or someone removed you."
            >
                <Link to="/app/family" className="text-sm font-semibold text-primary underline">
                    Family
                </Link>
            </EmptyState>
        );
    return (
        <FamilySpaceView
            userId={userId}
            groupId={groupId}
            summary={summary}
            detail={detail.data}
            sync={sync}
            device={device}
            joinScreen={joinScreen}
            waiting={waiting}
        >
            {children}
        </FamilySpaceView>
    );
}

/*
 * The space itself, over what a page already read of the family. `alerts: false` leaves the
 * family's checking line and its warnings to the page (the family's own says them above its
 * tabs' content). A check that got no answer leaves what is listed (useFamilySync): folders this
 * page checked go on as they are, and those only drawn, from the device (`device`) or the app-wide
 * pass, stay under the words that it couldn't be checked. A family that ended or was refused lists
 * nothing.
 */
export function FamilySpaceView({
    userId,
    groupId,
    summary,
    detail,
    sync,
    unanswered = sync,
    device = null,
    children,
    joinScreen = true,
    alerts = true,
    waiting = <SkeletonRows rows={3} />,
}: {
    userId: string;
    groupId: string;
    /* Undefined while only `device` says anything of the family. */
    summary: GroupSummary | undefined;
    detail: FamilyDetail | undefined;
    sync: ReturnType<typeof useFamilySync>;
    /* The request a "Couldn't check" goes by: the sync, or the one before it that it waits for. */
    unanswered?: { isError: boolean; error: Error | null; refetch: () => Promise<unknown> };
    /* The family as this device drew it, until its check answers (lib/families/device-family.ts). */
    device?: DeviceFamily | null;
    children: ReactNode;
    joinScreen?: boolean;
    alerts?: boolean;
    /* As FamilySpaceScope's. */
    waiting?: ReactNode;
}) {
    const queryClient = useQueryClient();
    const active = summary?.state === 'active';
    const result = sync.data?.result;
    const unchecked = sync.data?.fromPass === true;
    const areas = useMemo(() => (result?.status === 'accepted' ? result.areas : []), [result]);

    // Each folder's client follows the latest sync: what may be written, and the running key
    // change. A folder the server stopped listing (or a family gone from this device) goes.
    useEffect(() => {
        if (result && !unchecked) followFamily(userId, groupId);
    }, [result, unchecked, userId, groupId]);

    const recheck = useCallback(
        () => void queryClient.invalidateQueries({ queryKey: familyKeys.family(userId, groupId) }),
        [queryClient, userId, groupId],
    );

    // Accepted but not let in yet, or let in but not checked on this account yet: the join
    // screen is where that goes on.
    if (summary?.state === 'accepted' || result?.status === 'unchecked')
        return joinScreen ? (
            <Navigate to="/app/families/$groupId/join" params={{ groupId }} replace />
        ) : (
            <p className="border-t border-rule px-5 py-4 text-sm text-muted-foreground sm:px-8">
                Finish joining {summary?.name ?? 'the family'} to see what’s here.{' '}
                <Link
                    to="/app/families/$groupId/join"
                    params={{ groupId }}
                    className="font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                >
                    Continue joining
                </Link>
            </p>
        );

    const drawn = result ? null : device;
    const family = summary?.name ?? device?.family ?? 'your family';
    if (
        !alerts &&
        (result?.status === 'wiped' ||
            result?.status === 'fork' ||
            (sync.isError && !result && !drawn))
    )
        return null;
    if (result?.status === 'wiped')
        return (
            <div className="px-5 sm:px-8">
                <Alert variant="warning">
                    <AlertTitle>You’re not in {family} any more</AlertTitle>
                    <AlertDescription>What this device kept of it is cleared.</AlertDescription>
                </Alert>
            </div>
        );
    if (result?.status === 'fork')
        return (
            <div className="flex flex-col gap-3 px-5 sm:px-8">
                <ForkAlert family={family} fork={result.fork} />
            </div>
        );
    const listed = drawn !== null || areas.length > 0;
    const couldntCheck = unanswered.isError && (!result || unchecked) && (
        <div className={cn('px-5 sm:px-8', listed && 'pb-2')}>
            <Alert variant="warning">
                <AlertTitle>Couldn’t check {family}</AlertTitle>
                <AlertDescription>{errorCopy(unanswered.error, { family })}</AlertDescription>
                <AlertAction>
                    <Button variant="outline" onClick={() => void unanswered.refetch()}>
                        Try again
                    </Button>
                </AlertAction>
            </Alert>
        </div>
    );
    if ((!result && !drawn) || (unchecked && !areas.length)) return couldntCheck || waiting;

    const space: FamilySpace = {
        userId,
        groupId,
        family,
        areas,
        members: detail?.members ?? [],
        manager: !drawn && !unchecked && active && canManage(summary.roles),
        sharing: result?.status === 'accepted' ? result.view.policies.sharing : 'off',
        mayShare:
            !unchecked &&
            active &&
            result?.status === 'accepted' &&
            maySharePer(result.view, userId),
        unknownPolicies: result?.status === 'accepted' && result.view.unknownPolicies,
        recheck,
        device: drawn,
        unchecked,
    };
    return (
        <FamilySpaceProvider value={space}>
            {alerts && couldntCheck}
            {alerts &&
                !unchecked &&
                sync.isPlaceholderData &&
                !sync.isError &&
                result?.status === 'accepted' && (
                    <div className="px-5 pb-2 sm:px-8">
                        <CheckingLine family={family} />
                    </div>
                )}
            {children}
        </FamilySpaceProvider>
    );
}
