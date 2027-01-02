import {
    onlineManager,
    QueryClient,
    QueryClientProvider,
    skipToken,
    useQuery,
} from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GroupView } from '@hushos/crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { FamilyMember } from '@/lib/families/families';
import type * as Copy from '@/lib/groups/copy';

/*
 * The family page's member lists (docs/optional-verification.md 6.9), with
 * the checks, the outbox and Continue as stand-ins: what is tested is what
 * the page asks of them, and when.
 */

const ALICE = 'a1a1a1a1-0000-4000-8000-000000000001';
const SAM = 'b2b2b2b2-0000-4000-8000-000000000002';
const ANA = 'c3c3c3c3-0000-4000-8000-000000000003';
const LEE = 'd4d4d4d4-0000-4000-8000-000000000004';

/* Whether They match was pressed: the standings say verified from then on. */
let matched = false;
/* This device can't read who this person checked. */
let unreadable = false;
const order: string[] = [];
const stageChange = vi.fn(async (..._args: unknown[]) => {
    order.push('roles');
    return { status: 'sent', outcome: { status: 'landed', sync: null } };
});
const continueMembers = vi.fn(async (..._args: unknown[]) => {
    order.push('continue');
    return {
        status: 'sent',
        outcome: { status: 'landed', sync: { status: 'accepted', view: viewWith([]) } },
    };
});
/* Let back in from their own row, over the keys just checked: null when HushOS serves other ones. */
const continueChecked = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({
    status: 'sent',
    outcome: { status: 'landed', sync: { status: 'accepted', view: viewWith([]) } },
}));
/* The pin They match makes. */
const CHECKED = { userId: SAM, pinnedAt: 'now' };
const toastAdd = vi.fn();
/* This account's settings, as the settings query reads them. */
let settingsDoc: Record<string, unknown> = { version: 2, contacts: {} };
/* Who route 16 says waits, with the roles the server keeps for their invitation. */
let waitingPeople: unknown[] = [];
/* Each read of route 16. */
const pendingReads = vi.fn();
const letInWithoutWords = vi.fn(async (..._args: unknown[]) => ({
    outcome: 'staged',
    staged: { status: 'sent', outcome: { status: 'landed', sync: null } },
}));
/* What this device's worker makes of a waiting person's invitation (invitedRolesFor). */
let invitedRoles: { roles: string[]; refused: boolean; withoutManaging?: true } = {
    roles: [],
    refused: false,
};
const invitedRolesFor = vi.fn(async (..._args: unknown[]) => invitedRoles);

