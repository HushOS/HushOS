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
import { keptWords, shorterWords } from '@/lib/drive/version-words';
import { noAnswer } from '@/lib/platform/no-answer';
import { cue } from '@/lib/platform/sounds';

/*
 * How long a drive keeps earlier versions: somebody's own files, or all of a family's folders, which have one time
 * between them (`workspaceId`: any of them). Only who may choose sees the choice. A longer time is taken at once; a
 * shorter one deletes something a day later, so it says what first, by the server's own count.
 */

/* From the shortest. */
const TIMES: readonly VersionTime[] = ['30 days', '1 year', '10 years'];
const rank = (time: VersionTime) => TIMES.indexOf(time);
const OPTIONS = TIMES.map((value) => ({ value, label: value }));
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
    const [asking, setAsking] = useState<{ keep: VersionTime; words: string } | null>(null);
    const [open, setOpen] = useState(false);
    const words = keptWords(time);
    if (!time || (!words && !mayChoose)) return null;

    async function save(keep: VersionTime) {
        const stands = sessionNow();
        const check = stillWanted(stands, workspaceId);
        setPicked(keep);
        const { queryKey } = versionTimeQueryOptions(workspaceId);
        try {
            const next = await driveClient.chooseVersionTime(workspaceId, keep, check);
            if (!stands()) return;
            cue('success');
            queryClient.setQueryData(queryKey, next);
        } catch (error) {
            if (!stands()) return;
            // It may be chosen and only the answer lost: what the server says now decides.
            await queryClient.invalidateQueries({ queryKey });
            if (!stands()) return;
            if (noAnswer(error) && queryClient.getQueryData(queryKey)?.chosen === keep) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t change how long',
                description: driveError(error),
            });
        } finally {
            setPicked(null);
        }
    }

    async function pick(keep: VersionTime) {
        if (keep === time!.chosen) return;
        // One chosen a moment ago doesn't count yet: what is kept now is what would be lost.
        if (rank(keep) >= rank(time!.now ?? time!.chosen)) return save(keep);
        const stands = sessionNow();
        setPicked(keep);
        const late = new Promise<null>((done) => setTimeout(done, COUNTED_BY_MS, null));
        const counted = driveApi.shorterVersionTime(workspaceId, keep).catch(() => null);
        const goes = (await Promise.race([counted, late]))?.goes ?? null;
        if (!stands()) return setPicked(null);
        if (goes?.versions === 0) return save(keep);
        setAsking({ keep, words: shorterWords(keep, goes) });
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
                                if (asking) void save(asking.keep);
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
