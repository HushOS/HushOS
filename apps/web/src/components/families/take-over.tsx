import type { GroupView } from '@hushos/crypto';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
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
import { toast } from '@/components/ui/toast';
import { afterFamilyChange, familyContext } from '@/lib/families/families';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { readTakeoverAgain } from '@/lib/families/here';
import { takeoverDay } from '@/lib/families/takeover-time';
import { askSaid, takeOver, takeoverSaid } from '@/lib/families/taking-over';
import { groupsApi, type GroupDetail } from '@/lib/groups/api';
import { errorCopy } from '@/lib/groups/copy';
import { cue } from '@/lib/platform/sounds';

/*
 * What a family's stand-in is offered on their own page (docs/groups-design.md 3.7): asking from their row,
 * taking it back while it runs, and one button once it can be done. The checked list says who the stand-in is,
 * the server that a take-over runs and from when.
 */
type Takeover = GroupDetail['takeover'];
const ownOf = (takeover: Takeover, view: GroupView | null, userId: string) =>
    takeover?.userId === userId && view?.policies.standIn === userId ? takeover : null;

/* Whether the server takes an asking and a take-over now. */
function useOffered() {
    const { data } = useQuery({
        ...capabilitiesQueryOptions,
        select: (can) => can.identityV3 === true,
    });
    return data === true;
}

/* What one's own row offers. Taking it back is there whatever the server takes now. */
export function useOwnTakeover({
    userId,
    groupId,
    family,
    view,
    takeover,
    onBusy,
}: {
    userId: string;
    groupId: string;
    family: string;
    view: GroupView | null;
    takeover: Takeover;
    onBusy: (busy: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const offered = useOffered();
    const [asking, setAsking] = useState(false);

    async function send(call: () => Promise<unknown>, failed: (error: unknown) => void) {
        onBusy(true);
        try {
            await call();
        } catch (error) {
            cue('error');
            failed(error);
        } finally {
            onBusy(false);
            readTakeoverAgain(queryClient, userId, groupId);
        }
    }
    const ask = () =>
        void send(
            () => groupsApi.askTakeover(groupId),
            (error) => toast.add(askSaid(error, family)),
        );
    const takeBack = () =>
        void send(
            () => groupsApi.stopTakeover(groupId),
            (error) =>
                toast.add({
                    type: 'error',
                    title: 'Couldn’t stop that',
                    description: errorCopy(error, { family }),
                }),
        );
    return {
        item:
            view?.policies.standIn !== userId
                ? null
                : ownOf(takeover, view, userId)
                  ? { label: 'Cancel request', act: takeBack }
                  : offered === true
                    ? { label: 'Take over the family', act: () => setAsking(true) }
                    : null,
        asking,
        close: () => setAsking(false),
        confirm: () => {
            setAsking(false);
            ask();
        },
    };
}

export function OwnTakeoverQuestion({
    own,
    family,
    checking,
}: {
    own: ReturnType<typeof useOwnTakeover>;
    family: string;
    /* Opened before a newer member list turned up: confirming waits until it is checked. */
    checking: boolean;
}) {
    return (
        <AlertDialog open={own.asking} onOpenChange={(open) => !open && own.close()}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Ask to take over {family}?</AlertDialogTitle>
                    <AlertDialogDescription>
                        Everyone who manages {family} is told. If none of them opens HushOS for 30
                        days, you can take over.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <Button disabled={checking || own.item === null} onClick={own.confirm}>
                        Ask
                    </Button>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

/* At most this long until the clock is looked at again: a computer that slept wakes late, and its clock may be set. */
const LOOK_MS = 60_000;

/* Whether the moment the server gave is past. A page open at that moment shows it then; the server judges the press. */
function usePast(at: string | null) {
    const [past, setPast] = useState<string | null>(null);
    useEffect(() => {
        if (at === null) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const look = () => {
            const left = Date.parse(at) - Date.now();
            if (left > 0) timer = setTimeout(look, Math.min(left + 50, LOOK_MS));
            else setPast(at);
        };
        look();
        return () => clearTimeout(timer);
    }, [at]);
    return at !== null && past === at;
}

/* In the stand-in's row, for everybody in the family: nothing happens by itself once the day has come. */
export function TakeOverWhen({ readyAt }: { readyAt: string }) {
    return usePast(readyAt) ? 'Can take over now' : `Can take over from ${takeoverDay(readyAt)}`;
}

/* The page's one blue button, in one tap: they asked for it 30 days ago. */
export function TakeOverButton({
    userId,
    groupId,
    family,
    view,
    takeover,
    checking,
}: {
    userId: string;
    groupId: string;
    family: string;
    view: GroupView | null;
    takeover: Takeover;
    checking: boolean;
}) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const offered = useOffered();
    const due = usePast(ownOf(takeover, view, userId)?.readyAt ?? null);
    if (!due || !offered) return null;

    async function press() {
        setBusy(true);
        let said: ReturnType<typeof takeoverSaid>;
        try {
            said = takeoverSaid(await takeOver(familyContext(userId), groupId, family), family);
        } catch (error) {
            said = {
                type: 'error',
                title: 'Couldn’t take over',
                description: errorCopy(error, { family }),
            };
        }
        setBusy(false);
        if (said) {
            cue(said.type);
            toast.add(said);
        }
        readTakeoverAgain(queryClient, userId, groupId);
        void afterFamilyChange(queryClient, userId);
    }
    return (
        <Button disabled={busy || checking} onClick={() => void press()}>
            Take over
        </Button>
    );
}
