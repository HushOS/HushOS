import type { SharingPolicy } from '@hushos/crypto';
import type { ShareRecordView } from '@hushos/drive/api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, useSyncExternalStore } from 'react';
import { Setting, SettingsGroup } from '@/components/account/settings';
import { stageFailure } from '@/components/families/members';
import { PendingLabel, Spinner } from '@/components/shared/motion';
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
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { clientFor, driveError } from '@/lib/drive/drive';
import { afterFamilyChange, familyContext } from '@/lib/families/families';
import { carriedWords, lastCarried, onFamilyCarried } from '@/lib/families/family-sharing';
import { NOT_UNLISTED } from '@/lib/families/family-share-words';
import { groupsApi } from '@/lib/groups/api';
import { errorCopy } from '@/lib/groups/copy';
import { stageChange } from '@/lib/groups/outbox';
import { goesWhenRefused, unreadable } from '@/lib/platform/no-answer';
import { cue } from '@/lib/platform/sounds';

/*
 * Sharing from the family's folders (docs/family-sharing-design.md): the
 * family's managers choose who may share outside the family (No one,
 * Managers, Everyone), as a member list change like a role change; everyone sees the
 * setting. Managers also see every share and link made from the family's
 * folders, and can end any of them.
 */

export const SHARING_CHOICES: { value: SharingPolicy; label: string }[] = [
    { value: 'off', label: 'No one' },
    { value: 'managers', label: 'Managers' },
    { value: 'everyone', label: 'Everyone' },
];
const RANK: Record<SharingPolicy, number> = { off: 0, managers: 1, everyone: 2 };

/* Whether moving the setting from `from` to `to` ends shares or links: any narrowing does. */
export function narrows(from: SharingPolicy, to: SharingPolicy) {
    return RANK[to] < RANK[from];
}

/*
 * What this tab's key changes did with the family's shares, for the manager who ran them:
 * on Sharing, and on People, where removing someone starts one.
 */
export function CarriedShares({ groupId }: { groupId: string }) {
    const report = useSyncExternalStore(
        onFamilyCarried,
        () => lastCarried(groupId),
        () => null,
    );
    const words = report && carriedWords(report);
    if (!words) return null;
    return (
        <p className="pb-3 text-sm text-muted-foreground" data-family-carried>
            {words}
        </p>
    );
}

