import { formatBytes } from '@/lib/platform/format';
import type { SendItem, SendState } from './sender';

/* What the page says of the files it sends. */

export function headline({ items, pause }: SendState, offline: boolean) {
    const sent = items.filter(({ status }) => status === 'sent').length;
    if (sent === items.length) return 'Sent';
    const going = items.some(
        ({ status }) =>
            // Whatever stopped the rest, the server still has this one's end to answer.
            status === 'finishing' ||
            (!pause && ['waiting', 'preparing', 'sending'].includes(status)),
    );
    if (going && offline) return 'Waiting for a connection';
    if (going) return items.length === 1 ? 'Sending' : `Sending, ${sent} of ${items.length} sent`;
    if (sent) return `${sent} of ${items.length} sent`;
    return items.some(({ status }) => status === 'unsure') ? 'May have arrived' : 'Not sent yet';
}

/* `ended`: the link no longer works, so what isn't sent won't be. One that is finishing may be, and one may have been. */
export function statusLine(item: SendItem, ended: boolean) {
    const size = formatBytes(item.size);
    if (ended && !['sent', 'unsure', 'finishing'].includes(item.status))
        return `Not sent · ${size}`;
    switch (item.status) {
        case 'waiting':
            return `Waiting · ${size}`;
        case 'preparing':
            return `Preparing · ${size}`;
        case 'held':
            return `May have a location · ${size}`;
        case 'sending':
            return `${formatBytes(Math.round(item.size * item.progress))} of ${size}`;
        case 'finishing':
            return 'Finishing';
        case 'sent':
            return `Sent · ${size}`;
        case 'unsure':
            return `May have arrived · ${size}`;
        case 'full':
            return `Not sent · ${size}`;
        case 'failed':
            return item.error ?? 'Couldn’t send this. Try again.';
    }
}

export function heldTitle(held: readonly SendItem[]) {
    const which = held.length === 1 ? `“${held[0]!.name}”` : `${held.length} files`;
    return `HushOS can’t leave the location out of ${which}`;
}
