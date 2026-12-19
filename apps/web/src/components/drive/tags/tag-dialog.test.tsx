import type { DriveNode, TagRegistry } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * The tag dialog opened before its list of tags is in, over the query layer and the tag rules the
 * app has: the list arrives, or fails to, when the test says, and what is saved is kept.
 */
const world = vi.hoisted(() => ({
    list: null as unknown,
    saved: [] as unknown[],
    fail: () => {},
    signedIn: true,
}));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => world.signedIn }));
vi.mock('@/lib/drive/drive', () => ({ driveError: (error: Error) => error.message }));
vi.mock('@/lib/drive/tags', () => ({
    placeTagsQueryOptions: () => ({
        queryKey: ['tags'],
        queryFn: async () => world.list,
        retry: false,
        staleTime: 0,
    }),
    saveTags: async (_place: string | null, next: unknown) => {
        world.saved.push(next);
        world.list = next;
    },
    invalidateTags: (queryClient: QueryClient) =>
        queryClient.invalidateQueries({ queryKey: ['tags'] }),
    suggestedColour: () => 'blue',
    useTagCounts: () => new Map(),
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/components/drive/tags/tag-colour', () => ({
    Swatch: () => null,
    TagColourButton: () => null,
}));
vi.mock('@tanstack/react-router', () => ({ Link: () => null }));
const { TagDialog } = await import('@/components/drive/tags/tag-dialog');

const NODE = { id: '22222222-2222-4222-8222-222222222222', name: 'trip.txt' } as DriveNode;
const registry = (...names: string[]) =>
    ({
        version: 2,
        tags: names.map((name, index) => ({
            id: `11111111-1111-4111-8111-11111111111${index}`,
            name,
            colour: 'blue',
        })),
        items: {},
    }) as unknown as TagRegistry;

beforeEach(() => {
    world.saved = [];
    world.signedIn = true;
    world.list = new Promise((resolve, reject) => {
        world.fail = () => reject(new Error('Couldn’t reach HushOS.'));
        load = (list) => {
            world.list = list;
            resolve(list);
        };
    });
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TagDialog nodes={[NODE]} open onOpenChange={() => {}} />
        </QueryClientProvider>,
    );
});
let load: (list: TagRegistry) => void = () => {};
const arrives = async (list: TagRegistry) => {
    await act(async () => load(list));
};
const box = () => screen.getByPlaceholderText<HTMLInputElement>('Find or add a tag');
const names = () => world.saved.map((list) => (list as TagRegistry).tags.map((tag) => tag.name));

test('Enter pressed before the list of tags is in adds the new tag once it is, and once only', async () => {
    const user = userEvent.setup();
    await user.type(box(), 'Holm trip{Enter}{Enter}');
    expect(world.saved).toEqual([]);
    await arrives(registry('Bills'));
    expect(await screen.findByRole('checkbox', { name: 'Holm trip' })).toBeChecked();
    expect(names()).toEqual([['Bills', 'Holm trip']]);
    expect(box().value).toBe('');
});

test('two presses before the dialog is drawn again add the tag once', async () => {
    const user = userEvent.setup();
    await arrives(registry('Bills'));
    await user.type(box(), 'Holm trip');
    await act(async () => {
        fireEvent.keyDown(box(), { key: 'Enter' });
        fireEvent.keyDown(box(), { key: 'Enter' });
    });
    expect(await screen.findByRole('checkbox', { name: 'Holm trip' })).toBeChecked();
    expect(names()).toEqual([['Bills', 'Holm trip']]);
});

test('Enter pressed before the list is in chooses a tag that turns out to be there', async () => {
    const user = userEvent.setup();
    await user.type(box(), 'bills{Enter}');
    await arrives(registry('Bills'));
    expect(await screen.findByRole('checkbox', { name: 'Bills' })).toBeChecked();
    expect(world.saved).toEqual([]);
});

test.each([
    [
        'the text was edited since',
        (user: ReturnType<typeof userEvent.setup>) => user.type(box(), 's{Backspace}'),
    ],
    ['Drive locked since', async () => void (world.signedIn = false)],
])('a press kept for the list is dropped when %s', async (_why, meanwhile) => {
    const user = userEvent.setup();
    await user.type(box(), 'Holm trip{Enter}');
    await meanwhile(user);
    await arrives(registry('Bills'));
    await screen.findByRole('button', { name: 'Add “Holm trip”' });
    expect(world.saved).toEqual([]);
    expect(box().value).toBe('Holm trip');
});

test('a press kept for a list that fails to load is not acted on when a later try brings it', async () => {
    const user = userEvent.setup();
    await user.type(box(), 'Holm trip{Enter}');
    await act(async () => world.fail());
    await screen.findByRole('alert');
    world.list = registry('Bills');
    await act(async () => void window.dispatchEvent(new Event('visibilitychange')));
    await screen.findByRole('button', { name: 'Add “Holm trip”' });
    expect(world.saved).toEqual([]);
});