vi.mock('@/components/drive/sharing/contact-flow', () => ({
    ContactFlowDialog: ({
        start,
        onResolved,
        onOpenChange,
    }: {
        start: { person: { name: string } } | null;
        onResolved?: (pin: unknown) => void;
        onOpenChange: (open: boolean) => void;
    }) =>
        start ? (
            <dialog open aria-label={`Their words: ${start.person.name}`}>
                <button
                    onClick={() => {
                        matched = true;
                        onResolved?.(CHECKED);
                        // Done: the flow closes.
                        onOpenChange(false);
                    }}
                >
                    They match
                </button>
            </dialog>
        ) : null,
}));
vi.mock('./family-check', () => ({
    FamilyCheckDialog: () => <dialog open aria-label="Family check" />,
}));
vi.mock('./remove-dialog', () => ({ RemoveDialog: () => null }));
vi.mock('./family-billing', () => ({ SeatHelp: () => null, SeatNote: () => null }));
vi.mock('@/components/drive/file-list', () => ({
    RowMenuButton: (props: Record<string, unknown>) => <button type="button" {...props} />,
}));
vi.mock('@/components/ui/toast', () => ({
    toast: { add: (...args: unknown[]) => toastAdd(...args) },
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
vi.mock('@/lib/drive/drive', () => ({ formatDay: () => '3 Nov' }));
vi.mock('@/lib/trust/contacts', () => ({
    guardRevision: () => 0,
    settingsQueryOptions: (userId: string) => ({
        queryKey: ['settings', userId],
        queryFn: async () => ({ settings: settingsDoc }),
    }),
}));
vi.mock('@/lib/families/families', () => ({
    afterFamilyChange: vi.fn(async (queryClient: { invalidateQueries: () => Promise<void> }) =>
        queryClient.invalidateQueries(),
    ),
    afterMembershipChange: vi.fn(async () => {}),
    familiesQueryOptions: (userId: string) => ({
        queryKey: ['families', userId],
        queryFn: async () => [{ id: 'g', roles: ['billing', 'members'] }],
    }),
    pendingQueryOptions: (userId: string, groupId: string) => ({
        queryKey: ['pending', userId, groupId],
        queryFn: async () => {
            pendingReads();
            return waitingPeople;
        },
    }),
    familyContext: () => ({}),
    familyKeys: {
        family: (userId: string, groupId: string) => ['family', userId, groupId],
        invitations: (userId: string, groupId: string) => ['invitations', userId, groupId],
        pending: (userId: string, groupId: string) => ['pending', userId, groupId],
    },
    firstName: (name: string) => name.split(' ')[0],
    rolesLine: () => '',
    withRole: (roles: string[], role: string, on: boolean) =>
        ['billing', 'guardian', 'members'].filter((at) => (at === role ? on : roles.includes(at))),
}));
vi.mock('@/lib/families/family-leave', () => ({ removeBlocker: () => null }));
vi.mock('@/lib/families/family-trust', () => ({
    continueMembers: (...args: unknown[]) => continueMembers(...args),
    continueChecked: (...args: unknown[]) => continueChecked(...args),
    letInWithoutWords: (...args: unknown[]) => letInWithoutWords(...args),
    invitedRolesFor: (...args: unknown[]) => invitedRolesFor(...args),
    memberStandings: async () => {
        if (unreadable) throw new Error('What this device remembers couldn’t be read.');
        return new Map([
            [SAM, matched ? 'verified' : 'not-verified'],
            [ANA, 'not-verified'],
        ]);
    },
}));
const revokeInvitation = vi.fn(async (..._args: unknown[]) => ({ revoked: true }));
vi.mock('@/lib/groups/api', () => ({
    GroupApiError: class extends Error {},
    groupsApi: { revokeInvitation: (...args: unknown[]) => revokeInvitation(...args) },
}));
vi.mock('@/lib/groups/outbox', () => ({
    dropKeptAdmission: vi.fn(),
    stageChange: (...args: unknown[]) => stageChange(...args),
}));
vi.mock('@/lib/groups/copy', async (original) => ({
    ...(await original<typeof Copy>()),
    errorCopy: (cause: Error) => cause.message,
    outcomeCopy: () => null,
}));
/* Whether this account holds a key its entry on the member list names, its earlier ones included. */
let holdsEntry: boolean | null = true;
vi.mock('@/lib/families/own-entry', () => ({
    holdsEntry: async () => {
        if (holdsEntry === null) throw new Error('no answer');
        return holdsEntry;
    },
}));
const { familySynced, forgetWords } = await import('@/lib/families/families-keys');
const { ChangedMembers, MemberList, PendingList, letInTarget, notificationIsFor } =
    await import('./members');

const person = (userId: string, name: string, roles: string[] = []): FamilyMember =>
    ({
        userId,
        name,
        email: `${name.split(' ')[0]!.toLowerCase()}@example.com`,
        state: 'active',
        roles,
    }) as unknown as FamilyMember;
const ORGANIZER = ['billing', 'guardian', 'members'];
function viewWith(managers: string[]): GroupView {
    return {
        rosterDigest: `digest-${managers.join()}`,
        policies: { sharing: 'off', standIn: null },
        ownEntryWrongAt: [],
        members: [
            { userId: ALICE, status: 'active', roles: ORGANIZER },
            { userId: SAM, status: 'active', roles: managers.includes(SAM) ? ['members'] : [] },
            { userId: ANA, status: 'active', roles: [] },
        ],
    } as unknown as GroupView;
}

/* Sam's words checked from Sam's row, and found to match. */
async function checkSam(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'More for Sam Holm' }));
    await user.click(await screen.findByRole('menuitem', { name: /^Check it’s Sam/ }));
    const words = await screen.findByRole('dialog', { name: 'Their words: Sam Holm' });
    await user.click(words.querySelector('button')!);
}

function list(
    needsCheck: string[],
    takeover?: { userId: string; readyAt: string },
    {
        view = viewWith([]),
        can,
        manager = true,
    }: { view?: GroupView; can?: object; manager?: boolean } = {},
) {
    const client = new QueryClient();
    if (can) client.setQueryData(['drive', 'capabilities'], can);
    render(
        <QueryClientProvider client={client}>
            <MemberList
                userId={ALICE}
                groupId="g"
                family="Holm family"
                members={[
                    person(ALICE, 'Alice Holm', ORGANIZER),
                    person(SAM, 'Sam Holm'),
                    person(ANA, 'Ana Holm'),
                ]}
                view={view}
                manager={manager}
                names={{ [SAM]: 'Sam', [ANA]: 'Ana' }}
                needsCheck={needsCheck}
                takeover={takeover}
            />
        </QueryClientProvider>,
    );
}

