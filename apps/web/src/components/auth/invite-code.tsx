import type { SignupInvite, SignupInviteAnswer } from '@hushos/billing/api';
import { XIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AuthInput } from '@/components/auth/auth-input';
import { Button } from '@/components/ui/button';
import { inviteCodeIn } from '@/lib/auth/invite-code';
import { describeDiscount, getSignupInviteServerFn } from '@/lib/billing/growth';
import { formatQuota } from '@/lib/platform/format';

/*
 * The invite on sign-up's first step, one place that is one of three things: a quiet button, the
 * field it turns into, or the line that says whose invite it is and what it gives. A code is
 * checked by itself: after a paste, a pause in typing, or leaving the field. Not on every key,
 * since codes nobody here issued are looked up at Polar, under a limit (`DISCOUNT_LOOKUP_LIMIT`).
 */
const PAUSE_MS = 800;
/* The shortest code there is; less is still being typed. */
const SHORTEST = 3;

/* What a link brought: the code as it stood in the address, and what the server said of it. */
export type LinkInvite = { code: string; answer: SignupInviteAnswer };

function inviteWords(invite: SignupInvite): { who: string; what: string } {
    if (invite.kind === 'offer') return { who: invite.name, what: describeDiscount(invite.terms) };
    // A server can give nothing for an invite; then the line promises nothing.
    const what =
        Number(invite.bonusBytes) > 0
            ? `${formatQuota(invite.bonusBytes, 'en-GB')} more for you${invite.both ? ' both' : ''}`
            : '';
    return { who: `${invite.inviter} invited you`, what };
}

export function useInviteCode(link: LinkInvite | null) {
    const answer = link?.answer;
    const [found, setFound] = useState(typeof answer === 'object' ? answer : null);
    // The link's code, while the server could not say what it is: kept unseen, asked again at Continue.
    const [unsure, setUnsure] = useState(answer === 'busy' ? link!.code : null);
    const [gone, setGone] = useState(answer === 'unknown');
    const [open, setOpen] = useState(false);
    const [text, setText] = useState('');
    const [unknown, setUnknown] = useState(false);
    const [checking, setChecking] = useState(false);
    // Said to a screen reader when a check finds one; a link's line is read with the page.
    const [said, setSaid] = useState('');
    const field = useRef<HTMLInputElement>(null);
    const add = useRef<HTMLButtonElement>(null);
    const submit = useRef<HTMLButtonElement>(null);
    // Where the keyboard goes once what it was on is replaced.
    const [next, setNext] = useState<{ to: 'field' | 'add' | 'submit' } | null>(null);
    useEffect(() => {
        if (next) ({ field, add, submit })[next.to].current?.focus();
    }, [next]);

    const typed = useRef('');
    const pause = useRef<ReturnType<typeof setTimeout>>(undefined);
    useEffect(() => () => clearTimeout(pause.current), []);
    // The last code asked about: leaving the field, then Continue, is one question.
    const asked = useRef<{ code: string; answer: Promise<SignupInviteAnswer> } | null>(null);
    async function ask(code: string) {
        if (asked.current?.code !== code)
            asked.current = { code, answer: getSignupInviteServerFn({ data: { code } }) };
        const question = asked.current;
        const forget = () => {
            if (asked.current === question) asked.current = null;
        };
        try {
            const said = await question.answer;
            if (said === 'busy') forget();
            return said;
        } catch (error) {
            forget();
            throw error;
        }
    }

    function show(invite: SignupInvite) {
        const { who, what } = inviteWords(invite);
        if (document.activeElement === field.current) setNext({ to: 'submit' });
        setSaid(what ? `${who}, ${what}` : who);
        setFound(invite);
    }

    /* What the field holds, looked up and shown. Null when it has changed since. */
    async function check(value: string): Promise<SignupInviteAnswer | null> {
        clearTimeout(pause.current);
        const code = inviteCodeIn(value);
        if (!code) {
            setUnknown(true);
            return 'unknown';
        }
        setChecking(true);
        try {
            const answered = await ask(code);
            if (typed.current !== value) return null;
            if (typeof answered === 'object') show(answered);
            else setUnknown(answered === 'unknown');
            return answered;
        } finally {
            if (typed.current === value) setChecking(false);
        }
    }
    // By itself, a check that fails says nothing: Continue asks again, and that failure is shown.
    const checkQuietly = (value: string) => void check(value).catch(() => {});

    function type(value: string, pasted: boolean) {
        typed.current = value;
        setText(value);
        setUnknown(false);
        setChecking(false);
        clearTimeout(pause.current);
        if (value.trim().length < SHORTEST) return;
        if (pasted) checkQuietly(value);
        else pause.current = setTimeout(() => checkQuietly(value), PAUSE_MS);
    }

    return {
        found,
        gone: gone && !open && !found,
        open,
        text,
        unknown,
        checking,
        said,
        field,
        add,
        submit,
        type,
        start: () => {
            setOpen(true);
            setNext({ to: 'field' });
        },
        leave: () => {
            if (text.trim() && !unknown) checkQuietly(text);
        },
        remove: () => {
            typed.current = '';
            setText('');
            setFound(null);
            setSaid('');
            setOpen(false);
            setNext({ to: 'add' });
        },
        /*
         * The code to sign up with, for Continue: waits for a check under way. Undefined without
         * one, null when the field holds a code nobody knows and the form has to stop.
         */
        settle: async (): Promise<string | undefined | null> => {
            if (found) return found.code;
            if (open && text.trim()) {
                const answered = await check(text);
                if (typeof answered === 'object' && answered) return answered.code;
                // Too many asked from here to be told: it goes along, and counts if it is one.
                if (answered === 'busy') return inviteCodeIn(text) ?? undefined;
                return null;
            }
            if (!unsure) return undefined;
            const answered = await ask(unsure).catch(() => 'busy' as const);
            if (typeof answered === 'object') {
                setFound(answered);
                return answered.code;
            }
            if (answered === 'busy') return unsure;
            setUnsure(null);
            setGone(true);
            return undefined;
        },
        refuse: () => setNext({ to: 'field' }),
    };
}

