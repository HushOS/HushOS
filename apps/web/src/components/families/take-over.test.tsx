import type { GroupView } from '@hushos/crypto';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as TakingOver from '@/lib/families/taking-over';

/* What the stand-in is offered, and when. What is signed is in lib/families/taking-over.db.test.ts. */
const SAM = 'b2b2b2b2-0000-4000-8000-000000000002';
const ANA = 'c3c3c3c3-0000-4000-8000-000000000003';

let offers = true;
const askTakeover = vi.fn(async (_groupId: string): Promise<unknown> => ({}));
const stopTakeover = vi.fn(async (_groupId: string): Promise<unknown> => ({ stopped: true }));
const takeOver = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ status: 'landed' }));
const toastAdd = vi.fn();
const readAgain = vi.fn();
vi.mock('@/components/ui/toast', () => ({
    toast: { add: (...args: unknown[]) => toastAdd(...args) },
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
vi.mock('@/lib/families/families', () => ({
    afterFamilyChange: vi.fn(async () => {}),
    familyContext: () => ({}),
}));
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: {
        queryKey: ['capabilities'],
        queryFn: async () => (offers ? { identityV3: true } : {}),
    },
}));
vi.mock('@/lib/families/here', () => ({
    readTakeoverAgain: (...args: unknown[]) => readAgain(...args),
}));
vi.mock('@/lib/groups/api', async (original) => ({
    ...(await original<Record<string, unknown>>()),
    groupsApi: {
        askTakeover: (groupId: string) => askTakeover(groupId),
        stopTakeover: (groupId: string) => stopTakeover(groupId),
    },
}));
vi.mock('@/lib/families/taking-over', async (original) => ({
    ...(await original<typeof TakingOver>()),
    takeOver: (...args: unknown[]) => takeOver(...args),
}));
const { GroupApiError } = await import('@/lib/groups/api');
const { TAKEOVER_NEWS } = await import('@/lib/account/web-push');
const { takeoverEnded } = await import('@/lib/families/taking-over');
const { OwnTakeoverQuestion, TakeOverButton, TakeOverWhen, useOwnTakeover } =
    await import('./take-over');

const names = (standIn: string | null) =>
    ({ policies: { sharing: 'off', standIn }, members: [] }) as unknown as GroupView;
type Shown = { standIn?: string | null; takeover?: { userId: string; readyAt: string } };
const clients = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Row({ standIn = SAM, takeover }: Shown) {
    const own = useOwnTakeover({
        userId: SAM,
        groupId: 'g',
        family: 'Walker',
        view: names(standIn),
        takeover,
        onBusy: () => {},
    });
    return (
        <>
            {own.item && <button onClick={own.item.act}>{own.item.label}</button>}
            <OwnTakeoverQuestion own={own} family="Walker" checking={false} />
        </>
    );
}
const row = (shown: Shown = {}) =>
    render(
        <QueryClientProvider client={clients()}>
            <Row {...shown} />
        </QueryClientProvider>,
    );
const button = ({ standIn = SAM, takeover }: Shown, checking = false) =>
    render(
        <QueryClientProvider client={clients()}>
            <TakeOverButton
                userId={SAM}
                groupId="g"
                family="Walker"
                view={names(standIn)}
                takeover={takeover}
                checking={checking}
            />
        </QueryClientProvider>,
    );
const from = (ms: number, userId = SAM) => ({
    takeover: { userId, readyAt: new Date(Date.now() + ms).toISOString() },
});
const press = () => screen.queryByRole('button', { name: 'Take over' });