const promotedSam = () =>
    stageChange.mock.calls.some(
        ([, , op]) =>
            (op as { kind: string; userId: string; roles: string[] }).kind === 'roles' &&
            (op as { userId: string }).userId === SAM &&
            (op as { roles: string[] }).roles.includes('members'),
    );

/*
 * A manager may end a take-over by hand exactly where the app would by itself (lib/families/own-keys.ts):
 * never before this device knows whether they hold a key the member list names for them.
 */
describe('stopping a take-over by hand', () => {
    beforeEach(() => {
        forgetWords();
        holdsEntry = true;
    });
    const checked = (ownEntryWrongAt: number[]) =>
        familySynced('g', {
            status: 'accepted',
            view: { ...viewWith([]), rosterVersion: 3, ownEntryWrongAt },
            areas: [],
        } as never);
    const offered = async () => {
        const user = userEvent.setup();
        list([], { userId: SAM, readyAt: '2027-01-27T10:14:00.000Z' });
        await new Promise((done) => setTimeout(done, 50));
        await user.click(await screen.findByRole('button', { name: 'More for Sam Holm' }));
        await screen.findByRole('menuitem', { name: 'Let them manage the family' });
        return screen.queryByRole('menuitem', { name: 'Stop the takeover' }) !== null;
    };

    test('not before the family was checked here', async () => {
        expect(await offered()).toBe(false);
    });
    test('for whoever holds what the list names', async () => {
        checked([]);
        expect(await offered()).toBe(true);
    });
    test('for whoever holds an earlier identity it names', async () => {
        checked([3]);
        expect(await offered()).toBe(true);
    });
    test('not for whoever started over', async () => {
        checked([3]);
        holdsEntry = false;
        expect(await offered()).toBe(false);
    });
    test('not while the keys couldn’t be read', async () => {
        checked([3]);
        holdsEntry = null;
        expect(await offered()).toBe(false);
    });
});

/*
 * No role waits for a check (the manager rule, dropped 2026-12-01,
 * docs/optional-verification.md 3.6): Let them manage the family and Make them
 * the organizer ask only to confirm, for someone nobody checked too, and
 * nothing asks for words first.
 */
describe('giving a role', () => {
    beforeEach(() => {
        matched = false;
        stageChange.mockClear();
        continueMembers.mockClear();
        toastAdd.mockClear();
        settingsDoc = { version: 2, contacts: {} };
    });

    test('Let them manage the family, for someone nobody checked: confirmed once and signed, no check asked', async () => {
        const user = userEvent.setup();
        list([]);
        await user.click(await screen.findByRole('button', { name: 'More for Sam Holm' }));
        await user.click(
            await screen.findByRole('menuitem', { name: 'Let them manage the family' }),
        );
        const confirm = await screen.findByRole('alertdialog', {
            name: 'Let Sam manage the family?',
        });
        expect(screen.queryByText(/check it’s Sam first/i)).toBeNull();
        await user.click(within(confirm).getByRole('button', { name: 'Let them manage' }));
        await waitFor(() => expect(promotedSam()).toBe(true));
        expect(screen.queryByRole('dialog', { name: /Their words/ })).toBeNull();
        expect(screen.queryByRole('dialog', { name: 'Family check' })).toBeNull();
    });
});

