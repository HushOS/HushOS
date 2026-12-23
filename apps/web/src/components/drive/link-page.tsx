import { useId, useState, useSyncExternalStore } from 'react';
import { PasswordInput } from '@/components/auth/password-input';
import { Spinner } from '@/components/shared/motion';
import { Cover } from '@/components/site/cover';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/*
 * What the pages of links share, before a link has opened: one that shows something (/s/<token>) and
 * one that takes files (/add/<token>).
 */

/*
 * The part of the address after the #, which is the key: null for none, undefined until it can be
 * read. It is read on the client only: the server never sees it and renders a spinner.
 */
export function useLinkSecret() {
    return useSyncExternalStore(
        (onChange) => {
            window.addEventListener('hashchange', onChange);
            return () => window.removeEventListener('hashchange', onChange);
        },
        () => window.location.hash.slice(1) || null,
        () => undefined,
    );
}

/* A link's state on its own: what happened, what to do. No mark above it (DESIGN.md). */
export function LinkCard({ children }: { children: React.ReactNode }) {
    return (
        <div className="flex flex-1 items-center justify-center px-4 py-16 sm:px-8">
            <div className="flex w-full max-w-[440px] flex-col items-center gap-3 rounded-2xl border border-rule bg-card p-8 text-center shadow-sm">
                {children}
            </div>
        </div>
    );
}

export function LinkOpening() {
    return (
        <LinkCard>
            <Spinner className="size-6 text-primary" />
            <h1 className="text-[22px] font-extrabold tracking-[-0.02em]">Opening the link</h1>
        </LinkCard>
    );
}

/* Every reason alike: never made, turned off, past its date. */
export function LinkGone() {
    return (
        <LinkCard>
            <h1 className="text-[22px] font-extrabold tracking-[-0.02em]">
                This link no longer works
            </h1>
            <p className="text-sm text-muted-foreground">
                It was turned off or has ended. Ask for a new link.
            </p>
        </LinkCard>
    );
}

/*
 * The link arrived without the part after the #. That part is the key, and
 * some people send it separately on purpose: a box takes it, or the whole link,
 * and putting it in the address opens the link as if it had been whole.
 */
export function LinkIncomplete() {
    const id = useId();
    const [value, setValue] = useState('');
    const key = value.trim().replace(/^.*#/, '');
    return (
        <LinkCard>
            <h1 className="text-[22px] font-extrabold tracking-[-0.02em]">
                This link is incomplete
            </h1>
            <p className="text-sm text-muted-foreground">
                The end of the link is missing. Paste the whole link.
            </p>
            <form
                method="post"
                className="flex w-full gap-2 pt-2 text-left"
                onSubmit={(event) => {
                    event.preventDefault();
                    // In place of this entry: Back would take the key off a page that is open by then.
                    if (key) window.location.replace(`#${key}`);
                }}
            >
                <label htmlFor={id} className="sr-only">
                    The whole link
                </label>
                <Input
                    id={id}
                    className="flex-1 text-[15px]"
                    value={value}
                    onChange={(event) => setValue(event.target.value)}
                    placeholder="Paste the whole link"
                    autoComplete="off"
                    spellCheck={false}
                />
                <Button type="submit" size="lg" disabled={!key}>
                    Open
                </Button>
            </form>
        </LinkCard>
    );
}

export function LinkPassword({
    ask,
    pending,
    error,
    onOpen,
}: {
    /* Whom to ask for it. */
    ask: string;
    pending: boolean;
    error: string;
    onOpen: (password: string) => void;
}) {
    return (
        <LinkCard>
            <h1 className="text-[22px] font-extrabold tracking-[-0.02em]">
                This link has a password
            </h1>
            <p className="text-sm text-muted-foreground">{ask}</p>
            <div className="w-full pt-2">
                <LinkPasswordForm pending={pending} error={error} onOpen={onOpen} />
            </div>
        </LinkCard>
    );
}

export function LinkPasswordForm({
    pending,
    error,
    onOpen,
}: {
    pending: boolean;
    error: string;
    onOpen: (password: string) => void;
}) {
    const id = useId();
    const [password, setPassword] = useState('');
    return (
        <form
            method="post"
            className="flex w-full flex-col gap-3 text-left"
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                if (password) onOpen(password);
            }}
        >
            <div className="flex flex-col gap-1.5">
                <label htmlFor={id} className="text-[13px] font-semibold">
                    Password
                </label>
                <PasswordInput
                    id={id}
                    autoComplete="off"
                    aria-invalid={Boolean(error) || undefined}
                    aria-describedby={error ? `${id}-error` : undefined}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="w-full text-[15px]"
                />
                {error && (
                    <p id={`${id}-error`} role="alert" className="text-[13px] text-destructive">
                        {error}
                    </p>
                )}
            </div>
            <Button type="submit" size="lg" disabled={pending || !password}>
                {pending ? 'Opening…' : 'Open'}
            </Button>
        </form>
    );
}

/*
 * The sign-in pages' panel (DESIGN.md → Dither) while a link waits for its password, the one step a
 * person stays on; a link without one opens straight away, and a panel there would only flash.
 * Hidden in high contrast and under 5:4.
 */
export function LinkPanel({ word }: { word: string }) {
    return (
        <aside
            aria-hidden="true"
            className="dither-panel sticky top-0 hidden h-svh shrink-0 basis-[38%] lg:block"
        >
            <Cover word={word} tone="blue" seed="shared" cols={40} rows={64} dither fill />
        </aside>
    );
}
