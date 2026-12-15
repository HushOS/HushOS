import { expect, test } from 'vitest';
import { gridShape, rowHeight } from './virtual-list';

/*
 * A folder that holds only pending rows (a batch on its way into an empty folder) is measured by
 * them: the grid's columns and a tile's height, a row's height, rather than the estimate of two
 * columns, which would draw the wrong range and leave gaps as it scrolls.
 */
function drawn(tag: 'li' | 'tr', height: number) {
    const item = document.createElement(tag);
    item.dataset.pendingRow = 'pending:upload:u1';
    item.getBoundingClientRect = () => ({ height }) as DOMRect;
    return item;
}

test('a grid of pending tiles is measured by them', () => {
    const grid = document.createElement('ul');
    grid.style.setProperty('grid-template-columns', '160px 160px 160px 160px 160px');
    grid.style.setProperty('row-gap', '12px');
    grid.append(drawn('li', 190));
    document.body.append(grid);
    expect(gridShape(grid)).toEqual({ columns: 5, height: 190, gap: 12 });
    grid.remove();
});

test('a list of pending rows is measured by them', () => {
    const body = document.createElement('tbody');
    body.append(drawn('tr', 57));
    expect(rowHeight(body)).toBe(57);
});