/* The list decides in lib/families/stand-in.db.test.ts; here, who is offered it and what they are asked. */
describe('naming a stand-in', () => {
    const NAME = 'Make them the stand-in';
    const STOP = 'Remove as stand-in';
    const STRANGER = 'e5e5e5e5-0000-4000-8000-000000000005';
    const on = { identityV3: true };
    const viewNaming = (standIn: string | null, managers: string[] = [], unknownPolicies = false) =>
        ({
            ...viewWith(managers),
            policies: { sharing: 'off', standIn },
            unknownPolicies,
        }) as unknown as GroupView;
    const menuOfSam = async (at: Parameters<typeof list>[2]) => {
        list([], undefined, at);
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', { name: 'More for Sam Holm' }));
        await screen.findByRole('menuitem', { name: /^Check/ });
        return [NAME, STOP].filter((name) => screen.queryByRole('menuitem', { name }));
    };

    test('asked with whom they replace, then put on the list', async () => {
        stageChange.mockClear();
        expect(await menuOfSam({ view: viewNaming(ANA), can: on })).toEqual([NAME]);
        const user = userEvent.setup();
        await user.click(screen.getByRole('menuitem', { name: NAME }));
        const asked = await screen.findByRole('alertdialog', { name: 'Make Sam the stand-in?' });
        expect(asked.textContent).toContain(
            'Sam can ask to take over. If nobody who manages Holm family opens HushOS in the 30 days after that, Sam can manage it. Everyone in the family sees this. Sam replaces Ana.',
        );
        expect(stageChange).not.toHaveBeenCalled();
        await user.click(within(asked).getByRole('button', { name: 'Make stand-in' }));
        await waitFor(() => expect(stageChange).toHaveBeenCalledTimes(1));
        expect(stageChange.mock.calls[0]![2]).toEqual({
            kind: 'policies',
            policies: { standIn: SAM },
        });
    });
    test('with nobody named before, nobody is said to be replaced', async () => {
        await menuOfSam({ view: viewNaming(null), can: on });
        await userEvent.setup().click(screen.getByRole('menuitem', { name: NAME }));
        const asked = await screen.findByRole('alertdialog', { name: 'Make Sam the stand-in?' });
        expect(asked.textContent).not.toContain('replaces');
    });
    test.each([
        ['before the switch', { view: viewNaming(null), can: {} }, []],
        ['to somebody who doesn’t manage', { view: viewNaming(null), can: on, manager: false }, []],
        ['while whom they replace has no name here', { view: viewNaming(STRANGER), can: on }, []],
        ['for somebody who manages', { view: viewNaming(null, [SAM]), can: on }, []],
        ['over settings this app can’t read', { view: viewNaming(null, [], true), can: on }, []],
        ['ending it, also with the switch off', { view: viewNaming(SAM), can: {} }, [STOP]],
    ])('%s', async (_when, at, offered) => {
        expect(await menuOfSam(at)).toEqual(offered);
    });
    // What the menu asks and does is in take-over.test.tsx.
    test('one’s own row has a menu only while one is the stand-in, and it only takes over', async () => {
        list([], undefined, { view: viewNaming(SAM), can: on, manager: false });
        await screen.findByRole('button', { name: 'More for Sam Holm' });
        expect(screen.queryByRole('button', { name: 'More for Alice Holm' })).toBeNull();
        cleanup();
        list([], undefined, { view: viewNaming(ALICE), can: on, manager: false });
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', { name: 'More for Alice Holm' }));
        const items = await screen.findAllByRole('menuitem');
        expect(items.map((item) => item.textContent)).toEqual(['Take over the family']);
    });
});

/*
 * What a row says of the check. Not verified is the menu's, so nobody unchecked looks like a
 * warning; but a check this device couldn't read must not look like that calm row either, nor
 * the menu say Not verified of someone who may be verified.
 */
describe('whether a member was checked', () => {
    const row = (email: string) => document.querySelector<HTMLElement>(`[data-member="${email}"]`)!;
    beforeEach(() => {
        matched = false;
        unreadable = false;
    });

    test('someone nobody checked: nothing on the row, Not verified beside Check it’s Sam', async () => {
        const user = userEvent.setup();
        list([]);
        await user.click(await screen.findByRole('button', { name: 'More for Sam Holm' }));
        expect(
            await screen.findByRole('menuitem', { name: 'Check it’s Sam Not verified' }),
        ).toBeInTheDocument();
        expect(within(row('sam@example.com')).queryByText('Not verified')).toBeNull();
    });

    test('someone checked reads Verified on the row, and nobody else does', async () => {
        const user = userEvent.setup();
        matched = true;
        list([]);
        expect(await within(row('sam@example.com')).findByText('Verified')).toBeInTheDocument();
        expect(within(row('ana@example.com')).queryByText('Verified')).toBeNull();
        await user.click(screen.getByRole('button', { name: 'More for Sam Holm' }));
        expect(await screen.findByRole('menuitem', { name: 'Check again' })).toBeInTheDocument();
        expect(screen.queryByText('Not verified')).toBeNull();
    });

    test('checks this device can’t read are said on every other row, never as Not verified', async () => {
        const user = userEvent.setup();
        unreadable = true;
        list([]);
        expect(
            await within(row('sam@example.com')).findByText('Couldn’t check'),
        ).toBeInTheDocument();
        expect(within(row('ana@example.com')).getByText('Couldn’t check')).toBeInTheDocument();
        expect(within(row('alice@example.com')).queryByText('Couldn’t check')).toBeNull();
        await user.click(screen.getByRole('button', { name: 'More for Sam Holm' }));
        expect(await screen.findByRole('menuitem', { name: 'Check it’s Sam' })).toBeInTheDocument();
        expect(screen.queryByText('Not verified')).toBeNull();
        unreadable = false;
    });

    test('a changed account is on the row as before', async () => {
        list([SAM]);
        expect(await within(row('sam@example.com')).findByText('Account changed')).toBeVisible();
        expect(within(row('ana@example.com')).queryByText('Account changed')).toBeNull();
    });
});

