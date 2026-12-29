import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import type { FamilySpace } from '@/lib/families/spaces';

/*
 * A family's folders drawn from what the app-wide pass found before the page was opened: the person
 * may have lost their role, or the family its sharing, since. Nothing may be managed or shared on
 * it until the page's own check has answered.
 */
const { followed } = vi.hoisted(() => ({ followed: [] as string[] }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: 'u1' }) }));
vi.mock('@/lib/families/spaces', async () => {
    const { createContext, useContext } = await import('react');
    const Space = createContext<unknown>(null);
    return {
        FamilySpaceProvider: Space.Provider,
        useFamilySpace: () => useContext(Space),
        maySharePer: () => true,
        followFamily: (_userId: string, groupId: string) => void followed.push(groupId),
    };
});
const { FamilySpaceView } = await import('./family-space');
const { useFamilySpace } = await import('@/lib/families/spaces');

const data = {
    result: {
        status: 'accepted',
        view: { policies: { sharing: 'everyone' }, unknownPolicies: false },
        areas: [{ workspaceId: 'photos' }],
        notices: [],
    },
    notices: [],
};
beforeEach(() => void (followed.length = 0));
function spaceUnder(sync: object) {
    let space: FamilySpace | undefined;
    const Page = () => {
        space = useFamilySpace();
        return null;
    };
    render(
        <QueryClientProvider client={new QueryClient()}>
            <FamilySpaceView
                userId="u1"
                groupId="g1"
                summary={{ id: 'g1', name: 'Berg', state: 'active', roles: ['members'] } as never}
                detail={undefined}
                sync={{ isError: false, ...sync } as never}
            >
                <Page />
            </FamilySpaceView>
        </QueryClientProvider>,
    );
    return space!;
}

test('what the app-wide pass found is drawn, and nothing is managed or shared on it', () => {
    const space = spaceUnder({ data: { ...data, fromPass: true }, isPlaceholderData: true });
    expect(space.areas).toEqual(data.result.areas);
    expect(space).toMatchObject({ unchecked: true, manager: false, mayShare: false });
    // Nor is a folder let go of by it: one made since the pass would go.
    expect(followed).toEqual([]);
});

test('the page’s own check brings what this person may do', () => {
    const space = spaceUnder({ data, isPlaceholderData: false });
    expect(space).toMatchObject({ unchecked: false, manager: true, mayShare: true });
    expect(followed).toEqual(['g1']);
});

/* Told as the end is heard, before anything here is cleared; the family's own page says it the same way. */
test('a family that is over says only that this person isn’t in it', () => {
    spaceUnder({ data: { result: { status: 'wiped' }, notices: [] } });
    expect(screen.getByRole('alert').textContent).toBe('You’re not in Berg any more');
});