export function FamilySharing({
    userId,
    groupId,
    family,
    manager,
    sharing,
    checking = false,
    unknownPolicies,
}: {
    userId: string;
    groupId: string;
    family: string;
    manager: boolean;
    sharing: SharingPolicy;
    /* `sharing` is from a member list that is being checked again, or couldn’t be: nothing is changed over it. */
    checking?: boolean;
    unknownPolicies: boolean;
}) {
    const queryClient = useQueryClient();
    const [asking, setAsking] = useState<SharingPolicy | null>(null);
    // The choice being sent: what the setting shows, locked, until the member list is read again.
    const [sending, setSending] = useState<SharingPolicy | null>(null);
    const busy = sending !== null;

    async function change(next: SharingPolicy) {
        setSending(next);
        try {
            const staged = await stageChange(familyContext(userId), groupId, {
                kind: 'policies',
                policies: { sharing: next },
            });
            const failed = stageFailure(staged, { family });
            if (failed) throw new Error(failed);
            cue('success');
            await afterFamilyChange(queryClient, userId);
            // Asked again behind it: a first listing already out would show what a narrower choice just ended.
            void queryClient.invalidateQueries({ queryKey: familySharesKey(userId, groupId) });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t change who can share',
                description: errorCopy(cause, { family }),
            });
        } finally {
            setSending(null);
            setAsking(null);
        }
    }
    const choose = (next: SharingPolicy) => {
        if (next === sharing) return;
        if (narrows(sharing, next)) setAsking(next);
        else void change(next);
    };
    const label = SHARING_CHOICES.find((choice) => choice.value === sharing)?.label ?? 'No one';

    return (
        <>
            <SettingsGroup>
                <Setting
                    label="Who can share outside the family"
                    data={{ 'data-family-sharing': sharing }}
                    below={
                        manager && unknownPolicies ? (
                            <span className="text-sm text-muted-foreground">
                                Update HushOS to change these settings.
                            </span>
                        ) : undefined
                    }
                >
                    {manager ? (
                        <span className="flex items-center gap-2">
                            <Select
                                value={sending ?? sharing}
                                onValueChange={(next) => next && choose(next as SharingPolicy)}
                                items={SHARING_CHOICES}
                                disabled={busy || checking || unknownPolicies}
                            >
                                <SelectTrigger
                                    className="h-9 w-[148px] pointer-coarse:h-11"
                                    aria-label="Who can share outside the family"
                                    aria-busy={busy}
                                >
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {SHARING_CHOICES.map((choice) => (
                                        <SelectItem key={choice.value} value={choice.value}>
                                            {choice.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {/* After the choice, so nothing moves as it comes and goes. */}
                            {busy && <Spinner className="text-muted-foreground" />}
                        </span>
                    ) : (
                        <span className="font-semibold">{label}</span>
                    )}
                </Setting>
                <CarriedShares groupId={groupId} />
            </SettingsGroup>
            {manager && <SharedOutside userId={userId} groupId={groupId} />}
            <AlertDialog
                open={asking !== null}
                onOpenChange={(open) => !open && !busy && setAsking(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Change who can share?</AlertDialogTitle>
                        <AlertDialogDescription>
                            Shares and links this setting no longer allows end now.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            disabled={busy || checking || unknownPolicies}
                            onClick={() => asking && void change(asking)}
                        >
                            <PendingLabel pending={busy} idle="Change" busy="Changing" />
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}

const familySharesKey = (userId: string, groupId: string) =>
    ['families', userId, 'family', groupId, 'shares'] as const;

type Grant = {
    kind: 'share' | 'link';
    id: string;
    workspaceId: string;
    nodeId: string;
    sharedBy: string;
    to: string;
    /* A share's recipient: its record must name them for the End to take it off the list. */
    granteeUserId: string | null;
    record: ShareRecordView | null;
    recordDigest: string | null;
};

/* The family's shares and links, for its managers, each with End (design 5). */
function SharedOutside({ userId, groupId }: { userId: string; groupId: string }) {
    const queryClient = useQueryClient();
    const listed = useQuery({
        queryKey: familySharesKey(userId, groupId),
        queryFn: async (): Promise<Grant[]> => {
            const { shares, links } = await groupsApi.familyShares(groupId);
            return [
                ...shares.map((share) => ({
                    kind: 'share' as const,
                    id: share.id,
                    workspaceId: share.workspaceId,
                    nodeId: share.nodeId,
                    sharedBy: share.sharedBy?.name ?? 'Someone',
                    to: `With ${share.grantee?.name ?? 'someone'}`,
                    granteeUserId: share.grantee?.id ?? null,
                    record: share.record,
                    recordDigest: share.recordDigest,
                })),
                ...links.map((link) => ({
                    kind: 'link' as const,
                    id: link.id,
                    workspaceId: link.workspaceId,
                    nodeId: link.nodeId,
                    sharedBy: link.sharedBy?.name ?? 'Someone',
                    to: link.hasPassword
                        ? 'Anyone with the link and its password'
                        : 'Anyone with the link',
                    granteeUserId: null,
                    record: link.record,
                    recordDigest: link.recordDigest,
                })),
            ];
        },
        staleTime: 15_000,
        ...goesWhenRefused,
    });
    const [ending, setEnding] = useState<Grant | null>(null);
    const [busy, setBusy] = useState(false);
    async function end(grant: Grant) {
        setBusy(true);
        try {
            const client = clientFor(grant.workspaceId);
            await client.awaitFeed(grant.workspaceId);
            const ended = await client.endFamilyGrant(grant.workspaceId, grant);
            cue('close');
            // Ended on the server; the folder's list still holds it until a later write takes it off.
            if (!ended.listed)
                toast.add({ type: 'warning', title: 'Ended', description: NOT_UNLISTED });
            await queryClient.invalidateQueries({ queryKey: familySharesKey(userId, groupId) });
            // A key change this page could not walk is taken up by the family's next check.
            await afterFamilyChange(queryClient, userId);
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t end that',
                description: driveError(cause),
            });
        } finally {
            setBusy(false);
            setEnding(null);
        }
    }
    /* An item's name from its folder's catalogue on this device; the server holds none. */
    const nameOf = (grant: Grant) => {
        try {
            return clientFor(grant.workspaceId).catalogued(grant.nodeId)?.name ?? 'An item';
        } catch {
            return 'An item';
        }
    };
    /* Whose access ends, and to what: every share asks with the same title. */
    const endingWords = (grant: Grant) =>
        grant.kind === 'link'
            ? `“${nameOf(grant)}” stops opening for everyone who has this link.`
            : `${grant.to} can’t open “${nameOf(grant)}” any more. Copies they saved stay with them.`;
    return (
        <SettingsGroup title="Shared outside the family">
            {unreadable(listed) ? (
                <p className="py-3 text-sm text-muted-foreground">Couldn’t load what’s shared.</p>
            ) : listed.data?.length === 0 ? (
                <p className="py-3 text-sm text-muted-foreground" data-family-shares="none">
                    Nothing is shared outside the family.
                </p>
            ) : (
                <div className="flex flex-col" data-family-shares>
                    {(listed.data ?? []).map((grant) => (
                        <Setting
                            key={grant.id}
                            data={{ 'data-family-grant': grant.kind }}
                            label={nameOf(grant)}
                            action={
                                <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => setEnding(grant)}
                                >
                                    End
                                </Button>
                            }
                        >
                            <span className="text-sm text-muted-foreground">
                                Shared by {grant.sharedBy} · {grant.to}
                            </span>
                        </Setting>
                    ))}
                </div>
            )}
            <AlertDialog
                open={ending !== null}
                onOpenChange={(open) => !open && !busy && setEnding(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>End this share?</AlertDialogTitle>
                        <AlertDialogDescription>
                            {ending && endingWords(ending)}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            disabled={busy}
                            onClick={() => ending && void end(ending)}
                        >
                            <PendingLabel pending={busy} idle="End" busy="Ending" />
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </SettingsGroup>
    );
}
