import { XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import {
    dismissWebPushAsk,
    shouldOfferWebPush,
    turnOnWebPush,
    WEB_PUSH_CHANGED,
} from '@/lib/account/web-push';

/*
 * The once-only offer to turn notifications on in this browser (docs/devices-design.md 5,
 * Settings): a line on Home under what others shared (components/drive/from-others.tsx), so only once
 * something has been, with Turn on, which asks the browser's permission from the
 * click (lib/account/web-push.ts turnOnWebPush, as the switch in Settings does), and a close button. Shown only
 * where it can work and nothing was decided (shouldOfferWebPush). Closing it, or a Turn on that
 * fails (a declined prompt, a browser with no push service), puts it away for good on this browser
 * for this account; Settings → Notifications still turns them on.
 */
export function NotificationsAsk({ userId }: { userId: string }) {
    const [shown, setShown] = useState(false);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        let current = true;
        const check = () =>
            void shouldOfferWebPush(userId)
                .then((offer) => current && setShown(offer))
                .catch(() => {});
        check();
        // Turned on from Settings meanwhile, or the browser's permission changed there: asked again.
        window.addEventListener(WEB_PUSH_CHANGED, check);
        return () => {
            current = false;
            window.removeEventListener(WEB_PUSH_CHANGED, check);
        };
    }, [userId]);

    if (!shown) return null;

    function close() {
        dismissWebPushAsk(userId);
        setShown(false);
    }

    async function turnOn() {
        setBusy(true);
        try {
            await turnOnWebPush(userId);
            setShown(false);
        } catch (cause) {
            close();
            // The browser's question blocked or closed: the person's own answer, not a failure to report.
            if (Notification.permission !== 'granted') return;
            toast.add({
                type: 'error',
                title: 'Notifications didn’t turn on',
                description: `${cause instanceof Error ? cause.message : 'Try again.'} Or turn them on later in Settings.`,
            });
        } finally {
            setBusy(false);
        }
    }

    return (
        <section
            aria-label="Turn on notifications"
            className="flex items-center gap-x-4 py-2 ps-5 pe-3 text-sm sm:ps-8 sm:pe-5"
        >
            <span className="min-w-0 flex-1 text-muted-foreground">
                Get notified when something is shared with you
            </span>
            <div className="flex shrink-0 items-center gap-1">
                {/* Outline: the page keeps its one blue button. */}
                <Button size="xs" variant="outline" disabled={busy} onClick={() => void turnOn()}>
                    Turn on
                </Button>
                <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Close"
                    disabled={busy}
                    onClick={close}
                    className="text-muted-foreground hover:text-foreground"
                >
                    <XIcon />
                </Button>
            </div>
        </section>
    );
}
