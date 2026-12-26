import { act, renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';
import { useFamilyNotices } from '@/components/families/family-alerts';
import { familyContext } from '@/lib/families/families';
import type { GroupNotice } from '@/lib/groups/context';

/*
 * A change signed here lands with a folder's tags it couldn't open, whoever asked for it. Fails if the family's
 * page doesn't say so, says it twice, or another family's page does.
 */
test('the family’s page says which documents a change made here left empty', () => {
    const at = { kind: 'documents-cleared', workspaceId: 'w1', document: 'tags' } as const;
    const kept: GroupNotice = { kind: 'changes-lost', groupId: 'g1', count: 1 };
    const page = renderHook(() => useFamilyNotices('g1', [[kept, at], undefined]));
    const other = renderHook(() => useFamilyNotices('g2', []));
    const ctx = familyContext('someone');
    act(() => ctx.documentsCleared!('g1', [at]));
    act(() => ctx.documentsCleared!('g1', [at, { ...at, document: 'attributes' }]));
    expect(page.result.current).toEqual([kept, at, { ...at, document: 'attributes' }]);
    expect(other.result.current).toEqual([]);
});
