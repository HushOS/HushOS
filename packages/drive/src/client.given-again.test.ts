import { expect, test } from 'vitest';
import type { DriveApi, RotationWorkNode } from './api';
import { givenAgain } from './client';

/*
 * Folders a member's batch gave a dead key, as many as a removed member can leave: each needs a fresh
 * epoch and its row as the change's work has it. A server that answers each request after a while, and
 * counts them, as the real one draws epochs (consecutive, from its counter) and leaves out what it won't
 * serve.
 */
function server(latency: number) {
    let counter = 40;
    const asked: string[] = [];
    const later = <T>(value: T) => new Promise<T>((done) => setTimeout(() => done(value), latency));
    const api: Pick<DriveApi, 'allocateEpochs' | 'rotationItems'> = {
        allocateEpochs: (_ws, count) => {
            asked.push(`epochs ${count}`);
            const from = counter + 1;
            counter += count;
            return later({ from, to: counter });
        },
        rotationItems: (_ws, _root, items) => {
            asked.push(`items ${items.length}`);
            if (items.length > 200) throw new Error('The server takes at most 200 items.');
            const nodes = items
                .filter((id) => !id.startsWith('gone'))
                .map((id) => ({ id }) as RotationWorkNode);
            return later({ nodes });
        },
    };
    return { api, asked };
}

test('500 dead-key folders cost one request for the epochs and one for each 200', async () => {
    const ids = Array.from({ length: 500 }, (_, n) => `folder-${n}`);
    const { api, asked } = server(10);
    const started = performance.now();
    const { epochs, nodes } = await givenAgain(api, 'ws', 'root', ids);
    const took = performance.now() - started;
    expect(asked).toEqual(['epochs 500', 'items 200', 'items 200', 'items 100']);
    // Each its own epoch, every one fresh: none above the counter, none twice.
    expect(new Set(epochs.values()).size).toBe(500);
    expect(Math.min(...epochs.values())).toBe(41);
    expect(Math.max(...epochs.values())).toBe(540);
    expect(nodes).toHaveLength(500);
    // Four round trips, not a thousand.
    expect(took).toBeLessThan(1_000);
});

test('one the server leaves out gets no node, and is no batch’s work', async () => {
    const { api } = server(0);
    const { epochs, nodes } = await givenAgain(api, 'ws', 'root', ['a', 'gone-b', 'c']);
    expect(nodes.map(({ id }) => id)).toEqual(['a', 'c']);
    expect(epochs.size).toBe(3);
});
