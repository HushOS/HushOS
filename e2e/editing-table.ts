import { expect, type Locator, type Page } from '@playwright/test';
import { dialog, grid } from './editing';

/*
 * What the table specs share (editing-tables, editing-tables-move): the grid's cells, its row numbers
 * and column letters, their menus, and a mouse and a finger on them.
 */

export const tab = (p: Page, name: 'Table' | 'Text') =>
    dialog(p).getByRole('button', { name, exact: true });
/* A cell by its row and column as a person counts them (1 is the first; the row numbers aside). */
export const cell = (p: Page, rowAt: number, column: number) =>
    grid(p).locator(`[aria-rowindex="${rowAt + 1}"] [aria-colindex="${column + 1}"]`);

/* Types into a cell as a person does: select it, type (which opens its editor), Enter. */
export async function typeInto(p: Page, rowAt: number, column: number, text: string) {
    await cell(p, rowAt, column).click();
    await p.keyboard.type(text);
    await p.keyboard.press('Enter');
    await expect(p.getByRole('textbox', { name: 'Cell value' })).toHaveCount(0);
}

/* A row's number and a column's letter: buttons with the menu of what they name. */
export const numberOf = (p: Page, rowAt: number) => cell(p, rowAt, 0).getByRole('button');
export const letterOf = (p: Page, column: number) => cell(p, 0, column).getByRole('button');

export async function choose(p: Page, item: string) {
    await p.getByRole('menuitem', { name: item, exact: true }).click();
    await expect(p.getByRole('menu')).toHaveCount(0);
}
export async function menu(p: Page, handle: Locator, item: string) {
    await handle.click();
    await choose(p, item);
}

/* The first cells of every row, as the grid shows them. */
export const shown = (p: Page, rowsAt: number, columns: number) =>
    Promise.all(
        Array.from({ length: rowsAt }, (_, rowAt) =>
            Promise.all(
                Array.from({ length: columns }, (__, column) =>
                    cell(p, rowAt + 1, column + 1).textContent(),
                ),
            ),
        ),
    );
export const ORDER_SHOWN = [
    ['id', 'name', 'city'],
    ['1', 'Ann "A"', 'Oslo'],
    ['2', 'Bob ↵ B', 'Rome'],
    ['3', 'Cid', 'Paris'],
];

export const box = async (target: Locator) => (await target.boundingBox())!;
/* Presses on `from` and goes to `x`, `y` in steps, the button still down. */
export async function dragTo(p: Page, from: Locator, x: number, y: number) {
    const at = await box(from);
    await p.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await p.mouse.down();
    await p.mouse.move(x, y, { steps: 8 });
}
/* A finger on the screen, sent as the browser gets one (Chromium only). */
export async function fingers(p: Page) {
    const touch = await p.context().newCDPSession(p);
    return (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', x = 0, y = 0) =>
        touch.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: type === 'touchStart' || type === 'touchMove' ? [{ x, y }] : [],
        });
}
/* The cell the person is in, named in the grid's corner. */
export const reference = (p: Page) => grid(p).locator('[data-table-reference]');
/* Where a row or column would go. */
export const line = (p: Page) => dialog(p).locator('[data-table-line]');

export async function save(p: Page) {
    await p.keyboard.press('ControlOrMeta+s');
    await expect(dialog(p).getByText('Saved', { exact: true })).toBeVisible({ timeout: 60_000 });
}
