import { Button } from '@/components/ui/button';
import type { WaitingLoss } from '@/lib/drive/waiting-loss';

/*
 * In a question that deletes a folder or gives it up: the files sent through links that go with it
 * (lib/drive/waiting-loss.ts). Its button waits until this is known. `through`: "its link".
 */
export function WaitingLossLine({ loss, through }: { loss: WaitingLoss; through: string }) {
    if (loss.state === 'failed')
        return (
            <p role="alert" className="text-sm" data-waiting-loss="failed">
                Couldn’t check for files sent through {through}.{' '}
                <Button variant="link" className="h-auto p-0" onClick={loss.again}>
                    Try again
                </Button>
            </p>
        );
    if (loss.state !== 'known' || !loss.files) return null;
    const one = loss.files === 1;
    return (
        <p className="text-sm" data-waiting-loss={loss.files}>
            {`${loss.files} ${one ? 'file' : 'files'} sent through ${through} ${one ? 'isn’t' : 'aren’t'} added yet and ${one ? 'is' : 'are'} deleted too.`}
        </p>
    );
}