/*
 * Everyone whose account changed, on one notice (6.9): named together, with
 * one Continue that lets them all back in, since no one of them can go back
 * in while another waits; Check it's Sam checks one person, and when others
 * wait too, Sam waits with them for Continue.
 */
function notice(changed: string[]) {
    const everyone = [
        person(ALICE, 'Alice Holm', ORGANIZER),
        person(SAM, 'Sam Holm'),
        person(ANA, 'Ana Holm'),
        person(LEE, 'Lee Holm'),
    ];
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ChangedMembers
                userId={ALICE}
                groupId="g"
                family="Holm family"
                members={everyone}
                view={viewWith([])}
                needsCheck={changed}
                names={{ [SAM]: 'Sam', [ANA]: 'Ana', [LEE]: 'Lee' }}
            />
        </QueryClientProvider>,
    );
}
const continuedFor = () =>
    (continueMembers.mock.calls[0]![4] as { userId: string }[]).map((member) => member.userId);

describe('the notice for accounts that changed', () => {
    beforeEach(() => {
        // Nobody checked yet: the standings read Not verified until They match.
        matched = false;
        settingsDoc = { version: 2, contacts: {} };
        continueMembers.mockClear();
        continueChecked.mockClear();
        toastAdd.mockClear();
    });

    test('names one person as the spec says it', async () => {
        notice([SAM]);
        expect(await screen.findByText('Sam’s account changed')).toBeTruthy();
        expect(
            screen.getByText(
                'This happens when someone starts their account over. Continue to give Sam the family folders again.',
            ),
        ).toBeTruthy();
    });

    test('names two, with one Continue for both', async () => {
        const user = userEvent.setup();
        notice([SAM, ANA]);
        expect(await screen.findByText('Sam’s and Ana’s accounts changed')).toBeTruthy();
        expect(
            screen.getByText(
                'This happens when someone starts their account over. Continue to give Sam and Ana the family folders again.',
            ),
        ).toBeTruthy();
        expect(screen.getAllByRole('button', { name: 'Continue' })).toHaveLength(1);
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        await waitFor(() => expect(continueMembers).toHaveBeenCalledTimes(1));
        expect(continuedFor()).toEqual([SAM, ANA]);
        await waitFor(() =>
            expect(toastAdd).toHaveBeenCalledWith(
                expect.objectContaining({ title: 'Sam and Ana have the family folders again' }),
            ),
        );
    });

    test('never says somebody who left meanwhile has the folders again', async () => {
        const user = userEvent.setup();
        notice([SAM, ANA]);
        const view = viewWith([]);
        view.members.find((member) => member.userId === ANA)!.status = 'left';
        const landed = { status: 'landed', sync: { status: 'accepted', view } };
        continueMembers.mockResolvedValueOnce({ status: 'sent', outcome: landed });
        await user.click(await screen.findByRole('button', { name: 'Continue' }));
        await waitFor(() =>
            expect(toastAdd).toHaveBeenCalledWith(
                expect.objectContaining({ title: 'Sam has the family folders again' }),
            ),
        );
    });

    test('says somebody let back in from their row left, when they did meanwhile', async () => {
        const user = userEvent.setup();
        const view = viewWith([]);
        view.members.find((member) => member.userId === SAM)!.status = 'left';
        const landed = { status: 'landed', sync: { status: 'accepted', view } };
        continueChecked.mockResolvedValueOnce({ status: 'sent', outcome: landed });
        list([SAM]);
        await checkSam(user);
        await waitFor(() =>
            expect(toastAdd).toHaveBeenCalledWith(
                expect.objectContaining({ title: 'Sam left the family' }),
            ),
        );
    });

    test('guesses nothing when the change landed and the family couldn’t be read after it', async () => {
        const user = userEvent.setup();
        const unread = { status: 'sent', outcome: { status: 'landed', sync: null } };
        const said = () => toastAdd.mock.calls.map(([toast]) => toast);
        const checking = {
            type: 'success',
            title: 'Saved. HushOS is still checking the family.',
        };
        // From the notice, a manager among them: nobody is said to be back, or to have lost the role.
        continueMembers.mockResolvedValueOnce(unread as never);
        const { unmount } = notice([SAM, ANA]);
        await user.click(await screen.findByRole('button', { name: 'Continue' }));
        await waitFor(() => expect(said()).toEqual([checking]));
        unmount();
        // From Sam's row, after They match.
        toastAdd.mockClear();
        continueChecked.mockResolvedValueOnce(unread);
        list([SAM]);
        await checkSam(user);
        await waitFor(() => expect(said()).toEqual([checking]));
    });

    test('names three, with one Continue for all of them', async () => {
        const user = userEvent.setup();
        notice([SAM, ANA, LEE]);
        expect(await screen.findByText('Sam’s, Ana’s and Lee’s accounts changed')).toBeTruthy();
        expect(
            screen.getByText(
                'This happens when someone starts their account over. Continue to give Sam, Ana and Lee the family folders again.',
            ),
        ).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        await waitFor(() => expect(continueMembers).toHaveBeenCalledTimes(1));
        expect(continuedFor()).toEqual([SAM, ANA, LEE]);
    });

    test('only Continue, at every width: Check it’s Sam is in Sam’s row menu', async () => {
        notice([SAM, ANA]);
        const shown = await screen.findByText('Sam’s and Ana’s accounts changed');
        const alert = shown.closest('[data-account-changed]')!;
        expect([...alert.querySelectorAll('button')].map((button) => button.textContent)).toEqual([
            'Continue',
        ]);
    });

    test('Check it’s Sam from the row menu checks Sam alone: with others waiting, no one is let back in yet', async () => {
        const user = userEvent.setup();
        list([SAM, ANA]);
        await checkSam(user);
        expect(continueChecked).not.toHaveBeenCalled();
        expect(continueMembers).not.toHaveBeenCalled();
    });

    test('Check it’s Sam from the row menu, when Sam is the only one, lets Sam back in', async () => {
        const user = userEvent.setup();
        list([SAM]);
        await checkSam(user);
        await waitFor(() =>
            expect(toastAdd).toHaveBeenCalledWith(
                expect.objectContaining({ title: 'Sam has the family folders again' }),
            ),
        );
        // Over the pin just made, never whatever HushOS serves by then.
        expect(continueChecked.mock.calls.map((call) => call[2])).toEqual([CHECKED]);
        expect(continueMembers).not.toHaveBeenCalled();
    });

    test('says nothing of Sam being back when Sam’s keys changed again since the check', async () => {
        const user = userEvent.setup();
        const { afterMembershipChange } = await import('@/lib/families/families');
        vi.mocked(afterMembershipChange).mockClear();
        continueChecked.mockResolvedValueOnce(null);
        list([SAM]);
        await checkSam(user);
        // The family is read again, and its notice still asks to Continue.
        await waitFor(() => expect(afterMembershipChange).toHaveBeenCalledTimes(1));
        expect(toastAdd).not.toHaveBeenCalled();
    });

    test('says somebody another manager took out first left the family', async () => {
        const user = userEvent.setup();
        const view = viewWith([]);
        view.members = view.members.filter((member) => member.userId !== SAM);
        continueMembers.mockResolvedValueOnce({ status: 'nothing', needsCheck: [], view } as never);
        notice([SAM]);
        await user.click(await screen.findByRole('button', { name: 'Continue' }));
        await waitFor(() =>
            expect(toastAdd).toHaveBeenCalledWith(
                expect.objectContaining({ title: 'Sam left the family' }),
            ),
        );
    });
});