beforeEach(() => {
    offers = true;
    vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

/* 29 January wherever the test runs. */
const NOON = new Date(2027, 0, 29, 12).toISOString();

test('the stand-in asks once the question was answered, and a refusal says why', async () => {
    const user = userEvent.setup();
    row();
    await user.click(await screen.findByRole('button', { name: 'Take over the family' }));
    await screen.findByRole('alertdialog', { name: 'Ask to take over Walker?' });
    expect(askTakeover).not.toHaveBeenCalled();
    askTakeover.mockRejectedValueOnce(
        new GroupApiError('No.', 409, 'takeover-wait', { readyAt: NOON }),
    );
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    await waitFor(() =>
        expect(toastAdd).toHaveBeenCalledWith({
            type: 'error',
            title: 'Someone asked recently. You can ask from 29 January.',
        }),
    );
    expect(readAgain).toHaveBeenCalledTimes(1);
});

test('nothing is offered to somebody the list doesn’t name, nor by a server that takes none', async () => {
    const one = row({ standIn: ANA, ...from(-1) });
    await act(async () => {});
    expect(screen.queryByRole('button')).toBeNull();
    one.unmount();
    offers = false;
    row();
    await act(async () => {});
    expect(screen.queryByRole('button')).toBeNull();
});

test('while it runs it is taken back in one tap, whatever the server takes now', async () => {
    offers = false;
    const user = userEvent.setup();
    row(from(86_400_000));
    await user.click(screen.getByRole('button', { name: 'Cancel request' }));
    await waitFor(() => expect(stopTakeover).toHaveBeenCalledWith('g'));
    expect(askTakeover).not.toHaveBeenCalled();
    expect(toastAdd).not.toHaveBeenCalled();
});

test('the button comes at its moment on a page that stays open, and not before', async () => {
    vi.useFakeTimers();
    button(from(90_000));
    await act(() => vi.advanceTimersByTimeAsync(89_000));
    expect(press()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(press()).not.toBeNull();
});

test('the row says from when, and that they can once the day has come', async () => {
    vi.useFakeTimers({ now: new Date(2027, 0, 28, 12) });
    const { container } = render(<TakeOverWhen readyAt={NOON} />);
    expect(container).toHaveTextContent('Can take over from 29 January');
    await act(() => vi.advanceTimersByTimeAsync(86_401_000));
    expect(container).toHaveTextContent('Can take over now');
});

test('somebody who was replaced, or whose take-over isn’t theirs, has no button', async () => {
    button({ standIn: ANA, ...from(-1) });
    button(from(-1, ANA));
    button({});
    // Beside them, whose it is.
    button(from(-1));
    await screen.findAllByRole('button', { name: 'Take over' });
    // Counted once each has heard what the server takes, not as the first one shows.
    await act(() => new Promise((settled) => setTimeout(settled, 50)));
    expect(screen.getAllByRole('button', { name: 'Take over' })).toHaveLength(1);
});

test('a server that takes none any more has no button, though one’s own runs', async () => {
    offers = false;
    button(from(-1));
    await act(async () => {});
    expect(press()).toBeNull();
});

test('a newer list being checked holds the button; one tap takes over and says so', async () => {
    const user = userEvent.setup();
    const held = button(from(-1), true);
    await waitFor(() => expect(press()).toBeDisabled());
    held.unmount();
    button(from(-1));
    await user.click(await screen.findByRole('button', { name: 'Take over' }));
    await waitFor(() =>
        expect(toastAdd).toHaveBeenCalledWith({
            type: 'success',
            title: 'You now manage Walker',
        }),
    );
    expect(takeOver).toHaveBeenCalledTimes(1);
    expect(readAgain).toHaveBeenCalledTimes(1);
});

test('one sent again by itself has the list of families read, which says who manages, and is said once it is settled', () => {
    const heard = vi.fn();
    const listen = (event: Event) => heard((event as CustomEvent).detail);
    window.addEventListener(TAKEOVER_NEWS, listen);
    const ended = (outcome: unknown, manages = false) =>
        takeoverEnded(
            { groupId: 'g', family: 'Walker' } as Parameters<typeof takeoverEnded>[0],
            outcome as Parameters<typeof takeoverEnded>[1],
            manages,
        );
    ended({ status: 'pending' });
    expect(heard).not.toHaveBeenCalled();
    // Somebody else's change came first: the button is there as it was.
    ended({ status: 'stale', data: null });
    // It had landed, and somebody else stopped them managing the family since.
    ended({ status: 'landed' });
    expect(toastAdd).not.toHaveBeenCalled();
    ended({ status: 'landed' }, true);
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith({
        type: 'success',
        title: 'You now manage Walker',
    });
    expect(heard.mock.calls).toEqual([['g'], ['g'], ['g']]);
    window.removeEventListener(TAKEOVER_NEWS, listen);
});
