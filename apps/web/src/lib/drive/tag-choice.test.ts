import { addTag, assign, emptyRegistry, tagsOf } from '@hushos/drive/client';
import { describe, expect, test } from 'vitest';
import { applyTagChoice } from './tag-choice';

function registry() {
    const first = addTag(emptyRegistry(), 'Receipts', '#70adfb');
    const second = addTag(first.registry, 'Trips', '#53c48e');
    return { list: second.registry, receipts: first.tag.id, trips: second.tag.id };
}

describe('a tag dialog’s save', () => {
    test('keeps a tag another member put on the item after the dialog opened', () => {
        const { list, receipts, trips } = registry();
        // The person checks Receipts; meanwhile another member put Trips on the same file.
        const latest = assign(list, 'file-1', [trips]);
        const saved = applyTagChoice(latest, ['file-1'], { [receipts]: 'on' });
        expect(tagsOf(saved, 'file-1').sort()).toEqual([receipts, trips].sort());
    });

    test('takes off only what was cleared, on every chosen item', () => {
        const { list, receipts, trips } = registry();
        const latest = assign(assign(list, 'a', [receipts, trips]), 'b', [receipts]);
        const saved = applyTagChoice(latest, ['a', 'b'], { [receipts]: 'off' });
        expect(tagsOf(saved, 'a')).toEqual([trips]);
        expect(tagsOf(saved, 'b')).toEqual([]);
    });

    test('a tag removed from the list meanwhile is not put back', () => {
        const { list, receipts } = registry();
        const latest = { ...list, tags: list.tags.filter((tag) => tag.id !== receipts) };
        expect(tagsOf(applyTagChoice(latest, ['a'], { [receipts]: 'on' }), 'a')).toEqual([]);
    });
});
