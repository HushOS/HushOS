import { deviceSession } from '@/lib/account/device-session';
import { onTransferEvent, type TransferEvent } from '@/lib/drive/transfers/transfers';

const watching = new Set<() => void>();
/*
 * What becomes of uploads, for work of the account that is signed in: heard until its sign-out, which stops
 * its uploads without a word. Those of whoever signs in next are none of that work's business.
 */
export function onAccountTransferEvent(listener: (event: TransferEvent) => void) {
    const leave = onTransferEvent(listener);
    const stop = () => {
        watching.delete(stop);
        leave();
    };
    watching.add(stop);
    return stop;
}
deviceSession.onSignedOut(() => {
    for (const stop of watching) stop();
});
