import { fileTypeHue } from '@hushos/drive/colour';
import { CircleCheckIcon, RotateCcwIcon, XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cn } from 'cn';
import { SheetMark } from '@/components/marks/sheet-mark';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
    sendMoreIn,
    wouldLose,
    type Sender,
    type SendItem,
    type SendState,
} from '@/lib/drive/add-page/sender';
import { heldTitle, statusLine } from '@/lib/drive/add-page/words';

/* The files of one visit, each with where it is and what can be done, under what holds all of them up. */
export function SendList({
    state,
    title,
    sender,
    children,
}: {
    state: SendState;
    title: string;
    sender: Sender;
    /* What asks for the link's new password, while the rest wait for it. */
    children?: React.ReactNode;
}) {
    const { items, pause } = state;
    const ended = pause?.why === 'gone';
    const held = ended ? [] : items.filter(({ status }) => status === 'held');
    const full = !ended && items.some(({ status }) => status === 'full');
    return (
        <section aria-labelledby="sent-files" className="flex flex-col gap-4">
            <div className="flex flex-col gap-0.5">
                <h2 id="sent-files" className="text-[17px] font-bold">
                    {title}
                </h2>
                {wouldLose(state) && (
                    <p className="text-sm text-muted-foreground">Keep this page open.</p>
                )}
            </div>
            {ended && (
                <Alert variant="warning">
                    <AlertTitle>This link no longer works</AlertTitle>
                    <AlertDescription>Ask for a new link to send the rest.</AlertDescription>
                </Alert>
            )}
            {pause?.why === 'later' && <Later until={pause.until} />}
            {pause?.why === 'password' && children}
            {full && (
                <Alert variant="warning">
                    <AlertTitle>There’s no more room here.</AlertTitle>
                    <AlertAction>
                        <Button variant="outline" onClick={() => sender.tryFull()}>
                            Try again
                        </Button>
                    </AlertAction>
                </Alert>
            )}
            {held.length > 0 && (
                <Alert variant="warning">
                    <AlertTitle className="wrap-anywhere">{heldTitle(held)}</AlertTitle>
                    <AlertAction>
                        <Button variant="outline" onClick={() => sender.sendHeld()}>
                            Send anyway
                        </Button>
                        <Button variant="ghost" onClick={() => sender.removeHeld()}>
                            Don’t send
                        </Button>
                    </AlertAction>
                </Alert>
            )}
            <ul className="overflow-hidden rounded-xl border border-rule bg-card">
                {items.map((item) => (
                    <Row key={item.id} item={item} ended={ended} sender={sender} />
                ))}
            </ul>
        </section>
    );
}

/* Counted down on this device; the files go by themselves when it is over. */
function Later({ until }: { until: number }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 5_000);
        return () => clearInterval(timer);
    }, []);
    return (
        <Alert variant="warning">
            <AlertTitle>{sendMoreIn(until, now)}</AlertTitle>
            <AlertDescription>The rest go then.</AlertDescription>
        </Alert>
    );
}

function Row({ item, ended, sender }: { item: SendItem; ended: boolean; sender: Sender }) {
    const { id, name, status } = item;
    const moving = status === 'finishing' || (!ended && status === 'sending');
    const stopped = ['failed', 'unsure', 'full', 'held'].includes(status);
    const line = statusLine(item, ended);
    const dot = name.lastIndexOf('.');
    return (
        <li className="flex min-h-16 items-center gap-3 border-t border-rule py-2.5 pr-2 pl-4 first:border-t-0">
            <SheetMark
                box={36}
                label={dot > 0 ? name.slice(dot + 1, dot + 5).toUpperCase() : ''}
                hue={fileTypeHue(name)}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="text-[15px] leading-snug font-medium wrap-anywhere">
                    <bdi>{name}</bdi>
                </p>
                {moving && (
                    <progress
                        value={item.progress}
                        max={1}
                        aria-label={`${name} progress`}
                        className="block h-1 w-full appearance-none overflow-hidden rounded-full border-0 bg-rule [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-rule [&::-webkit-progress-value]:bg-primary [&::-webkit-progress-value]:transition-[width] [&::-webkit-progress-value]:duration-300 motion-reduce:[&::-webkit-progress-value]:transition-none"
                    />
                )}
                <p
                    className={cn(
                        'text-[13px] leading-snug text-pretty tabular-nums',
                        status === 'failed' && !ended
                            ? 'text-destructive'
                            : 'text-muted-foreground',
                    )}
                >
                    {line}
                </p>
            </div>
            <div className="flex shrink-0 items-center">
                {(status === 'failed' || status === 'unsure') && !ended && (
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={
                            status === 'unsure' ? `Send ${name} again` : `Try ${name} again`
                        }
                        title={status === 'unsure' ? 'Send again' : 'Try again'}
                        onClick={() => sender.retry(id)}
                    >
                        <RotateCcwIcon />
                    </Button>
                )}
                {status === 'sent' ? (
                    <span className="flex size-9 items-center justify-center text-success pointer-coarse:size-11">
                        <CircleCheckIcon aria-hidden="true" className="size-5" />
                    </span>
                ) : ended ? null : (
                    <Button
                        variant="ghost"
                        size="icon"
                        disabled={status === 'finishing'}
                        aria-label={`${stopped ? 'Remove' : 'Cancel'} ${name}`}
                        title={stopped ? 'Remove' : 'Cancel'}
                        onClick={() => sender.remove(id)}
                    >
                        <XIcon />
                    </Button>
                )}
            </div>
        </li>
    );
}
