import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { beforeEach, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({
    shown: [] as string[],
    admit: async (_ws: string, _onWait: (why: string) => void) => {},
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({
        admitQueued: (ws: string, onWait: (why: string) => void) => world.admit(ws, onWait),
    }),
}));
vi.mock('@/components/ui/toast', () => ({
    toast: {
        add: ({ title }: { title: string }) => (world.shown.push(title), title),
        close: (id: string) => void (world.shown = world.shown.filter((one) => one !== id)),
    },
}));
const { placeTakesWrites } = await import('@/lib/drive/queued-writes');

beforeEach(() => {
    world.shown = [];
});

test.each(['goes on', 'gives up'])(
    'a wait for a key change is said while it lasts, and no longer once it %s',
    async (how) => {
        let end!: () => void;
        const ended = new Promise<void>((resolve) => (end = resolve));
        world.admit = async (_ws, onWait) => {
            onWait(KEY_CHANGE_PENDING);
            await ended;
            if (how === 'gives up') throw new Error(KEY_CHANGE_PENDING);
        };
        const waiting = placeTakesWrites('ws').catch((error: Error) => error.message);
        expect(world.shown).toEqual(['Finishing a key change']);
        end();
        expect(await waiting).toBe(how === 'gives up' ? KEY_CHANGE_PENDING : undefined);
        expect(world.shown).toEqual([]);
    },
);
