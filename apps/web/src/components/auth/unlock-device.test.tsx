import { DeviceStorageUnreadable, StepFailure, TwoStepRequired } from '@hushos/auth/client';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * When this browser's device key could not be read, unlocking offers "Unlock as a new device"
 * beside "Try again". The choice belongs to the press that made it: one that fails validation
 * must leave nothing behind, or a later "Try again" would quietly register a new device.
 */
const login =
    vi.fn<
        (
            email: string,
            password: string,
            options?: { asNewDevice?: boolean; owner?: object },
        ) => Promise<void>
    >();
const answerStep = vi.fn<(answer: unknown) => Promise<void>>();
const cancelStep = vi.fn<(owner?: object) => void>();
/* Asking another device: the request it makes, and where it stands each time it is looked at. */
const askAnotherDevice =
    vi.fn<(challenge: { token: string }, purpose: string) => Promise<unknown>>();
/* The auth client's store, as far as a lock shows in it: a lock or a sign-out, here or in another tab. */
const locks = (() => {
    let state = { lockRevision: 1, locks: 0 };
    const listeners = new Set<(next: typeof state, previous: typeof state) => void>();
    return {
        subscribe(listener: (next: typeof state, previous: typeof state) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getState: () => state,
        lock() {
            const previous = state;
            state = { ...state, locks: state.locks + 1 };
            for (const listener of listeners) listener(state, previous);
        },
    };
})();
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        store: locks,
        login: (...args: Parameters<typeof login>) => login(...args),
        answerStep: (answer: unknown) => answerStep(answer),
        // The worker's own reading of a phrase being typed.
        readPhrase: async (words: string[]) =>
            (await import('@hushos/crypto/recovery')).readPhrase(words),
        // Leaving the form lets go of a sign-in waiting at its second step.
        cancelStep: (owner?: object) => cancelStep(owner),
        askAnotherDevice: (challenge: { token: string }, purpose: string) =>
            askAnotherDevice(challenge, purpose),
        canUsePasskeys: () => passkeysHere,
    },
}));
/* Whether this browser can use a passkey: it named the method to the server, or it did not. */
let passkeysHere = true;
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
const { UnlockDevice } = await import('./unlock-device');

beforeEach(() => {
    login.mockReset();
    login.mockRejectedValueOnce(new DeviceStorageUnreadable('unavailable'));
    login.mockResolvedValue(undefined);
});

async function refusedOnce() {
    const user = userEvent.setup();
    render(<UnlockDevice user={{ email: 'maya@example.com' }} />);
    const password = screen.getByLabelText('Password');
    await user.type(password, 'correct horse');
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await screen.findByRole('button', { name: 'Unlock as a new device' });
    expect(login).toHaveBeenLastCalledWith(
        'maya@example.com',
        'correct horse',
        expect.objectContaining({ asNewDevice: false }),
    );
    return { user, password };
}

/* What an unlock opens can take a while, and the form stays on screen meanwhile. */
test('the password leaves the form with the unlock, not once what it opens is done', async () => {
    login.mockReset();
    login.mockResolvedValue(undefined);
    let done!: () => void;
    const onUnlocked = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    const user = userEvent.setup();
    render(<UnlockDevice user={{ email: 'maya@example.com' }} onUnlocked={onUnlocked} />);
    const password = screen.getByLabelText('Password');
    await user.type(password, 'correct horse');
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await vi.waitFor(() => expect(onUnlocked).toHaveBeenCalledWith('correct horse'));
    expect(password).toHaveValue('');
    done();
});

describe('unlocking when the device key could not be read', () => {
    test('a new-device press that fails validation does not make the next try a new device', async () => {
        const { user, password } = await refusedOnce();
        await user.clear(password);
        await user.click(screen.getByRole('button', { name: 'Unlock as a new device' }));
        await screen.findByText('Enter your password.');
        expect(login).toHaveBeenCalledTimes(1);

        await user.type(password, 'correct horse');
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(2));
        expect(login).toHaveBeenLastCalledWith(
            'maya@example.com',
            'correct horse',
            expect.objectContaining({ asNewDevice: false }),
        );
    });

    test('the new-device press unlocks as a new device', async () => {
        const { user } = await refusedOnce();
        await user.click(screen.getByRole('button', { name: 'Unlock as a new device' }));
        await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(2));
        expect(login).toHaveBeenLastCalledWith(
            'maya@example.com',
            'correct horse',
            expect.objectContaining({ asNewDevice: true }),
        );
    });
});

