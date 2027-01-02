import type { DriveNode } from '@hushos/drive/client';
import type { NodeIntegrity } from '@hushos/drive/trust';
import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { createLookedAt } from './looked-at';

const unasked: NodeIntegrity = {
    metadata: 'verified',
    version: 'unchecked',
    waits: { metadata: null, version: 'unasked' },
};
/* Nothing of it ever comes. */
const lookedAt = createLookedAt(() => ({
    ask: () => new Promise<void>(() => {}),
    judge: async () => ({ checks: unasked, whole: false }),
    whole: () => false,
}));
vi.mock('@/lib/drive/drive', () => ({
    get lookedAt() {
        return lookedAt;
    },
}));
const { useLookAt } = await import('./use-looked-at');

test('a file closed before its check is over waits again from the first moment it is opened again', () => {
    vi.useFakeTimers();
    const signer = { id: 'maya', name: 'Maya' };
    const file = {
        id: 'file',
        workspaceId: 'drive',
        metadataSigner: signer,
        currentVersion: { id: 'one', signature: 'A'.repeat(102), signer },
        integrity: unasked,
    } as unknown as DriveNode;
    // Every render counts: the viewer leaves on screen what one of them let through.
    const waited: boolean[] = [];
    const { rerender } = renderHook(
        ({ open }) => {
            const { waiting } = useLookAt(open ? file : null);
            if (open) waited.push(waiting);
        },
        { initialProps: { open: true } },
    );
    rerender({ open: false });
    rerender({ open: true });
    expect(waited).not.toContain(false);
    // Ten seconds later it is shown all the same.
    act(() => void vi.advanceTimersByTime(10_000));
    expect(waited.at(-1)).toBe(false);
    vi.useRealTimers();
});
