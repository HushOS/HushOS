import { MAX_WAITING_LINKS } from '@hushos/drive/protocol';
import { Button } from '@/components/ui/button';
import type { WaitingLoss } from '@/lib/drive/waiting-loss';

/*
 * In a question that deletes a folder: the files sent through links that go with it
 * (lib/drive/waiting-loss.ts). Its button waits until this is known. `families`: a family's folders go too, each
 * of which can be deleted on its own.
 */
export function WaitingLossLine({ loss, families }: { loss: WaitingLoss; families?: boolean }) {
    const { since = false, gone = 0 } = loss.again ?? {};
    // Whatever is known of the rest: that much can't be undone.
    const went = gone > 0 && `${gone} ${gone === 1 ? 'item is' : 'items are'} already deleted.`;
    if (loss.state === 'failed')
        return (
            <p role="alert" className="text-sm" data-waiting-loss="failed">
                Couldn’t check for files sent through links.{' '}
                <Button variant="link" className="h-auto p-0" onClick={loss.retry}>
                    Try again
                </Button>
                {went && <br />}
                {went}
            </p>
        );
    if (loss.state === 'many')
        return (
            <p role="alert" className="text-sm" data-waiting-loss="many">
                Files sent through more than {MAX_WAITING_LINKS} links aren’t added yet. Delete{' '}
                {families ? 'the family’s folders' : 'them'} one by one first. {went}
            </p>
        );
    if (loss.state !== 'known' || !loss.files)
        return went ? (
            <p role="alert" className="text-sm">
                {went}
            </p>
        ) : null;
    const one = loss.files === 1;
    return (
        <p
            role={loss.again ? 'alert' : undefined}
            className="text-sm"
            data-waiting-loss={loss.files}
        >
            {`${loss.files} ${one ? 'file' : 'files'} sent through links ${one ? 'isn’t' : 'aren’t'} added yet and ${one ? 'is' : 'are'} deleted too.`}
            {(since || went) && <br />}
            {since && 'More files came in. '}
            {went}
        </p>
    );
}
