import type { AffiliatePerson, AffiliatePlace } from '@hushos/billing/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import {
    PersonMenu,
    PersonQuestions,
    usePersonActions,
} from '@/components/affiliates/person-actions';
import { Toaster } from '@/components/ui/toast';

/* What an affiliate's menu for somebody directly below them sends, and when it sends nothing. */
const server = vi.hoisted(() => ({ change: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/billing/growth-api', () => ({
    growthApi: { changePerson: server.change, removePerson: server.remove },
}));
// Asks who is signed in, which nothing here does.
vi.mock('@/lib/billing/queries', () => ({ useBillingEnabled: () => true }));
beforeEach(() => {
    server.change.mockReset().mockResolvedValue({ success: true });
    server.remove.mockReset().mockResolvedValue({ success: true });
});

const ben = {
    id: 'ben-id',
    parentId: 'me',
    name: 'Ben Okri',
    code: 'BEN20',
    url: 'https://hushos.test/go/ben',
    commissionBps: 2000,
    keepBps: 1000,
    mayBringIn: true,
    state: 'working',
    canChange: true,
    canLetAdd: true,
    canPause: true,
} as AffiliatePerson;
function Page({ person }: { person: AffiliatePerson }) {
    const actions = usePersonActions({
        id: 'me',
        commissionBps: 3000,
        people: [person],
    } as AffiliatePlace);
    return (
        <>
            <PersonMenu person={person} actions={actions} />
            <PersonQuestions actions={actions} />
            <Toaster />
        </>
    );
}
async function opened(person = ben) {
    const user = userEvent.setup();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <Page person={person} />
        </QueryClientProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'More for Ben Okri' }));
    await screen.findByRole('menuitem', { name: 'Remove' });
    return user;
}
async function pick(item: string) {
    const user = await opened();
    await user.click(screen.getByRole('menuitem', { name: item }));
    return user;
}

test('a commission goes as it was typed; one that can’t be, or is the same, doesn’t', async () => {
    const user = await pick('Change commission');
    const dialog = within(await screen.findByRole('dialog'));
    const field = dialog.getByRole('textbox', { name: 'Commission' });
    const save = dialog.getByRole('button', { name: 'Save' });
    await user.clear(field);
    await user.type(field, '31');
    await user.click(save);
    expect(dialog.getByRole('alert')).toHaveTextContent('You get 30%, so they can’t get more.');
    expect(server.change).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, '12.5');
    expect(dialog.getByText('You keep 17.5%.')).toBeInTheDocument();
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.change.mock.calls).toEqual([['ben-id', { commissionBps: 1250 }]]);
});

test('a code that is refused stays in the dialog, with why', async () => {
    server.change.mockRejectedValue(
        Object.assign(new Error('That code is taken.'), { answered: true }),
    );
    const user = await pick('Change code');
    const dialog = within(await screen.findByRole('dialog'));
    const field = dialog.getByRole('textbox', { name: 'Code' });
    await user.clear(field);
    await user.type(field, 'spring{Enter}');
    expect(await dialog.findByRole('alert')).toHaveTextContent('That code is taken.');
    expect(field).toHaveValue('spring');
    expect(server.change.mock.calls).toEqual([['ben-id', { code: 'spring' }]]);
});

test('a pause is made at once and can be undone', async () => {
    const user = await pick('Pause');
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await screen.findByText('Ben Okri resumed');
    expect(server.change.mock.calls).toEqual([
        ['ben-id', { active: false }],
        ['ben-id', { active: true }],
    ]);
});

test('somebody is removed only after the question', async () => {
    const user = await pick('Remove');
    const question = within(await screen.findByRole('alertdialog', { name: 'Remove Ben Okri?' }));
    expect(server.remove).not.toHaveBeenCalled();
    await user.click(question.getByRole('button', { name: 'Remove' }));
    await screen.findByText('Ben Okri removed');
    expect(server.remove.mock.calls).toEqual([['ben-id']]);
});

test('a pause is offered to be ended, but not an operator’s', async () => {
    await opened({ ...ben, state: 'paused' });
    screen.getByRole('menuitem', { name: 'Resume' });
    cleanup();
    await opened({ ...ben, state: 'paused', canPause: false });
    expect(screen.queryByRole('menuitem', { name: /Resume|Pause/ })).toBeNull();
});