/*
 * Unlocking is a sign-in, so an account with two-step sign-in can be asked for its step here
 * (a browser the account does not know). The form must ask for it in place, finish when it
 * passes, and go back to the password, with the reason, when the step is over.
 */
describe('unlocking an account that asks for a second step', () => {
    const challenge = {
        token: 'a-step-token_'.padEnd(43, 'x'),
        methods: ['totp', 'backup', 'phrase'] as ('webauthn' | 'totp' | 'backup' | 'phrase')[],
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    /* The other ways are behind one button: opens it, and presses the way named. */
    async function another(user: ReturnType<typeof userEvent.setup>, way: string) {
        await user.click(screen.getByRole('button', { name: 'Use another way' }));
        await user.click(screen.getByRole('button', { name: way }));
    }
    async function toStep(onUnlocked = vi.fn(), asked: object = challenge) {
        login.mockReset();
        login.mockRejectedValueOnce(new TwoStepRequired(asked as typeof challenge));
        answerStep.mockReset();
        // A passkey first is asked as the step opens: here its sheet is closed, which says nothing.
        if ((challenge as { methods?: string[] }).methods?.[0] === 'webauthn')
            answerStep.mockRejectedValueOnce(
                new StepFailure('wrong', 'That didn’t work. Try again, or use another way.', {
                    // Closed on this device: nothing was sent.
                    unsent: true,
                }),
            );
        const user = userEvent.setup();
        render(<UnlockDevice user={{ email: 'maya@example.com' }} onUnlocked={onUnlocked} />);
        await user.type(screen.getByLabelText('Password'), 'correct horse');
        await user.click(screen.getByRole('button', { name: 'Unlock' }));
        const code = await screen.findByLabelText('Code from your authenticator app');
        return { user, code, onUnlocked };
    }

    test('the step is asked for in place, a wrong code can be tried again, and the right one unlocks', async () => {
        const { user, code, onUnlocked } = await toStep();
        expect(screen.queryByLabelText('Password')).toBeNull();
        // Five digits never reach the server: a try is not spent on what cannot be right.
        await user.type(code, '12345{Enter}');
        await screen.findByText('Enter the 6-digit code from your authenticator app.');
        expect(answerStep).not.toHaveBeenCalled();

        answerStep.mockRejectedValueOnce(new StepFailure('wrong', 'That code didn’t work.'));
        // The sixth digit sends it: there is no button.
        expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
        await user.type(code, '6');
        await screen.findByText('That code didn’t work.');
        expect(onUnlocked).not.toHaveBeenCalled();
        // The cursor is back in the field and the wrong code gone from it: the next one can be
        // typed at once, and a screen reader is not left on nothing.
        await vi.waitFor(() => expect(code).toHaveFocus());
        expect(code).toHaveValue('');

        answerStep.mockResolvedValueOnce(undefined);
        await user.type(code, '654321');
        await vi.waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
        expect(onUnlocked).toHaveBeenCalledWith('correct horse');
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'totp', code: '654321' });
    });

    test('choosing another way moves the cursor to its field, and what the address limit refused can be sent again', async () => {
        const { user, code } = await toStep();
        await another(user, 'Recovery phrase');
        const phrase = await screen.findByLabelText('Recovery phrase');
        await vi.waitFor(() => expect(phrase).toHaveFocus());
        await another(user, 'Authenticator app');
        await vi.waitFor(() =>
            expect(screen.getByLabelText('Code from your authenticator app')).toHaveFocus(),
        );
        expect(code.isConnected).toBe(false);

        answerStep.mockRejectedValueOnce(new StepFailure('busy', 'Too many requests. Try again.'));
        const field = screen.getByLabelText('Code from your authenticator app');
        await user.type(field, '123456');
        await screen.findByText('Too many requests. Try again.');
        // The step is still here, with every way still offered.
        await user.click(screen.getByRole('button', { name: 'Use another way' }));
        expect(screen.getByRole('button', { name: 'Backup code' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Recovery phrase' })).toBeEnabled();
        // The list of ways puts the form's button away until one is chosen, or Back.
        await user.click(screen.getByRole('button', { name: 'Back' }));
        // The code was never judged: it is still there, and one press sends it again.
        answerStep.mockResolvedValueOnce(undefined);
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(answerStep).toHaveBeenCalledTimes(2));
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'totp', code: '123456' });
    });

    test('a code that was never judged keeps its Try again through another way and back', async () => {
        const { user, code } = await toStep();
        answerStep.mockRejectedValueOnce(new StepFailure('offline', 'No connection. Try again.'));
        await user.type(code, '123456');
        await screen.findByText('No connection. Try again.');
        await another(user, 'Backup code');
        // Sent unfinished, which clears what the code's own try had said.
        await user.type(await screen.findByLabelText('Backup code'), '7KQ2M{Enter}');
        await screen.findByText('Enter one of your backup codes, 10 characters.');
        await another(user, 'Authenticator app');
        expect(await screen.findByLabelText('Code from your authenticator app')).toHaveValue(
            '123456',
        );
        answerStep.mockResolvedValueOnce(undefined);
        await user.click(await screen.findByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(answerStep).toHaveBeenCalledTimes(2));
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'totp', code: '123456' });
    });

    test('a method the server cannot check is withdrawn alone: the app’s codes go, and a backup code is still offered and sent', async () => {
        const { user, code } = await toStep();
        answerStep.mockRejectedValueOnce(
            new StepFailure(
                'unavailable',
                'Two-step sign-in is unavailable on this server right now.',
            ),
        );
        await user.type(code, '123456');
        await screen.findByText('Two-step sign-in is unavailable on this server right now.');
        // The backup codes are under their own key: still offered, beside the phrase.
        const backup = await screen.findByLabelText('Backup code');
        await user.click(screen.getByRole('button', { name: 'Use another way' }));
        expect(screen.getByRole('button', { name: 'Recovery phrase' })).toBeEnabled();
        expect(screen.queryByRole('button', { name: 'Authenticator app' })).toBeNull();
        // The list of ways puts the form's button away until one is chosen, or Back.
        await user.click(screen.getByRole('button', { name: 'Back' }));
        answerStep.mockResolvedValueOnce(undefined);
        await user.type(backup, '7KQ2M-9XD4P');
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        await vi.waitFor(() =>
            expect(answerStep).toHaveBeenLastCalledWith({ kind: 'backup', code: '7KQ2M-9XD4P' }),
        );
    });

    test('too many wrong codes on an account with no phrase to offer: both code fields go, and the form says there is nothing left to try', async () => {
        // An account whose step offers no recovery phrase.
        login.mockReset();
        login.mockRejectedValueOnce(
            new TwoStepRequired({ ...challenge, methods: ['totp', 'backup'] }),
        );
        answerStep.mockReset();
        const user = userEvent.setup();
        render(<UnlockDevice user={{ email: 'maya@example.com' }} />);
        await user.type(screen.getByLabelText('Password'), 'correct horse');
        await user.click(screen.getByRole('button', { name: 'Unlock' }));
        const code = await screen.findByLabelText('Code from your authenticator app');
        answerStep.mockRejectedValueOnce(
            new StepFailure('limited', 'Too many wrong codes. Try again in 15 minutes.'),
        );
        await user.type(code, '123456');
        await screen.findByText('Too many wrong codes. Try again in 15 minutes.');
        await screen.findByText('No other way works from here right now. Try again later.');
        // No field is left that could only be refused, and nothing to send.
        await vi.waitFor(() =>
            expect(screen.queryByLabelText('Code from your authenticator app')).toBeNull(),
        );
        expect(screen.queryByLabelText('Backup code')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
    });

    test('a lock in another tab takes a typed recovery phrase off the screen and goes back to the password', async () => {
        const { user } = await toStep();
        await another(user, 'Recovery phrase');
        const phrase = await screen.findByLabelText('Recovery phrase');
        await user.type(phrase, 'abandon ability able about above');
        act(() => locks.lock());
        // The words are gone at once, even from the step that is still leaving.
        expect(screen.queryByDisplayValue(/abandon ability/)).toBeNull();
        await screen.findByText('This browser was locked. Sign in again.');
        await vi.waitFor(() => expect(screen.queryByLabelText('Recovery phrase')).toBeNull());
        expect(screen.getByLabelText('Password')).toHaveValue('');
    });

    test('leaving the page takes a typed recovery phrase with it, so the Back button cannot bring it back', async () => {
        const { user } = await toStep();
        await another(user, 'Recovery phrase');
        await user.type(
            await screen.findByLabelText('Recovery phrase'),
            'abandon ability able about above',
        );
        act(() => {
            window.dispatchEvent(new Event('pagehide'));
        });
        expect(screen.queryByDisplayValue(/abandon ability/)).toBeNull();
    });

    test('a paused app stops being offered, and a step that is over goes back to the password with the reason', async () => {
        const { user, code } = await toStep();
        answerStep.mockRejectedValueOnce(
            new StepFailure('frozen', 'Your authenticator app is paused on this device.'),
        );
        await user.type(code, '123456');
        await screen.findByText('Your authenticator app is paused on this device.');
        // The backup code field took its place and the cursor with it; the app is not among
        // the ways offered.
        const backup = await screen.findByLabelText('Backup code');
        expect(screen.queryByRole('button', { name: 'Authenticator app' })).toBeNull();
        await vi.waitFor(() => expect(backup).toHaveFocus());
        // Continue, pressed before anything is typed there: the app's code from before is
        // still in the draft, and must not go out again under a field that shows no app.
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        await screen.findByText('Enter one of your backup codes, 10 characters.');
        expect(answerStep).toHaveBeenCalledTimes(1);

        answerStep.mockRejectedValueOnce(
            new StepFailure('over', 'This sign-in timed out. Enter your password again.'),
        );
        await user.type(screen.getByLabelText('Backup code'), '7KQ2M-9XD4P');
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        await screen.findByText('This sign-in timed out. Enter your password again.');
        // What was sent is the backup code that was shown, not the app's code typed before it.
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'backup', code: '7KQ2M-9XD4P' });
        expect(screen.getByLabelText('Password')).toHaveValue('');
        expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled();
    });

    test('the form is on the page twice: the one that closes lets go of its own sign-in only, never the other’s step', async () => {
        // The locked page's form, which the person uses, and the Unlock dialog's, which they close.
        cancelStep.mockClear();
        login.mockReset();
        login.mockRejectedValueOnce(new TwoStepRequired(challenge));
        const user = userEvent.setup();
        const inline = render(<UnlockDevice user={{ email: 'maya@example.com' }} />);
        const inDialog = render(<UnlockDevice user={{ email: 'maya@example.com' }} />);
        await user.type(inline.getAllByLabelText('Password')[0]!, 'correct horse');
        await user.click(inline.getAllByRole('button', { name: 'Unlock' })[0]!);
        await inline.findByLabelText('Code from your authenticator app');
        const started = login.mock.calls[0]![2]!.owner;
        expect(started).toBeTypeOf('object');

        inDialog.unmount();
        // What the closing form lets go of is named, and it is not the other form's sign-in.
        expect(cancelStep).toHaveBeenCalledTimes(1);
        const left = cancelStep.mock.calls[0]![0];
        expect(left).toBeTypeOf('object');
        expect(left).not.toBe(started);
        // The step is still on screen, and still answerable.
        expect(inline.getByLabelText('Code from your authenticator app')).toBeVisible();

        // The form that started it does let go of it when it goes.
        inline.unmount();
        expect(cancelStep).toHaveBeenLastCalledWith(started);
    });
});