/*
 * Let them in (6.8): the button opens a dialog that says plainly what will
 * happen, "Sam will manage the family" only when this device's worker finds
 * the invitation's signed statement gives it (never the server's roles alone),
 * and the admission is handed the invitation route 16 serves now. A
 * notification about someone waiting opens that dialog with the page.
 */
describe('Let them in', () => {
    const sam = {
        userId: SAM,
        name: 'Sam Holm',
        email: 'sam@example.com',
        roles: ['members'],
        acceptedAt: '2026-10-28T00:00:00.000Z',
        identity: { keyVersion: 1 },
        inFamily: false,
        invitation: {
            id: 'b1b1b1b1-0000-4000-8000-000000000001',
            invitedBy: ALICE,
            statement: 'st',
            signature: 'sig',
        },
    };
    const ana = {
        ...sam,
        userId: ANA,
        name: 'Ana Holm',
        email: 'ana@example.com',
        roles: [],
        acceptedAt: '2026-10-27T00:00:00.000Z',
        invitation: null,
    };
    function waiting(
        people: (typeof sam | typeof ana)[],
        opening?: string,
        onOpened: () => void = () => {},
    ) {
        waitingPeople = people;
        render(
            <QueryClientProvider client={new QueryClient()}>
                <PendingList
                    userId={ALICE}
                    groupId="g"
                    family="Holm family"
                    pending={people as never}
                    names={{ [SAM]: 'Sam', [ANA]: 'Ana' }}
                    opening={opening}
                    onOpened={onOpened}
                />
            </QueryClientProvider>,
        );
    }
    beforeEach(() => {
        letInWithoutWords.mockClear();
        invitedRolesFor.mockClear();
        invitedRoles = { roles: [], refused: false };
    });

    test('says Sam will manage the family when the statement gives it, and lets him in with his invitation', async () => {
        const user = userEvent.setup();
        invitedRoles = { roles: ['members'], refused: false };
        waiting([sam]);
        await user.click(await screen.findByRole('button', { name: 'Let them in' }));
        const dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
        expect(await within(dialog).findByText('Sam will manage the family.')).toBeTruthy();
        expect(letInWithoutWords).not.toHaveBeenCalled();
        await user.click(within(dialog).getByRole('button', { name: 'Let them in' }));
        await waitFor(() => expect(letInWithoutWords).toHaveBeenCalledTimes(1));
        expect(letInWithoutWords.mock.calls[0]![4]).toEqual({
            userId: SAM,
            email: 'sam@example.com',
            identity: { keyVersion: 1 },
            invitation: sam.invitation,
            expectRoles: ['members'],
        });
    });

    test('says nothing of managing when the statement gives nothing, whatever roles the server keeps', async () => {
        const user = userEvent.setup();
        // The server says members; the worker found no statement that holds.
        invitedRoles = { roles: [], refused: true };
        waiting([sam]);
        await user.click(await screen.findByRole('button', { name: 'Let them in' }));
        const dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
        await waitFor(() => expect(invitedRolesFor).toHaveBeenCalled());
        await waitFor(() =>
            expect(within(dialog).getByRole('button', { name: 'Let them in' })).toBeEnabled(),
        );
        expect(within(dialog).queryByText(/will manage the family/)).toBeNull();
        expect(within(dialog).queryByText(/without managing/)).toBeNull();
    });

    test('says he joins without managing where the invitation asked for it and gives nothing', async () => {
        const user = userEvent.setup();
        invitedRoles = { roles: [], refused: true, withoutManaging: true };
        waiting([sam]);
        await user.click(await screen.findByRole('button', { name: 'Let them in' }));
        const dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
        expect(
            await within(dialog).findByText('Sam joins without managing Holm family.'),
        ).toBeTruthy();
    });

    test('a notification naming Sam opens his dialog with the page, once', async () => {
        const onOpened = vi.fn();
        waiting([ana, sam], SAM, onOpened);
        expect(await screen.findByRole('alertdialog', { name: 'Let Sam in?' })).toBeTruthy();
        expect(screen.queryByRole('alertdialog', { name: 'Let Ana in?' })).toBeNull();
        expect(onOpened).toHaveBeenCalledTimes(1);
        expect(letInWithoutWords).not.toHaveBeenCalled();
    });

    test('while the family’s plan is still being read, the notification waits, and opens Sam’s dialog once Let them in is offered', async () => {
        const onOpened = vi.fn();
        waitingPeople = [sam];
        const client = new QueryClient();
        const page = (waitingForPlan: boolean) => (
            <QueryClientProvider client={client}>
                <PendingList
                    userId={ALICE}
                    groupId="g"
                    family="Holm family"
                    pending={[sam] as never}
                    names={{ [SAM]: 'Sam' }}
                    opening={SAM}
                    onOpened={onOpened}
                    waitingForPlan={waitingForPlan}
                />
            </QueryClientProvider>
        );
        const { rerender } = render(page(true));
        await screen.findByText('Can join once there’s a plan');
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(onOpened).not.toHaveBeenCalled();
        rerender(page(false));
        expect(await screen.findByRole('alertdialog', { name: 'Let Sam in?' })).toBeTruthy();
        expect(onOpened).toHaveBeenCalledTimes(1);
    });

    test('until what the invitation gives is checked, Let them in stays off; a failed check says so and offers Try again', async () => {
        const user = userEvent.setup();
        invitedRolesFor.mockRejectedValueOnce(new Error('route 6 down'));
        waiting([sam]);
        await user.click(await screen.findByRole('button', { name: 'Let them in' }));
        const dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
        expect(
            await within(dialog).findByText('HushOS couldn’t check this invitation right now.'),
        ).toBeTruthy();
        expect(within(dialog).getByRole('button', { name: 'Let them in' })).toBeDisabled();
        invitedRoles = { roles: ['members'], refused: false };
        await user.click(within(dialog).getByRole('button', { name: 'Try again' }));
        expect(await within(dialog).findByText('Sam will manage the family.')).toBeTruthy();
        await waitFor(() =>
            expect(within(dialog).getByRole('button', { name: 'Let them in' })).toBeEnabled(),
        );
        await user.click(within(dialog).getByRole('button', { name: 'Let them in' }));
        await waitFor(() => expect(letInWithoutWords).toHaveBeenCalledTimes(1));
        // The admission carries the roles the dialog showed, so one giving others isn't sent.
        expect(letInWithoutWords.mock.calls[0]![4]).toMatchObject({ expectRoles: ['members'] });
    });

    test('a notification for someone missing from the list held here asks route 16 again before giving up', async () => {
        pendingReads.mockClear();
        const onOpened = vi.fn();
        // The list this page held before Sam accepted.
        waiting([], SAM, onOpened);
        await waitFor(() => expect(onOpened).toHaveBeenCalledTimes(1));
        expect(pendingReads).toHaveBeenCalled();
        expect(pendingReads.mock.invocationCallOrder[0]!).toBeLessThan(
            onOpened.mock.invocationCallOrder[0]!,
        );
    });

    test('a read of who waits that fails keeps the notification’s ask, and one that answers opens it', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const onOpened = vi.fn();
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            pendingReads.mockImplementationOnce(() => {
                throw new Error('offline');
            });
            waitingPeople = [sam];
            // As the page has it: the list comes from the same query the ask reads again.
            function Page() {
                const { data } = useQuery({
                    queryKey: ['pending', ALICE, 'g'],
                    queryFn: skipToken,
                    initialData: [] as (typeof sam)[],
                });
                return (
                    <PendingList
                        userId={ALICE}
                        groupId="g"
                        family="Holm family"
                        pending={data as never}
                        names={{ [SAM]: 'Sam' }}
                        opening={SAM}
                        onOpened={onOpened}
                    />
                );
            }
            pendingReads.mockClear();
            render(
                <QueryClientProvider client={client}>
                    <Page />
                </QueryClientProvider>,
            );
            await waitFor(() => expect(pendingReads).toHaveBeenCalledTimes(1));
            await vi.advanceTimersByTimeAsync(100);
            expect(onOpened).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(await screen.findByRole('alertdialog', { name: 'Let Sam in?' })).toBeTruthy();
            expect(onOpened).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('opened again, what the invitation gives is checked again before anything is said or sent', async () => {
        const user = userEvent.setup();
        invitedRoles = { roles: ['members'], refused: false };
        waiting([sam]);
        await user.click(await screen.findByRole('button', { name: 'Let them in' }));
        let dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
        await within(dialog).findByText('Sam will manage the family.');
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        // Whoever signed the invitation stopped managing the family meanwhile.
        invitedRoles = { roles: [], refused: true };
        await user.click(await screen.findByRole('button', { name: 'Let them in' }));
        dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
        await waitFor(() =>
            expect(within(dialog).getByRole('button', { name: 'Let them in' })).toBeEnabled(),
        );
        expect(within(dialog).queryByText('Sam will manage the family.')).toBeNull();
        await user.click(within(dialog).getByRole('button', { name: 'Let them in' }));
        await waitFor(() => expect(letInWithoutWords).toHaveBeenCalledTimes(1));
        expect(letInWithoutWords.mock.calls[0]![4]).toMatchObject({ expectRoles: [] });
    });

    test('opened again with no connection, nothing the last opening was told is shown or sent', async () => {
        const user = userEvent.setup();
        invitedRoles = { roles: ['members'], refused: false };
        waiting([sam]);
        await user.click(await screen.findByRole('button', { name: 'Let them in' }));
        let dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
        await within(dialog).findByText('Sam will manage the family.');
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        onlineManager.setOnline(false);
        invitedRolesFor.mockRejectedValueOnce(new Error('offline'));
        try {
            await user.click(await screen.findByRole('button', { name: 'Let them in' }));
            dialog = await screen.findByRole('alertdialog', { name: 'Let Sam in?' });
            await within(dialog).findByText('HushOS couldn’t check this invitation right now.');
            expect(within(dialog).queryByText('Sam will manage the family.')).toBeNull();
            expect(within(dialog).getByRole('button', { name: 'Let them in' })).toBeDisabled();
        } finally {
            onlineManager.setOnline(true);
        }
    });

    test('a notification about another family opens nothing here; one naming no family is this one’s', () => {
        expect(notificationIsFor('g', 'h')).toBe(false);
        expect(notificationIsFor('g', 'G')).toBe(true);
        expect(notificationIsFor('g', undefined)).toBe(true);
    });

    test('one naming someone no longer waiting opens nothing; one naming nobody opens whoever waited longest', () => {
        expect(letInTarget([ana, sam] as never, LEE)).toBeNull();
        expect(letInTarget([ana, sam] as never, 'next')).toBe(ANA);
        // Someone in another family can't be let in now: the next one waiting is.
        expect(letInTarget([{ ...ana, inFamily: true }, sam] as never, 'next')).toBe(SAM);
        expect(letInTarget([] as never, 'next')).toBeNull();
        expect(letInTarget([ana, sam] as never, undefined)).toBeNull();
        expect(letInTarget([ana, sam] as never, SAM.toUpperCase().toLowerCase())).toBe(SAM);
    });
});
