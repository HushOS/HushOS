import { cn } from 'cn';
import { CheckIcon } from 'lucide-react';
import { m } from 'motion/react';
import { type ComponentProps, useEffect, useState } from 'react';
import { IconSwap, useStill } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { cue } from '@/lib/platform/sounds';

const spring = { type: 'spring', duration: 0.35, bounce: 0 } as const;

/* The copy glyph folds away while the check draws itself: one gesture, not two icons. */
export function CopyCheckIcon({ done, className = '' }: { done: boolean; className?: string }) {
    const still = useStill();
    return (
        <svg
            // Without the animation engine each of the two is drawn anew, as it ends.
            key={still ? String(done) : undefined}
            className={className}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <m.rect
                x="9"
                y="9"
                width="13"
                height="13"
                rx="2"
                style={{ transformOrigin: '15.5px 15.5px' }}
                initial={still ? false : undefined}
                animate={done ? { opacity: 0, scale: 0.4 } : { opacity: 1, scale: 1 }}
                transition={spring}
            />
            <m.path
                d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"
                style={{ transformOrigin: '8px 8px' }}
                initial={still ? false : undefined}
                animate={done ? { opacity: 0, scale: 0.4 } : { opacity: 1, scale: 1 }}
                transition={spring}
            />
            <m.path
                d="M4 12.5 9.5 18 20 6.5"
                initial={false}
                animate={done ? { pathLength: 1, opacity: 1 } : { pathLength: 0, opacity: 0 }}
                transition={{ pathLength: spring, opacity: { duration: 0.1 } }}
            />
        </svg>
    );
}

/* Copies, then says so for a moment. */
function useCopied(value: string) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 1_600);
        return () => window.clearTimeout(timer);
    }, [copied]);
    async function copy() {
        try {
            await navigator.clipboard.writeText(value);
            cue('success', { volume: 0.4 });
            setCopied(true);
            return true;
        } catch {
            cue('error');
            return false;
        }
    }
    return { copied, copy };
}

/* A small copy affordance beside a value (IDs, emails, phrases). */
export function CopyButton({
    value,
    label,
    className = '',
}: {
    value: string;
    label: string;
    className?: string;
}) {
    const { copied, copy } = useCopied(value);
    return (
        <button
            type="button"
            onClick={() => void copy()}
            aria-label={copied ? 'Copied' : label}
            title={label}
            className={`grid size-8 shrink-0 cursor-pointer place-items-center rounded-md border border-input bg-card text-muted-foreground transition-colors hover:bg-hover hover:text-foreground ${copied ? 'text-success' : ''} ${className}`}
        >
            <CopyCheckIcon done={copied} className="size-3.5" />
        </button>
    );
}

/*
 * A button's words that turn into a check for a moment, in place. The words keep their room while
 * the check stands in for them, so nothing beside the button moves.
 */
export function DoneSwap({ done, children }: { done: boolean; children: string }) {
    return (
        <span className="grid place-items-center *:col-start-1 *:row-start-1">
            <span aria-hidden="true" className="invisible">
                {children}
            </span>
            <IconSwap id={done ? 'done' : 'words'}>
                {done ? <CheckIcon strokeWidth={2.5} /> : children}
            </IconSwap>
        </span>
    );
}

/* A row's Copy: its value's own button, in the column of the others. `text` is what it says. */
export function CopyRowButton({
    value,
    label,
    text = 'Copy',
    className,
    ...props
}: { value: string; label: string; text?: string } & Pick<
    ComponentProps<typeof Button>,
    'variant' | 'size' | 'className'
>) {
    const { copied, copy } = useCopied(value);
    return (
        <Button
            type="button"
            variant="outline"
            {...props}
            className={cn('min-w-20', className)}
            aria-label={copied ? 'Copied' : `Copy ${label}`}
            onClick={() =>
                void copy().then((done) => {
                    if (done) return;
                    toast.add({
                        type: 'error',
                        title: 'Copy failed',
                        description: 'Select the value and copy it instead.',
                    });
                })
            }
        >
            <DoneSwap done={copied}>{text}</DoneSwap>
        </Button>
    );
}