export function InviteCode({
    invite,
    disabled,
}: {
    invite: ReturnType<typeof useInviteCode>;
    disabled: boolean;
}) {
    const pasted = useRef(false);
    const { found } = invite;
    return (
        <div>
            {found ? (
                <InviteLine invite={found} disabled={disabled} onRemove={invite.remove} />
            ) : invite.open ? (
                <AuthInput
                    ref={invite.field}
                    label="Invite code"
                    id="invite-code"
                    type="text"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={invite.text}
                    onPaste={() => {
                        pasted.current = true;
                    }}
                    onChange={(event) => {
                        invite.type(event.target.value, pasted.current);
                        pasted.current = false;
                    }}
                    onBlur={invite.leave}
                    errors={invite.unknown ? ['We don’t know that code.'] : []}
                    busy={invite.checking}
                    disabled={disabled}
                    // A whole message can be pasted, with the link somewhere in it.
                    maxLength={2000}
                    data-1p-ignore
                    data-lpignore="true"
                />
            ) : (
                <div className="flex flex-col items-start gap-1 text-[13px]">
                    {invite.gone && (
                        <p className="text-muted-foreground">That invite no longer works.</p>
                    )}
                    <button
                        ref={invite.add}
                        type="button"
                        disabled={disabled}
                        onClick={invite.start}
                        className="cursor-pointer font-semibold text-foreground underline underline-offset-2 hover:text-primary disabled:opacity-60 pointer-coarse:-my-3 pointer-coarse:min-h-11"
                    >
                        Add an invite code
                    </button>
                </div>
            )}
            <p aria-live="polite" className="sr-only">
                {invite.said}
            </p>
        </div>
    );
}

/* As tall as the field it takes the place of, so Continue stays under the pointer. */
function InviteLine({
    invite,
    disabled,
    onRemove,
}: {
    invite: SignupInvite;
    disabled: boolean;
    onRemove: () => void;
}) {
    const { who, what } = inviteWords(invite);
    return (
        <div
            data-invite={invite.kind}
            className="flex min-h-[70px] items-center justify-between gap-2 rounded-md bg-accent py-2 pr-1.5 pl-4 text-sm leading-snug text-accent-foreground"
        >
            {/* Breaks between the name and the gift, and the dot goes out of sight when it does. */}
            <p className="min-w-0 overflow-hidden wrap-anywhere">
                <span className="-ml-[1em] block">
                    <span className="inline-block pl-[1em] font-semibold">{who}</span>
                    {what && (
                        <span className="inline-block pl-[1em]">
                            <span className="-ml-[1em] inline-block w-[1em] text-center whitespace-pre">
                                {' · '}
                            </span>
                            {what}
                        </span>
                    )}
                </span>
            </p>
            <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Remove invite code"
                disabled={disabled}
                onClick={onRemove}
                className="shrink-0"
            >
                <XIcon aria-hidden="true" />
            </Button>
        </div>
    );
}
