import { MAX_WAITING_LINKS } from '@hushos/drive/protocol';
import { Button } from '@/components/ui/button';
import type { WaitingLoss } from '@/lib/drive/waiting-loss';

/*
 * In a question that deletes a folder: the files sent through links that go with it
 * (lib/drive/waiting-loss.ts). Its button waits until this is known.
 */
export function WaitingLossLine({ loss }: { loss: WaitingLoss }) {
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
                Files sent through more than {MAX_WAITING_LINKS} links aren’t added yet. Delete some
                of the folders first.
            </p>
        );
    if (loss.state !== 'known' || !loss.files) return null;
    const one = loss.files === 1;
    return (
        <p
            role={loss.again ? 'alert' : undefined}
            className="text-sm"
            data-waiting-loss={loss.files}
        >
            {`${loss.files} ${one ? 'file' : 'files'} sent through links ${one ? 'isn’t' : 'aren’t'} added yet and ${one ? 'is' : 'are'} deleted too.`}
            {loss.again?.since && (
                <>
                    <br />
                    More files came in.
                </>
            )}
        </p>
    );
}
