import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';

/* What is said of each reason now: how many waits it is said for, and what takes it back. */
const said = new Map<string, { waits: number; shown: Promise<() => void> }>();

/* Loaded once there is something to say: every page that opens Drive loads this module. */
async function show(title: string) {
    const { toast } = await import('@/components/ui/toast');
    const id = toast.add({
        type: 'loading',
        title,
        description: 'This goes on by itself in a moment.',
        timeout: 0,
    });
    return () => toast.close(id);
}

/*
 * Says what a write waits for when nothing else on screen does (DriveClient `onWait`): one notice
 * however many wait for the same, gone once the last goes on or is refused.
 */
export function sayWaiting(why: string) {
    const title =
        why === KEY_CHANGE_PENDING ? 'Finishing a key change' : 'Catching up with this folder';
    // A notice that can't be shown changes nothing for the write.
    const notice = said.get(title) ?? { waits: 0, shown: show(title).catch(() => () => {}) };
    notice.waits++;
    said.set(title, notice);
    let over = false;
    return () => {
        if (over) return;
        over = true;
        if (--notice.waits) return;
        said.delete(title);
        void notice.shown.then((takeBack) => takeBack());
    };
}
