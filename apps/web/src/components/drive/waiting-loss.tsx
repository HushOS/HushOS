import { MAX_WAITING_LINKS } from '@hushos/drive/protocol';
import { Button } from '@/components/ui/button';
import type { WaitingLoss } from '@/lib/drive/waiting-loss';

/*
 * In a question that deletes a folder: the files sent through links that go with it
 * (lib/drive/waiting-loss.ts). Its button waits until this is known. `families`: a family's folders go too, each
 * of which can be deleted on its own.
 */
export function WaitingLossLine({ loss, families }: { loss: WaitingLoss; families?: boolean }) {
    if (loss.state === 'failed')
        return (
            <p role="alert" className="text-sm" data-waiting-loss="failed">
                Couldn’t check for files sent through links.{' '}
                <Button variant="link" className="h-auto p-0" onClick={loss.again}>
                    Try again
                </Button>
            </p>
        );
    if (loss.state === 'many')
        return (
            <p role="alert" className="text-sm" data-waiting-loss="many">
                Files sent through more than {MAX_WAITING_LINKS} links aren’t added yet. Delete{' '}
                {families ? 'the family’s folders' : 'them'} one by one first.
            </p>
        );
    if (loss.state !== 'known' || !loss.files) return null;
    const one = loss.files === 1;
    const { since = false, gone = 0 } = loss.again ?? {};
    return (
        <p
            role={loss.again ? 'alert' : undefined}
            className="text-sm"
            data-waiting-loss={loss.files}
        >
            {`${loss.files} ${one ? 'file' : 'files'} sent through links ${one ? 'isn’t' : 'aren’t'} added yet and ${one ? 'is' : 'are'} deleted too.`}
            {(since || gone > 0) && <br />}
            {since && 'More files came in. '}
            {gone > 0 && `${gone} ${gone === 1 ? 'item is' : 'items are'} already deleted.`}
        </p>
    );
}
