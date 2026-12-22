import type { Enrollment } from '@hushos/auth/api';
import { PASSWORD_MIN_LENGTH } from '@hushos/auth/protocol';
import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import { cn } from 'cn';
import { CircleCheckIcon, FileTextIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { AuthInput, StrengthHint } from '@/components/auth/auth-input';
import {
    AuthActions,
    AuthFields,
    AuthLayout,
    AuthNote,
    authLink,
} from '@/components/auth/auth-layout';
import { NewPhrase } from '@/components/account/new-phrase';
import { PhraseGrid } from '@/components/account/recovery-phrase';
import { VerifiedEmailStep } from '@/components/auth/verified-email-step';
import { Button, buttonVariants } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { getRecoveryEnrollment } from '@/lib/auth/auth';
import { authClient } from '@/lib/auth/auth-client';
import { useTypedEarly } from '@/lib/auth/typed-early';
import { authError, newPasswordError } from '@/lib/platform/form';
import { whenPageLeaves } from '@/lib/account/new-phrase';
import { whenBrowserLocks } from '@/lib/account/show-new-phrase';
import {
    isPlainWord,
    lineFromKit,
    phraseFromKit,
    WORDS,
    wordsOf,
} from '@/lib/account/recovery-kit';
import { cue } from '@/lib/platform/sounds';

export const Route = createFileRoute('/recover/complete')({
    loader: () => getRecoveryEnrollment(),
    staleTime: 0,
    gcTime: 0,
    component: () => (
        <VerifiedEmailStep initialEnrollment={Route.useLoaderData()} purpose="recover">
            {(enrollment, onChanged) => (
                <RecoverForm enrollment={enrollment} onChanged={onChanged} />
            )}
        </VerifiedEmailStep>
    ),
});

/*
 * After the email is confirmed: the recovery kit shows the account is theirs,
 * then a new password. The kit file comes first, read on this device and never
 * uploaded; typing the 24 words is the second way, for a kit written by hand.
 */

function RecoverForm({ enrollment, onChanged }: { enrollment: Enrollment; onChanged: () => void }) {
    const router = useRouter();
    const id = useId();
    const [mode, setMode] = useState<'kit' | 'typing'>('kit');
    const [kit, setKit] = useState<{ file: string; words: string[] } | null>(null);
    const [notKit, setNotKit] = useState(false);
    const [over, setOver] = useState(false);
    const [typed, setTyped] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [tried, setTried] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    // The reset went through, or may have, and this browser was not signed in by it: the new
    // phrase is shown here, since nothing else will show it to someone who cannot sign in.
    const [made, setMade] = useState<{
        phrase: string;
        applied: true | 'unknown';
        storage: string | null;
    } | null>(null);
    // Held in this page's memory, so gone when the page is: brought back by the Back button
    // from the back-forward cache, it would otherwise show them to whoever pressed it. Gone too
    // when this browser is locked or signed out, here or in another tab, as the words a
    // rotation holds are (`keepNewPhrase`): never left on screen for whoever comes next.
    useEffect(() => {
        if (!made) return undefined;
        const leaving = whenPageLeaves(() => setMade(null));
        const locked = whenBrowserLocks(() => setMade(null));
        return () => {
            leaving();
            locked();
        };
    }, [made]);
    const count = wordsOf(typed).length;
    const words = mode === 'kit' ? (kit?.words ?? null) : wordsOf(typed);
    const ready = mode === 'kit' ? kit !== null : true;

    // A kit's words that can't be a phrase, opened for typing so the damaged one can be put right.
    function correct(line: string) {
        setKit(null);
        setTyped(line);
        setMode('typing');
    }

    // The newest choice of where the words come from: a file still being read when another is
    // chosen, or when typing begins, says nothing any more.
    const choice = useRef(0);

    async function read(file: File) {
        const mine = ++choice.current;
        setError('');
        // A kit is a few kilobytes; anything much larger isn't one.
        const text = file.size < 64 * 1024 ? await file.text() : '';
        if (mine !== choice.current) return;
        const line = lineFromKit(text);
        if (!line) {
            cue('error');
            setNotKit(true);
            setKit(null);
            return;
        }
        setNotKit(false);
        const found = phraseFromKit(text);
        if (!found) return correct(line);
        cue('success', { volume: 0.4 });
        setKit({ file: file.name, words: found });
    }
    /* The kit box: on a page the server drew, a kit can be chosen before the script is there. */
    function choose(box: HTMLInputElement) {
        const file = box.files?.[0];
        box.value = '';
        if (file) void read(file);
    }
    const early = useTypedEarly((box) => {
        if (box.type === 'file') choose(box);
    });

    const damaged = mode === 'typing' ? wordsOf(typed).findIndex((word) => !isPlainWord(word)) : -1;
    // Known as soon as it is there, so said at once; a missing word waits for the button.
    const wrongWord =
        damaged >= 0 && count === WORDS
            ? `Word ${damaged + 1}, “${wordsOf(typed)[damaged]}”, isn’t a recovery word.`
            : '';
    const errors = {
        typed:
            wrongWord ||
            (mode === 'typing' && count !== WORDS
                ? `${count < WORDS ? `${WORDS - count} ${WORDS - count === 1 ? 'word' : 'words'} missing.` : 'Too many words.'} Type all ${WORDS}, in order, with spaces between them.`
                : ''),
        password: newPasswordError(password),
        confirm: confirm === password ? '' : 'The passwords don’t match.',
    };

    const typedError = tried ? errors.typed : wrongWord;

    async function submit() {
        setTried(true);
        if (!words || errors.typed || errors.password || errors.confirm) return;
        setPending(true);
        setError('');
        try {
            const reset = await authClient.recover(enrollment, password, words.join(' '));
            cue('success');
            router.options.context.queryClient.clear();
            if (!reset.user) {
                setMade(reset);
                setPending(false);
                return;
            }
            await router.navigate({ to: '/setup/recovery-key', replace: true });
        } catch (cause) {
            cue('error');
            if ((cause as { code?: unknown }).code === 'enrollment-changed') onChanged();
            else {
                setError(authError(cause));
                setPending(false);
                // Letters, but not the list's words in an order they can have: put right by hand.
                if (
                    kit &&
                    (cause as Error).message?.startsWith('That is not a valid recovery phrase')
                )
                    correct(kit.words.join(' '));
            }
        }
    }

    const choosing = mode === 'kit' && !kit;
    if (made)
        return (
            <NewPhrase
                made={{ ...made, from: 'reset' }}
                action={
                    <Link
                        to="/login"
                        search={{
                            securityChanged: made.applied === true ? 'password' : 'uncertain',
                        }}
                        className={buttonVariants({ size: 'lg' })}
                    >
                        Continue to sign in
                    </Link>
                }
            />
        );
    return (
        <AuthLayout
            wide
            title={choosing ? 'Use your recovery kit' : 'Choose a new password'}
            art="KEYS"
            description={
                choosing
                    ? 'Your email is confirmed. Your kit shows the account is yours; then you choose a new password.'
                    : 'Resetting gives you a new recovery phrase; you’ll save it next.'
            }
        >
            <form
                ref={early}
                method="post"
                noValidate
                aria-busy={pending}
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                <AuthFields>
                    {error && <AuthNote tone="danger">{error}</AuthNote>}
                    {choosing && (
                        <>
                            {notKit && (
                                <AuthNote tone="danger">
                                    That isn’t a HushOS recovery kit. Choose
                                    hushos-recovery-kit.txt, or type the words.
                                </AuthNote>
                            )}
                            {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- dropping a file is pointer-only; the file input inside is the keyboard way */}
                            <label
                                htmlFor={`${id}-kit`}
                                onDragOver={(event) => {
                                    event.preventDefault();
                                    setOver(true);
                                }}
                                onDragLeave={() => setOver(false)}
                                onDrop={(event) => {
                                    event.preventDefault();
                                    setOver(false);
                                    const file = event.dataTransfer.files[0];
                                    if (file) void read(file);
                                }}
                                className={cn(
                                    'flex cursor-pointer flex-col items-center gap-2 rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors has-focus-visible:outline-2 has-focus-visible:outline-solid has-focus-visible:outline-ring',
                                    over
                                        ? 'border-primary bg-accent'
                                        : 'border-field hover:bg-hover',
                                )}
                            >
                                <FileTextIcon
                                    className="size-7 text-primary"
                                    strokeWidth={1.8}
                                    aria-hidden="true"
                                />
                                <span className="text-[15px] font-semibold">
                                    Use your recovery kit
                                </span>
                                <span className="text-sm">
                                    Drop <span className="font-mono">hushos-recovery-kit.txt</span>{' '}
                                    here or{' '}
                                    <span className="font-semibold text-primary underline underline-offset-4">
                                        choose the file
                                    </span>
                                    .
                                </span>
                                <span className="text-[13px] text-muted-foreground">
                                    It’s read on this device and never uploaded.
                                </span>
                                <input
                                    id={`${id}-kit`}
                                    type="file"
                                    accept=".txt,text/plain"
                                    className="sr-only"
                                    onChange={(event) => choose(event.target)}
                                />
                            </label>
                            <button
                                type="button"
                                className={cn(authLink, 'self-center text-sm')}
                                onClick={() => {
                                    choice.current++;
                                    setMode('typing');
                                }}
                            >
                                Type the 24 words instead
                            </button>
                        </>
                    )}
                    {mode === 'kit' && kit && (
                        <div className="flex flex-col gap-3">
                            <div className="flex flex-wrap items-start justify-between gap-3 rounded-md bg-success-soft px-3.5 py-3 text-sm leading-snug text-success">
                                <span className="flex items-start gap-2.5">
                                    <CircleCheckIcon
                                        className="mt-0.5 size-4 shrink-0"
                                        aria-hidden="true"
                                    />
                                    <span>
                                        <span className="font-semibold">24 of 24 words read</span>{' '}
                                        from <span className="wrap-anywhere">{kit.file}</span>
                                    </span>
                                </span>
                                <button
                                    type="button"
                                    disabled={pending}
                                    onClick={() => {
                                        setKit(null);
                                        setError('');
                                    }}
                                    className="shrink-0 cursor-pointer font-semibold text-foreground underline underline-offset-4 disabled:pointer-events-none disabled:opacity-50"
                                >
                                    Use a different kit
                                </button>
                            </div>
                            <PhraseGrid phrase={kit.words.join(' ')} />
                        </div>
                    )}
                    {mode === 'typing' && (
                        <div className="flex flex-col gap-1.5">
                            <div className="flex items-baseline justify-between">
                                <label
                                    htmlFor={`${id}-words`}
                                    className="text-[13px] font-semibold"
                                >
                                    Recovery phrase
                                </label>
                                <span
                                    className={cn(
                                        'text-[13px] tabular-nums',
                                        count === WORDS && !wrongWord
                                            ? 'text-success'
                                            : 'text-muted-foreground',
                                    )}
                                >
                                    {count} of {WORDS} words
                                </span>
                            </div>
                            <Textarea
                                id={`${id}-words`}
                                autoComplete="off"
                                autoCapitalize="none"
                                spellCheck={false}
                                value={typed}
                                disabled={pending}
                                onChange={(event) => {
                                    setTyped(event.target.value);
                                    setError('');
                                }}
                                aria-invalid={Boolean(typedError)}
                                aria-describedby={`${id}-words-note`}
                                className="min-h-24 font-mono text-[15px]"
                            />
                            <p
                                id={`${id}-words-note`}
                                role={typedError ? 'alert' : undefined}
                                className={cn(
                                    'text-[13px] wrap-anywhere',
                                    typedError ? 'text-destructive' : 'text-muted-foreground',
                                )}
                            >
                                {typedError || `All ${WORDS} words, in order.`}
                            </p>
                            <button
                                type="button"
                                disabled={pending}
                                className={cn(
                                    authLink,
                                    'self-start text-sm disabled:pointer-events-none disabled:opacity-50',
                                )}
                                onClick={() => setMode('kit')}
                            >
                                Use your recovery kit instead
                            </button>
                        </div>
                    )}
                    {ready && (
                        <>
                            <AuthInput
                                label="New password"
                                id={`${id}-password`}
                                type="password"
                                autoComplete="new-password"
                                value={password}
                                disabled={pending}
                                onChange={(event) => setPassword(event.target.value)}
                                errors={tried && errors.password ? [errors.password] : []}
                            />
                            {!(tried && errors.password) && (
                                <StrengthHint password={password} min={PASSWORD_MIN_LENGTH} />
                            )}
                            <AuthInput
                                label="Confirm new password"
                                id={`${id}-confirm`}
                                type="password"
                                autoComplete="new-password"
                                value={confirm}
                                disabled={pending}
                                onChange={(event) => setConfirm(event.target.value)}
                                errors={
                                    (tried || confirm.length >= password.length) &&
                                    confirm &&
                                    errors.confirm
                                        ? [errors.confirm]
                                        : []
                                }
                            />
                            <AuthActions
                                action={
                                    <Button type="submit" size="lg" disabled={pending}>
                                        {pending ? 'Resetting…' : 'Reset password'}
                                    </Button>
                                }
                            />
                        </>
                    )}
                </AuthFields>
            </form>
        </AuthLayout>
    );
}
