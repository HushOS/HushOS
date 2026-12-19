import { renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

/* Manage tags' counts for a family folder, over the registry of the ones open on this device. */
const world = vi.hoisted(() => ({ open: false }));
const client = { settling: () => false };
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => client,
    driveClient: client,
    driveKeys: { all: ['drive'] },
    groupOfSpace: () => (world.open ? 'holm' : null),
    refuseChange: () => null,
    useCatalogueState: () => ({ phase: 'ready' }),
}));
const { useTagCountsSettling } = await import('@/lib/drive/tags');

test('counts of a family folder not open here are no last word, and are once it is', () => {
    expect(renderHook(() => useTagCountsSettling('photos')).result.current).toBe(true);
    world.open = true;
    expect(renderHook(() => useTagCountsSettling('photos')).result.current).toBe(false);
});
