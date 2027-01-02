import type { VersionTimeView } from '@hushos/drive/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/* Another manager, or another tab, may choose while this page is open: what is asked goes by what is kept now. */
const time = (chosen: VersionTimeView['chosen']): VersionTimeView => ({
    chosen,
    now: chosen,
    changesAt: null,
    goesAt: null,
    mayChoose: true,
});
const api = vi.hoisted(() => ({
    versionTime: vi.fn(),
    shorterVersionTime: vi.fn(),
    chooseVersionTime: vi.fn(),
}));
const toasts = vi.hoisted(() => vi.fn());
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/auth/auth-view', () => ({ useAuthView: () => 'me' }));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/components/ui/toast', () => ({ toast: { add: toasts } }));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: api }));
vi.mock('@/lib/drive/drive', () => ({
    driveClient: { chooseVersionTime: api.chooseVersionTime },
    driveError: (error: Error) => error.message,
    stillWanted: () => undefined,
    versionTimeQueryOptions: () => ({
        queryKey: ['time'],
        queryFn: () => api.versionTime(),
        retry: false,
    }),
    formatBytes: String,
    formatDay: String,
    formatTime: String,
    formatWhen: String,
}));
const { VersionTimeSetting } = await import('./version-time');

beforeEach(() => {
    vi.resetAllMocks();
    api.shorterVersionTime.mockResolvedValue({ goes: { versions: 3, bytes: '0' } });
});
afterEach(cleanup);

/* The page as it was read, with `chosen`. */
async function page(chosen: VersionTimeView['chosen']) {
    const queryClient = new QueryClient();
    api.versionTime.mockResolvedValue(time(chosen));
    render(
        <QueryClientProvider client={queryClient}>
            <VersionTimeSetting workspaceId="w" />
        </QueryClientProvider>,
    );
    await pressed(chosen);
    return queryClient;
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
/* Shown as the one chosen, with nothing on its way. */
const pressed = (name: string) =>
    waitFor(() => {
        const at = screen.getByRole<HTMLButtonElement>('button', { name });
        expect([at.getAttribute('aria-pressed'), at.disabled]).toEqual(['true', false]);
    });

test('a time shorter than what is kept now is asked about, whatever the page read before', async () => {
    await page('30 days');
    api.versionTime.mockResolvedValue(time('10 years'));
    press('1 year');
    await screen.findByText(/^3 versions older than 1 year go from tomorrow/);
    expect(api.chooseVersionTime).not.toHaveBeenCalled();
    // Chosen anew while the question stood: the server refuses, and what it says now is shown.
    api.chooseVersionTime.mockRejectedValue(
        Object.assign(new Error('Choose again.'), { code: 'stale', status: 409 }),
    );
    api.versionTime.mockResolvedValue(time('30 days'));
    press('Keep for 1 year');
    await pressed('30 days');
    expect(toasts).toHaveBeenCalledOnce();
    expect(api.chooseVersionTime).toHaveBeenCalledOnce();
    expect(api.chooseVersionTime.mock.lastCall!.slice(0, 3)).toEqual(['w', '1 year', '10 years']);
});

test('nothing is saved without an answer, nor what is chosen already', async () => {
    await page('1 year');
    api.versionTime.mockRejectedValueOnce(new Error('No answer.'));
    press('10 years');
    await waitFor(() => expect(toasts).toHaveBeenCalledOnce());
    await pressed('1 year');

    api.versionTime.mockResolvedValue(time('10 years'));
    press('10 years');
    await pressed('10 years');
    expect(toasts).toHaveBeenCalledOnce();
    expect(api.chooseVersionTime).not.toHaveBeenCalled();
});

const unanswered = () => Object.assign(new Error('No answer.'), { unanswered: true });

test.each([
    ['as the pick read it', false, '30 days'],
    ['as an older read left it, which came in between', true, '10 years'],
] as const)('a choice nobody answered isn’t taken as made: %s', async (_, between, left) => {
    const queryClient = await page('10 years');
    api.versionTime.mockRejectedValue(unanswered()).mockImplementationOnce(async () => {
        await new Promise((done) => setTimeout(done, 5));
        if (between) queryClient.setQueryData(['time'], time('10 years'));
        return time('30 days');
    });
    api.chooseVersionTime.mockRejectedValue(unanswered());
    press('10 years');
    await waitFor(() => expect(toasts).toHaveBeenCalledOnce());
    await pressed(left);
});

test('whoever may not see it any more keeps nothing of it, nor gets it from a read from before', async () => {
    const queryClient = await page('1 year');
    let answer: (time: VersionTimeView) => void = () => {};
    api.versionTime
        .mockRejectedValue(unanswered())
        .mockReturnValueOnce(
            new Promise((done) => {
                answer = done;
            }),
        )
        .mockRejectedValueOnce(Object.assign(new Error('No.'), { code: 'not-found', status: 404 }));
    void queryClient.invalidateQueries({ queryKey: ['time'] });
    press('10 years');
    const gone = () => expect(screen.queryByRole('button', { name: '1 year' })).toBeNull();
    await waitFor(gone);
    answer(time('1 year'));
    await new Promise((done) => setTimeout(done, 20));
    gone();
});

test('a read from before a choice, answered after it, says nothing any more', async () => {
    const queryClient = await page('1 year');
    let answer: (time: VersionTimeView) => void = () => {};
    api.chooseVersionTime.mockImplementation(async () => {
        // The page reads it again just before the server has the choice.
        api.versionTime.mockReturnValueOnce(
            new Promise((done) => {
                answer = done;
            }),
        );
        void queryClient.invalidateQueries({ queryKey: ['time'] });
        return time('10 years');
    });
    press('10 years');
    await pressed('10 years');
    answer(time('1 year'));
    await new Promise((done) => setTimeout(done, 20));
    await pressed('10 years');
});
