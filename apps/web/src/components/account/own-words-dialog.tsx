import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { FingerprintWords } from '@/components/shared/fingerprint-words';
import { Spinner } from '@/components/shared/motion';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useAuthView } from '@/lib/auth/auth-view';
import { ownFingerprintQueryOptions, renewIdentity } from '@/lib/trust/contacts';

const LOOK_EVERY_MS = 5_000;

/*
 * What others compare when they check it's this person: their twelve words,
 * read aloud from here. A dialog rather than a section of People, so it is one click away
 * however many people are listed, and from the command
 * palette on any page while someone waits on a call.
 *
 * The words come from the unlocked keys, so locking closes it (and it does not
 * come back by itself on the next unlock), and each opening reads them afresh:
 * after the keys are replaced, the old words are never shown, even briefly.
 */
export function OwnWordsDialog({
    userId,
    open,
    onOpenChange,
}: {
    userId: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const unlocked = useAuthView((state) => state.unlockedUserId) === userId;
    useEffect(() => {
        if (open && !unlocked) onOpenChange(false);
    }, [open, unlocked, onOpenChange]);
    // Another device may replace the keys while the words are read out: opening the new ones has the
    // words read again. Without an answer they stay, as the words of the keys that are open.
    useQuery({
        queryKey: ['contacts', 'own-renewed', userId],
        queryFn: () => renewIdentity(userId),
        enabled: open && unlocked,
        // The first look is the one below.
        initialData: false,
        staleTime: Infinity,
        refetchInterval: LOOK_EVERY_MS,
        retry: false,
        // None waits for a connection, to go out once the dialog is closed.
        networkMode: 'always',
    });
    const own = useQuery({
        ...ownFingerprintQueryOptions(userId),
        enabled: open && unlocked,
        // Stale at once, so every opening reads them again: the dialog stays mounted between
        // openings, and a mount-time refetch alone would answer from the first reading.
        staleTime: 0,
        // Offline it fails and says so, where a read that waits would leave the last opening's words.
        networkMode: 'always',
        // Words that are there stay: the look above tells whether they still hold.
        refetchOnReconnect: (query) => query.state.status === 'error',
    });
    return (
        <Dialog open={open && unlocked} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[560px]">
                <DialogHeader>
                    <DialogTitle>Your twelve words</DialogTitle>
                </DialogHeader>
                <div className="min-h-36">
                    {own.isFetching || own.isPending ? (
                        <output className="flex items-center gap-2 text-sm">
                            <Spinner className="size-4 text-muted-foreground" />
                            <span className="sr-only">Opening your words</span>
                        </output>
                    ) : own.isError ? (
                        <p role="alert" className="text-sm text-destructive">
                            {own.error instanceof Error ? own.error.message : 'Couldn’t open it.'}
                        </p>
                    ) : (
                        <FingerprintWords fingerprint={own.data} />
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
