import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({ shown: [] as string[], made: 0 }));
vi.mock('@/components/ui/toast', () => ({
    toast: {
        add: ({ title }: { title: string }) => {
            const id = `${title} ${++world.made}`;
            world.shown.push(id);
            return id;
        },
        close: (id: string) => void (world.shown = world.shown.filter((one) => one !== id)),
    },
}));
const { sayWaiting } = await import('@/lib/drive/wait-notice');

const settled = () => new Promise((resolve) => setImmediate(resolve));

test('several writes waiting for one key change are said once, until the last of them goes', async () => {
    const first = sayWaiting(KEY_CHANGE_PENDING);
    const second = sayWaiting(KEY_CHANGE_PENDING);
    await vi.waitFor(() => expect(world.shown).toEqual(['Finishing a key change 1']));
    first();
    first();
    await settled();
    expect(world.shown).toEqual(['Finishing a key change 1']);
    second();
    await vi.waitFor(() => expect(world.shown).toEqual([]));
    // Said again for the next one.
    const third = sayWaiting(KEY_CHANGE_PENDING);
    await vi.waitFor(() => expect(world.shown).toEqual(['Finishing a key change 2']));
    third();
    await vi.waitFor(() => expect(world.shown).toEqual([]));
});