/*
 * One way to confirm (docs/two-step-design.md 12): the step opens on the account's usual way,
 * with the rest behind Use another way. A passkey is a button, and its sheet opens on the
 * press, never when the step appears. When the usual way is not on offer the form says one
 * line that names no reason.
 */
describe('the step opens on the account’s usual way', () => {
    const base = {
        token: 'a-step-token_'.padEnd(43, 'x'),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const webauthn = {
        challenge: 'Y2hhbGxlbmdl',
        rpId: 'localhost',
        timeout: 300_000,
        userVerification: 'discouraged',
        allowCredentials: [{ id: 'a2V5', type: 'public-key' }],
    };
    /* `refusal`: what the answer the step gives by itself, as it opens, comes back with. */
    async function stepWith(challenge: object, onUnlocked = vi.fn(), refusal?: StepFailure) {
        passkeysHere = true;
        login.mockReset();
        login.mockRejectedValueOnce(new TwoStepRequired({ ...base, ...challenge } as never));
        answerStep.mockReset();
        // A passkey first is asked as the step opens: here its sheet is closed, which says nothing.
        if ((challenge as { methods?: string[] }).methods?.[0] === 'webauthn')
            answerStep.mockRejectedValueOnce(
                new StepFailure('wrong', 'That didn’t work. Try again, or use another way.', {
                    // Closed on this device: nothing was sent.
                    unsent: true,
                }),
            );
        if (refusal) answerStep.mockRejectedValueOnce(refusal);
        const user = userEvent.setup();
        render(<UnlockDevice user={{ email: 'maya@example.com' }} onUnlocked={onUnlocked} />);
        await user.type(screen.getByLabelText('Password'), 'correct horse');
        await user.click(screen.getByRole('button', { name: 'Unlock' }));
        await vi.waitFor(() => expect(screen.queryByLabelText('Password')).toBeNull());
        return { user, onUnlocked };
    }

    test('an approval whose sign-in got no answer is kept and sent again, not asked for anew', async () => {
        const REQUEST = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
        askAnotherDevice.mockReset();
        askAnotherDevice.mockResolvedValue({
            requestId: REQUEST,
            qr: 'hushos-approve:x',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            // The other device has already approved by the first look.
            poll: async () => ({ state: 'approved', code: '47 river' }),
        });
        // The sign-in that follows the approval by itself reaches nobody: the network is down.
        const { user, onUnlocked } = await stepWith(
            { methods: ['device', 'backup', 'phrase'] },
            vi.fn(),
            new StepFailure('offline', 'HushOS couldn’t reach the server. Send your answer again.'),
        );
        // The step opens on another device, and asks it without a press.
        await screen.findByText(/couldn’t reach the server/);
        expect(answerStep).toHaveBeenCalledTimes(1);
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'device', requestId: REQUEST });
        // The approval is still this step's answer: nothing asks the other device again (each
        // request is one of the day's five), and the same answer is one press away.
        expect(screen.getByText('Approved on your other device')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Use another device' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Ask again' })).toBeNull();
        answerStep.mockResolvedValueOnce(undefined);
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(onUnlocked).toHaveBeenCalled());
        expect(answerStep).toHaveBeenCalledTimes(2);
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'device', requestId: REQUEST });
        expect(askAnotherDevice).toHaveBeenCalledTimes(1);
    });

    test('an approval the step refused is let go: the other device is asked afresh', async () => {
        const REQUEST = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
        askAnotherDevice.mockReset();
        askAnotherDevice.mockResolvedValue({
            requestId: REQUEST,
            qr: 'hushos-approve:x',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            poll: async () => ({ state: 'approved', code: '47 river' }),
        });
        await stepWith(
            { methods: ['device', 'backup', 'phrase'] },
            vi.fn(),
            new StepFailure('unavailable', 'Your other devices can’t confirm this right now.'),
        );
        await screen.findByText(/can’t confirm this right now/);
        // Nothing to send again: the approval is not shown as one, and no Try again offers it.
        await vi.waitFor(() =>
            expect(screen.queryByText('Approved on your other device')).toBeNull(),
        );
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
        expect(answerStep).toHaveBeenCalledTimes(1);
    });

    test('a passkey first is asked as the step opens, once; a closed sheet says nothing, and the button asks again', async () => {
        const { user, onUnlocked } = await stepWith({
            methods: ['webauthn', 'totp', 'backup', 'phrase'],
            webauthn,
        });
        await screen.findByRole('heading', { name: 'Use your passkey' });
        const press = screen.getByRole('button', { name: 'Try again' });
        // The key was asked once as the step opened. Its sheet was closed (or the browser wanted
        // a press first): no complaint, and the button is there to ask again.
        await vi.waitFor(() => expect(answerStep).toHaveBeenCalledTimes(1));
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'webauthn' });
        await vi.waitFor(() => expect(press).toBeEnabled());
        expect(screen.queryByText(/That didn’t work/)).toBeNull();
        expect(onUnlocked).not.toHaveBeenCalled();
        // No code field, and no list of other ways until it is asked for.
        expect(screen.queryByLabelText('Code from your authenticator app')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Authenticator app' })).toBeNull();
        expect(screen.queryByText('Your usual way isn’t available for this sign-in.')).toBeNull();

        // A sheet closed after a press: said here, and the same step takes the press again.
        answerStep.mockRejectedValueOnce(
            new StepFailure('wrong', 'That didn’t work. Try again, or use another way.'),
        );
        await user.click(press);
        await screen.findByText(/That didn’t work/);
        expect(onUnlocked).not.toHaveBeenCalled();
        answerStep.mockResolvedValueOnce(undefined);
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
        expect(answerStep).toHaveBeenLastCalledWith({ kind: 'webauthn' });
    });

    test('Use another way lists the rest in the server’s order, and the one chosen is what is sent', async () => {
        const { user } = await stepWith({
            methods: ['webauthn', 'totp', 'backup', 'phrase'],
            webauthn,
        });
        await user.click(await screen.findByRole('button', { name: 'Use another way' }));
        const ways = within(screen.getByRole('list', { name: 'Other ways' })).getAllByRole(
            'button',
        );
        expect(ways).toHaveLength(3);
        for (const [index, name] of [
            'Authenticator app',
            'Backup code',
            'Recovery phrase',
        ].entries())
            expect(ways[index]).toHaveAccessibleName(name);
        await user.click(screen.getByRole('button', { name: 'Backup code' }));
        answerStep.mockResolvedValueOnce(undefined);
        await user.type(await screen.findByLabelText('Backup code'), '7KQ2M-9XD4P');
        // The button is the form's own again, and the passkey is one of the other ways now.
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
        expect(screen.queryByRole('heading', { name: 'Use your passkey' })).toBeNull();
        await user.click(screen.getByRole('button', { name: 'Use another way' }));
        expect(screen.getByRole('button', { name: 'Passkey' })).toBeEnabled();
        // The list of ways puts the form's button away until one is chosen, or Back.
        await user.click(screen.getByRole('button', { name: 'Back' }));
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        await vi.waitFor(() =>
            expect(answerStep).toHaveBeenLastCalledWith({ kind: 'backup', code: '7KQ2M-9XD4P' }),
        );
    });

    test('an account whose default is its app opens on the code, though it has a passkey too', async () => {
        await stepWith({ methods: ['totp', 'webauthn', 'backup', 'phrase'], webauthn });
        expect(await screen.findByLabelText('Code from your authenticator app')).toBeVisible();
        expect(screen.getByRole('heading', { name: 'Enter your app’s code' })).toBeVisible();
        expect(screen.queryByRole('heading', { name: 'Use your passkey' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    });

    test('when the usual way is not on offer the form says so in one line that names no reason', async () => {
        await stepWith({ methods: ['totp', 'backup', 'phrase'], defaultUnavailable: true });
        const note = await screen.findByText('Your usual way isn’t available for this sign-in.');
        expect(note).toBeVisible();
        expect(note.textContent).not.toMatch(/passkey|device|paused|frozen/i);
    });

    test('a way left out of a list this browser named everything for means a newer HushOS has it; left out because this browser can’t, only the one line', async () => {
        const first = await stepWith({
            methods: ['totp', 'backup', 'phrase'],
            withheld: true,
            defaultUnavailable: true,
        });
        expect(
            await screen.findByText('Update HushOS to use your passkey or another device.'),
        ).toBeVisible();
        expect(screen.queryByText(/Your usual way/)).toBeNull();
        expect(first.user).toBeDefined();
    });

    test('a browser that can’t use passkeys is not told to update for one', async () => {
        login.mockReset();
        login.mockRejectedValueOnce(
            new TwoStepRequired({
                ...base,
                methods: ['totp', 'backup', 'phrase'],
                withheld: true,
                defaultUnavailable: true,
            } as never),
        );
        passkeysHere = false;
        const user = userEvent.setup();
        render(<UnlockDevice user={{ email: 'maya@example.com' }} />);
        await user.type(screen.getByLabelText('Password'), 'correct horse');
        await user.click(screen.getByRole('button', { name: 'Unlock' }));
        expect(
            await screen.findByText('Your usual way isn’t available for this sign-in.'),
        ).toBeVisible();
        expect(screen.queryByText(/Update HushOS/)).toBeNull();
        passkeysHere = true;
    });
});
