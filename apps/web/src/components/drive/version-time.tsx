import type { VersionTimeView } from '@hushos/drive/api';
import type { VersionTime } from '@hushos/drive/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Segmented, Setting } from '@/components/account/settings';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { useAuthView } from '@/lib/auth/auth-view';
import { driveClient, driveError, stillWanted, versionTimeQueryOptions } from '@/lib/drive/drive';
import { driveApi } from '@/lib/drive/drive-api';
import { keptWords, losesVersions, shorterWords, VERSION_TIMES } from '@/lib/drive/version-words';
import { noAnswer } from '@/lib/platform/no-answer';
import { dropRefused } from '@/lib/platform/query-client';
import { cue } from '@/lib/platform/sounds';

/*
 * How long a drive keeps earlier versions: somebody's own files, or all of a family's folders, which have one time
 * between them (`workspaceId`: any of them). Only who may choose sees the choice. A longer time is taken at once; a
 * shorter one deletes something a day later, so it says what first, by the server's own count. Which of them it is, is
 * asked as one is picked, and the server holds the choice to that answer (`shown`): another manager may have chosen
 * since this page was read.
 */

const OPTIONS = VERSION_TIMES.map((value) => ({ value, label: value }));
/* The server stops counting after three seconds. */
const COUNTED_BY_MS = 5_000;

export function VersionTimeSetting({ workspaceId }: { workspaceId: string }) {
    const queryClient = useQueryClient();
    const time = useQuery(versionTimeQueryOptions(workspaceId)).data;
    // Locked, nothing is changed: it says what counts, as Remove isn't offered then either.
    const unlocked = useAuthView((state) => state.unlockedUserId) !== null;
    const mayChoose = time?.mayChoose && unlocked;
    /* What was pressed, until the server's answer or the question's is in. */
    const [picked, setPicked] = useState<VersionTime | null>(null);
    const [asking, setAsking] = useState<{
        keep: VersionTime;
        shown: VersionTime;
        words: string;
    } | null>(null);
    const [open, setOpen] = useState(false);
    const words = keptWords(time);
    if (!time || (!words && !mayChoose)) return null;

    const { queryKey } = versionTimeQueryOptions(workspaceId);
    function sayFailed(error: unknown) {
        cue('error');
        toast.add({
            type: 'error',
            title: 'Couldn’t change how long',
            description: driveError(error),
        });
    }

    async function save(keep: VersionTime, shown: VersionTime) {
        const stands = sessionNow();
        const check = stillWanted(stands, workspaceId);
        setPicked(keep);
        try {
            const next = await driveClient.chooseVersionTime(workspaceId, keep, shown, check);
            if (!stands()) return;
            cue('success');
            // A read from before it that is still on its way says nothing any more.
            await queryClient.cancelQueries({ queryKey });
            queryClient.setQueryData(queryKey, next);
        } catch (error) {
            if (!stands()) return;
            // It may be chosen and only the answer lost: what the server says now decides.
            await queryClient.invalidateQueries({ queryKey });
            if (!stands()) return;
            const read = queryClient.getQueryState(queryKey);
            // Still invalidated: that read got no answer either, and what is held is from before.
            if (noAnswer(error) && !read?.isInvalidated && read?.data?.chosen === keep) return;
            sayFailed(error);
        } finally {
            setPicked(null);
        }
    }

    async function pick(keep: VersionTime) {
        const stands = sessionNow();
        setPicked(keep);
        const heldSince = () => queryClient.getQueryState(queryKey)?.dataUpdatedAt;
        const before = heldSince();
        let time: VersionTimeView;
        try {
            // A read for this pick alone: the cache may answer with what it had, or go on later.
            time = await driveApi.versionTime(workspaceId);
        } catch (error) {
            setPicked(null);
            if (!stands()) return;
            sayFailed(error);
            if (!noAnswer(error)) {
                // First what is on its way: a query that holds nothing would go on with it.
                await queryClient.cancelQueries({ queryKey });
                dropRefused(queryClient.getQueryCache().find({ queryKey }));
            }
            return void queryClient.invalidateQueries({ queryKey });
        }
        if (!stands()) return setPicked(null);
        // Shown, unless something came meanwhile that may be later: the page's own read decides then.
        if (heldSince() === before) queryClient.setQueryData(queryKey, time);
        const read = queryClient.invalidateQueries({ queryKey });
        if (!time.mayChoose || keep === time.chosen) {
            await read;
            return setPicked(null);
        }
        const shown = time.chosen;
        if (!losesVersions(time, keep)) return save(keep, shown);
        const late = new Promise<null>((done) => setTimeout(done, COUNTED_BY_MS, null));
        const counted = driveApi.shorterVersionTime(workspaceId, keep).catch(() => null);
        const goes = (await Promise.race([counted, late]))?.goes ?? null;
        if (!stands()) return setPicked(null);
        if (goes?.versions === 0) return save(keep, shown);
        setAsking({ keep, shown, words: shorterWords(keep, goes) });
        setOpen(true);
    }

    return (
        <Setting
            label="Keep versions"
            data={{ 'data-version-time': true }}
            action={
                mayChoose && (
                    <Segmented
                        label="Keep versions"
                        options={OPTIONS}
                        value={picked ?? time.chosen}
                        disabled={picked !== null}
                        onChange={(keep) => void pick(keep)}
                    />
                )
            }
        >
            {words && <span className="text-muted-foreground">{words}</span>}
            <AlertDialog
                open={open}
                onOpenChange={(next) => {
                    if (next) return;
                    setOpen(false);
                    setPicked(null);
                }}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Keep versions for {asking?.keep}?</AlertDialogTitle>
                        <AlertDialogDescription>{asking?.words}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                setOpen(false);
                                if (asking) void save(asking.keep, asking.shown);
                            }}
                        >
                            Keep for {asking?.keep}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </Setting>
    );
}
