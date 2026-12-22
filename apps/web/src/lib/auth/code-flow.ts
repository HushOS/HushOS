import type { AuthApi } from '@hushos/auth/api';
import { createStore } from 'zustand/vanilla';
import { askingAgain, type Sent } from '@/lib/auth/link-sent';
import { authError } from '@/lib/platform/form';

/*
 * What the code step does (components/auth/code-step.tsx), apart from how it looks: checking
 * the six digits, and sending another email. One thing at a time, and an answer counts only for
 * the visit to the page that asked: the person may have gone on to another address, or away.
 */
type Coded = Sent & { handle: string };
export type CodeFlowState = {
    code: string;
    /* Said under the field. */
    wrong: string;
    /* The request failed on the way: the digits stay, and Try again sends them. */
    failed: string;
    doing: 'checking' | 'sending' | null;
    resent: boolean;
};

const DIGITS = 6;

/* What a refusal asks of the page, by its code; anything else is a request that did not get through. */
function refusal(cause: unknown) {
    const { code, status } = cause as { code?: unknown; status?: unknown };
    if (code === 'code-wrong' || code === 'code-over') return 'again';
    // `code-limited` and `code-unavailable`, and a server from before codes, which has no such route.
    if (code === 'code-limited' || code === 'code-unavailable') return 'link-only';
    return status === 404 ? 'no-codes' : null;
}

export function createCodeFlow(page: {
    /* What this tab holds now: another email replaces its handle. */
    sent: () => Coded | null;
    verifySignupCode: AuthApi['verifySignupCode'];
    sendAgain: (sent: Sent) => Promise<{ handle?: string }>;
    /* The code was right: on to the next step, with the enrollment it verified. */
    onVerified: (enrollmentId: string) => Promise<void>;
    /* Only the link will do from here, and why. */
    onLinkOnly: (sent: Sent, why: string) => void;
    cue: (name: 'success' | 'error' | 'ready') => void;
}) {
    const state = createStore<CodeFlowState>(() => ({
        code: '',
        wrong: '',
        failed: '',
        doing: null,
        resent: false,
    }));
    const set = state.setState;
    let visit = 0;
    // Kept busy while the next page loads, though this one is being left.
    let goingOn = false;

    async function check() {
        const { code, doing } = state.getState();
        const sent = page.sent();
        if (doing || !sent) return;
        if (code.length < DIGITS) {
            set({ wrong: 'Enter the six digits from the email.' });
            return;
        }
        const mine = visit;
        set({ doing: 'checking', wrong: '', failed: '' });
        try {
            const { enrollment } = await page.verifySignupCode({
                email: sent.email,
                handle: sent.handle,
                code,
            });
            if (mine !== visit) return;
            page.cue('ready');
            goingOn = true;
            await page.onVerified(enrollment.id);
        } catch (cause) {
            if (mine !== visit && !goingOn) return;
            page.cue('error');
            const kind = refusal(cause);
            if (kind === 'again') set({ code: '', wrong: authError(cause) });
            else if (kind)
                page.onLinkOnly(
                    sent,
                    kind === 'link-only'
                        ? authError(cause)
                        : 'Codes don’t work right now. Open the link in the email instead.',
                );
            else set({ failed: authError(cause) });
        } finally {
            if (mine === visit || goingOn) set({ doing: null });
            goingOn = false;
        }
    }

    async function sendAgain() {
        const sent = page.sent();
        if (state.getState().doing || !sent) return;
        const mine = visit;
        const keep = askingAgain(sent);
        // The old code's digits go now, so that what the field holds later was typed for the new one.
        set({ doing: 'sending', code: '', wrong: '', failed: '', resent: false });
        try {
            const { handle } = await page.sendAgain(sent);
            const kept = keep({ ...sent, handle });
            if (mine !== visit) return;
            set({ doing: null, resent: kept });
            if (!kept) return;
            page.cue('success');
            // Typed while this was on its way: it goes by itself, as it would have then.
            if (handle && state.getState().code.length === DIGITS) await check();
        } catch (cause) {
            if (mine !== visit) return;
            page.cue('error');
            set({ doing: null, failed: authError(cause) });
        }
    }

    return {
        state,
        type: (code: string) => set({ code, wrong: '' }),
        check,
        sendAgain,
        /* The person is going elsewhere: whatever is still on its way is no longer for this page. */
        leave() {
            visit++;
            if (!goingOn) set({ doing: null });
        },
    };
}
