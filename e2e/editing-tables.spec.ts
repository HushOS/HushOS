import { expect, test, type Locator, type Page } from '@playwright/test';
import { appModule, rightClick } from './helpers';
import {
    close,
    dialog,
    downloaded,
    editingAccount,
    editor,
    grid,
    openEditor,
    ORDER,
    row,
    slowListings,
} from './editing';

/*
 * Editing a CSV or TSV as a table (docs/editing-design.md section 1, "Tables: CSV and TSV"): a
 * file named as one opens on the Table tab over the same text as Text; a save keeps every cell the
 * person didn't touch byte for byte, the file's byte order mark, delimiter and each line break
 * (Excel's CRLF rows with an LF inside a quoted cell), quoting a changed cell only when it needs
 * it; rows and columns are added, moved and removed, by the + between two of
 * them, a drag, or the menu of a row number, a column letter or a cell; a formula-looking cell is
 * warned of and never rewritten; past 100,000 rows the Table tab is unavailable and Text edits the file. The other
 * editing specs: editing-files, editing-preview, editing-conflicts and editing-access.
 */

test.describe.configure({ mode: 'serial' });

let page: Page;

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    ({ page } = await editingAccount(browser, [
        'prices.csv',
        'quoted.csv',
        'people.tsv',
        'rows.csv',
        'export.txt',
        'typed.csv',
        'pasted.csv',
        'held.csv',
        'composed.csv',
        'inserted.csv',
        'dragged.csv',
        'keyed.csv',
        'resized.csv',
        'wide.csv',
        'touched.csv',
        'far.csv',
        'halfway.csv',
        'emptied.csv',
    ]));
});
test.afterAll(async () => {
    await page.context().close();
});

const tab = (p: Page, name: 'Table' | 'Text') =>
    dialog(p).getByRole('button', { name, exact: true });
/* A cell by its row and column as a person counts them (1 is the first; the row numbers aside). */
const cell = (p: Page, rowAt: number, column: number) =>
    grid(p).locator(`[aria-rowindex="${rowAt + 1}"] [aria-colindex="${column + 1}"]`);

/* Types into a cell as a person does: select it, type (which opens its editor), Enter. */
async function typeInto(p: Page, rowAt: number, column: number, text: string) {
    await cell(p, rowAt, column).click();
    await p.keyboard.type(text);
    await p.keyboard.press('Enter');
    await expect(p.getByRole('textbox', { name: 'Cell value' })).toHaveCount(0);
}

/* A row's number and a column's letter: buttons with the menu of what they name. */
const numberOf = (p: Page, rowAt: number) => cell(p, rowAt, 0).getByRole('button');
const letterOf = (p: Page, column: number) => cell(p, 0, column).getByRole('button');

async function choose(p: Page, item: string) {
    await p.getByRole('menuitem', { name: item, exact: true }).click();
    await expect(p.getByRole('menu')).toHaveCount(0);
}
async function menu(p: Page, handle: Locator, item: string) {
    await handle.click();
    await choose(p, item);
}

/* The first cells of every row, as the grid shows them. */
const shown = (p: Page, rowsAt: number, columns: number) =>
    Promise.all(
        Array.from({ length: rowsAt }, (_, rowAt) =>
            Promise.all(
                Array.from({ length: columns }, (__, column) =>
                    cell(p, rowAt + 1, column + 1).textContent(),
                ),
            ),
        ),
    );
const ORDER_SHOWN = [
    ['id', 'name', 'city'],
    ['1', 'Ann "A"', 'Oslo'],
    ['2', 'Bob ↵ B', 'Rome'],
    ['3', 'Cid', 'Paris'],
];

const box = async (target: Locator) => (await target.boundingBox())!;
/* Presses on `from` and goes to `x`, `y` in steps, the button still down. */
async function dragTo(p: Page, from: Locator, x: number, y: number) {
    const at = await box(from);
    await p.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await p.mouse.down();
    await p.mouse.move(x, y, { steps: 8 });
}
/* A finger on the screen, sent as the browser gets one (Chromium only). */
async function fingers(p: Page) {
    const touch = await p.context().newCDPSession(p);
    return (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) =>
        touch.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
        });
}
/* The cell the person is in, named in the grid's corner. */
const reference = (p: Page) => grid(p).locator('[data-table-reference]');
/* Where a row or column would go. */
const line = (p: Page) => dialog(p).locator('[data-table-line]');

async function save(p: Page) {
    await p.keyboard.press('ControlOrMeta+s');
    await expect(dialog(p).getByText('Saved', { exact: true })).toBeVisible({ timeout: 60_000 });
}

test('an Excel CSV opens as a table and saves only what was changed, line breaks and all', async () => {
    await openEditor(page, 'prices.csv');
    await expect(tab(page, 'Table')).toHaveAttribute('aria-pressed', 'true');
    await expect(cell(page, 4, 3)).toHaveText('Two ↵ lines');
    // The formula-looking cells say so, and keep their text.
    await expect(cell(page, 5, 2)).toContainText('=SUM(B2:B4)');
    await expect(cell(page, 5, 2)).toContainText(
        'Other spreadsheet apps may run this as a formula.',
    );
    await expect(cell(page, 2, 1)).not.toContainText('formula');
    // One cell, a value that now needs quotes (the delimiter), a row added below the last, and a
    // column added after the last.
    await typeInto(page, 3, 2, '2;40');
    await menu(page, numberOf(page, 5), 'Insert row below');
    await typeInto(page, 6, 1, 'Plum');
    await menu(page, letterOf(page, 3), 'Insert column right');
    await typeInto(page, 1, 4, 'Stock');
    // The Text tab is the same text.
    await tab(page, 'Text').click();
    await expect(editor(page)).toContainText('Pear;"2;40";;');
    await tab(page, 'Table').click();
    await save(page);
    await close(page);
    expect((await downloaded(page, 'prices.csv')).toString('latin1')).toBe(
        Buffer.from(
            '﻿Name;Price;Note;Stock\r\nApple;1,50;"Red; sweet";\r\nPear;"2;40";;\r\nCherry;3,00;"Two\nlines";\r\nTotal;=SUM(B2:B4);@risky;\r\nPlum;;;\r\n',
        ).toString('latin1'),
    );
});

test('a row and a column removed from a quoted file leave every other cell as it was', async () => {
    await openEditor(page, 'quoted.csv');
    await menu(page, letterOf(page, 3), 'Delete column');
    // A cell's own menu has its row's edits in one and its column's in another.
    await rightClick(cell(page, 4, 2));
    await expect(page.getByRole('menuitem')).toHaveText(['Row', 'Column']);
    await page.getByRole('menuitem', { name: 'Row', exact: true }).click();
    await choose(page, 'Delete row');
    await expect(grid(page).locator('[aria-rowindex="5"]')).toHaveCount(0);
    await save(page);
    await close(page);
    expect((await downloaded(page, 'quoted.csv')).toString()).toBe(
        'id,note\r\n1,"He said ""hi""\nand left"\r\n2,"a, b, c"\r\n',
    );
});

test('an uneven TSV is padded on screen only; Undo in the grid is the editor’s', async () => {
    await openEditor(page, 'people.tsv');
    // Bob's row has two cells: the third is drawn, not written.
    await expect(cell(page, 3, 3)).toHaveText('');
    await typeInto(page, 2, 3, '32');
    await typeInto(page, 3, 2, 'Roma');
    // Undo takes the last edit back, in the grid as in the text.
    await cell(page, 1, 1).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cell(page, 3, 2)).toHaveText('Rome');
    await save(page);
    await close(page);
    expect((await downloaded(page, 'people.tsv')).toString()).toBe(
        'name\tcity\tage\nAnn\tOslo\t32\nBob\tRome\n',
    );
});

test('the + between two rows or two columns adds one there, each in one step of Undo', async () => {
    await openEditor(page, 'inserted.csv');
    const plusRow = dialog(page).getByRole('button', { name: 'Insert row', exact: true });
    const plusColumn = dialog(page).getByRole('button', { name: 'Insert column', exact: true });
    await expect(plusRow.or(plusColumn)).toHaveCount(0);
    const letter = await box(letterOf(page, 2));
    await page.mouse.move(letter.x, letter.y + 8, { steps: 4 });
    await expect(line(page)).toBeVisible();
    await plusColumn.click();
    await expect(cell(page, 0, 4)).toHaveText('D');
    expect(await shown(page, 4, 4)).toEqual(ORDER_SHOWN.map(([a, b, c]) => [a, '', b, c]));
    // The keyboard is on the new column.
    await expect(reference(page)).toHaveText('B1');
    const number = await box(numberOf(page, 3));
    await page.mouse.move(number.x + 10, number.y + 2, { steps: 4 });
    await plusRow.click();
    await expect(cell(page, 5, 1)).toHaveText('3');
    await expect(cell(page, 3, 1)).toHaveText('');
    // ... and on the new row: what is typed goes into it.
    await expect(cell(page, 3, 2)).toBeFocused();
    await page.keyboard.type('new');
    await page.keyboard.press('Enter');
    await expect(cell(page, 3, 2)).toHaveText('new');
    // Typed, then the row, then the column: three steps back to the file as it was.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cell(page, 3, 2)).toHaveText('');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(grid(page).locator('[aria-rowindex="6"]')).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => shown(page, 4, 3)).toEqual(ORDER_SHOWN);
    for (let step = 0; step < 3; step++) await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(cell(page, 3, 2)).toHaveText('new');
    await save(page);
    await close(page);
    expect((await downloaded(page, 'inserted.csv')).toString()).toBe(
        'id,,name,city\r\n1,,"Ann ""A""",Oslo\r\n,new,,\r\n2,,"Bob\nB",Rome\r\n3,,Cid,"Paris"',
    );
});

test('a row number and a column letter dragged move their row and column, and Escape drops nothing', async () => {
    await openEditor(page, 'dragged.csv');
    // The last row to above the second: the file has no final newline, and gets none.
    const second = await box(numberOf(page, 2));
    await dragTo(page, numberOf(page, 4), second.x + 20, second.y + 4);
    await expect(line(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(line(page)).toHaveCount(0);
    await page.mouse.up();
    // The drag's alone: the editor is still there, as it was, and nothing opened.
    expect(await shown(page, 4, 3)).toEqual(ORDER_SHOWN);
    await expect(page.getByRole('menu')).toHaveCount(0);
    // Dropped where it was, it is no move: there is nothing to undo, and nothing to save.
    const fourth = await box(numberOf(page, 4));
    await dragTo(page, numberOf(page, 4), fourth.x + 20, fourth.y + fourth.height + 40);
    await expect(dialog(page).locator('[data-table-dragged]')).toBeVisible();
    await expect(line(page)).toHaveCount(0);
    await page.mouse.up();
    await expect(dialog(page).getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await dragTo(page, numberOf(page, 4), second.x + 20, second.y + 4);
    await page.mouse.up();
    const [head, ann, bob, cid] = ORDER_SHOWN;
    await expect.poll(() => shown(page, 4, 3)).toEqual([head, cid, ann, bob]);
    await expect(page.getByRole('menu')).toHaveCount(0);
    // The last column to before the first, and the keyboard with it.
    const first = await box(letterOf(page, 1));
    await dragTo(page, letterOf(page, 3), first.x + 10, first.y + 16);
    await expect(line(page)).toBeVisible();
    await page.mouse.up();
    await expect
        .poll(() => shown(page, 4, 3))
        .toEqual([head, cid, ann, bob].map((cells) => [cells![2], cells![0], cells![1]]));
    await expect(reference(page)).toHaveText(/^A[1-4]$/);
    // One step each.
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => shown(page, 4, 3)).toEqual([head, cid, ann, bob]);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await save(page);
    await close(page);
    expect((await downloaded(page, 'dragged.csv')).toString()).toBe(
        'city,id,name\r\n"Paris",3,Cid\r\nOslo,1,"Ann ""A"""\r\nRome,2,"Bob\nB"',
    );
});

test('every row and column edit is reached by the keyboard', async () => {
    await openEditor(page, 'keyed.csv');
    await cell(page, 2, 2).click();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menu', { name: 'B2', exact: true })).toBeVisible();
    // Into Row, and back out of it to Column: each has its five.
    const within = (name: string) =>
        page.getByRole('menuitem').filter({ hasText: new RegExp(`^(Insert|Move|Delete) ${name}`) });
    await page.keyboard.type('col');
    await page.keyboard.press('ArrowRight');
    await expect(within('column')).toHaveText([
        'Insert column left',
        'Insert column right',
        'Move column left',
        'Move column right',
        'Delete column',
    ]);
    await page.keyboard.press('ArrowLeft');
    await expect(within('column')).toHaveCount(0);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowRight');
    await expect(within('row')).toHaveText([
        'Insert row above',
        'Insert row below',
        'Move row up',
        'Move row down',
        'Delete row',
    ]);
    // Typed ahead, as in any menu.
    await page.keyboard.type('move row d');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(cell(page, 3, 2)).toHaveText('Ann "A"');
    await expect(cell(page, 3, 2)).toBeFocused();
    // On to the first column's letter, where Enter opens its menu: that one can't move left.
    await page.keyboard.press('ArrowLeft');
    for (let up = 0; up < 3; up++) await page.keyboard.press('ArrowUp');
    await expect(letterOf(page, 1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu', { name: 'Column A', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem')).toHaveCount(5);
    await expect(page.getByRole('menuitem', { name: 'Move column left' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(letterOf(page, 1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu', { name: 'Column A', exact: true })).toBeVisible();
    await page.keyboard.type('move column r');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(cell(page, 1, 2)).toHaveText('id');
    await save(page);
    await close(page);
    expect((await downloaded(page, 'keyed.csv')).toString()).toBe(
        'name,id,city\r\n"Bob\nB",2,Rome\r\n"Ann ""A""",1,Oslo\r\nCid,3,"Paris"',
    );
});

test('a column is still resized by its edge, and keeps its width where it goes', async () => {
    await openEditor(page, 'resized.csv');
    const width = async (column: number) => (await box(cell(page, 0, column))).width;
    const before = await width(2);
    const letter = await box(cell(page, 0, 2));
    // The lower part of the edge, under the +.
    await page.mouse.move(letter.x + letter.width - 4, letter.y + 26, { steps: 4 });
    await expect(line(page)).toHaveCount(0);
    await page.mouse.down();
    await page.mouse.move(letter.x + letter.width + 76, letter.y + 26, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => width(2)).toBeGreaterThan(before + 60);
    expect(await shown(page, 4, 3)).toEqual(ORDER_SHOWN);
    await expect(page.getByRole('menu')).toHaveCount(0);
    const wide = await width(2);
    await menu(page, letterOf(page, 2), 'Move column left');
    await expect(cell(page, 1, 1)).toHaveText('name');
    expect(await width(1)).toBeCloseTo(wide, 0);
    expect(await width(2)).toBeCloseTo(before, 0);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cell(page, 1, 1)).toHaveText('id');
    expect(await width(2)).toBeCloseTo(wide, 0);
    await close(page);
    expect((await downloaded(page, 'resized.csv')).toString()).toBe(ORDER);
});

test('in a table wider than the window, a drag scrolls it, and the + is where its line is', async () => {
    await openEditor(page, 'wide.csv');
    const left = () => grid(page).evaluate((element) => element.scrollLeft);
    // Column A held at the right edge, until column J shows; dropped before it.
    const edge = await box(grid(page));
    await dragTo(
        page,
        letterOf(page, 1),
        edge.x + edge.width - 4,
        (await box(letterOf(page, 1))).y + 16,
    );
    await expect.poll(left).toBeGreaterThan(900);
    const middle = edge.x + edge.width / 2;
    await page.mouse.move(middle, edge.y + 16, { steps: 4 });
    const under = await page.evaluate(
        ([x, y]) => {
            const header = document
                .elementsFromPoint(x!, y!)
                .find((element) => element.closest('[role=columnheader]'))!
                .closest('[role=columnheader]')!;
            const at = header.getBoundingClientRect();
            return { column: Number(header.ariaColIndex) - 1, left: at.left, width: at.width };
        },
        [middle, edge.y + 16],
    );
    await page.mouse.move(under.left + 12, edge.y + 16, { steps: 2 });
    await expect(line(page)).toBeVisible();
    const drawn = await box(line(page));
    expect(Math.abs(drawn.x + 1 - under.left)).toBeLessThanOrEqual(2);
    await page.mouse.up();
    // Before the column it was dropped at: one place back, as column A has gone from in front of it.
    await expect(cell(page, 1, under.column - 1)).toHaveText('1.1');
    await expect(cell(page, 1, under.column)).toHaveText(`1.${under.column}`);
    const next = await box(letterOf(page, under.column));
    await page.mouse.move(next.x, next.y + 8, { steps: 4 });
    await dialog(page).getByRole('button', { name: 'Insert column', exact: true }).click();
    await expect(cell(page, 1, under.column)).toHaveText('');
    await save(page);
    await close(page);
    const rowOf = (at: number) => {
        const cells = Array.from({ length: 30 }, (_, column) => `${at}.${column + 1}`);
        cells.splice(under.column - 2, 0, ...cells.splice(0, 1), '');
        return cells;
    };
    expect((await downloaded(page, 'wide.csv')).toString()).toBe(
        [1, 2].map((at) => `${rowOf(at).join(',')}\n`).join(''),
    );
});

test('a finger held on a row number drags its row, and a tap opens its menu', async ({
    browserName,
}) => {
    test.skip(browserName === 'webkit', 'WebKit has no touch input to send from outside the page');
    await openEditor(page, 'touched.csv');
    const send = await fingers(page);
    const from = await box(numberOf(page, 2));
    const to = await box(numberOf(page, 4));
    const x = from.x + 20;
    await send('touchStart', x, from.y + 16);
    // Held: the row is marked before the finger moves, so it is dragged and the grid isn't scrolled.
    await expect(dialog(page).locator('[data-table-dragged]')).toBeVisible();
    for (const part of [0.25, 0.5, 0.75, 1])
        await send('touchMove', x, from.y + 16 + (to.y + 12 - from.y) * part);
    await expect(line(page)).toBeVisible();
    await send('touchEnd');
    const [head, ann, bob, cid] = ORDER_SHOWN;
    await expect.poll(() => shown(page, 4, 3)).toEqual([head, bob, cid, ann]);
    await expect(page.getByRole('menu')).toHaveCount(0);
    // A finger that moves at once is scrolling: nothing is dragged.
    await send('touchStart', x, from.y + 16);
    await send('touchMove', x, from.y + 60);
    await send('touchMove', x, from.y + 90);
    await send('touchEnd');
    expect(await shown(page, 4, 3)).toEqual([head, bob, cid, ann]);
    await send('touchStart', x, from.y + 16);
    await send('touchEnd');
    await expect(page.getByRole('menu', { name: 'Row 2', exact: true })).toBeVisible();
    await choose(page, 'Move row up');
    await expect.poll(() => shown(page, 4, 3)).toEqual([bob, head, cid, ann]);
    await save(page);
    await close(page);
    expect((await downloaded(page, 'touched.csv')).toString()).toBe(
        '2,"Bob\nB",Rome\r\nid,name,city\r\n3,Cid,"Paris"\r\n1,"Ann ""A""",Oslo',
    );
});

test('a finger drags a row on past where the grid still draws it', async ({ browserName }) => {
    test.skip(browserName === 'webkit', 'WebKit has no touch input to send from outside the page');
    await openEditor(page, 'far.csv');
    const send = await fingers(page);
    const from = await box(numberOf(page, 3));
    const edge = await box(grid(page));
    const [x, low] = [from.x + 20, edge.y + edge.height - 8];
    await send('touchStart', x, from.y + 16);
    await expect(dialog(page).locator('[data-table-dragged]')).toBeVisible();
    for (const part of [0.25, 0.5, 0.75, 1])
        await send('touchMove', x, from.y + 16 + (low - from.y - 16) * part);
    // Held at the edge until its own row is gone from the grid, the finger never quite still.
    let nudge = 0;
    await expect
        .poll(async () => {
            await send('touchMove', x, low + (nudge++ % 2));
            return grid(page).evaluate((element) => element.scrollTop);
        })
        .toBeGreaterThan(1500);
    await expect(cell(page, 3, 1)).toHaveCount(0);
    await send('touchMove', x, edge.y + edge.height / 2);
    await expect(line(page)).toBeVisible();
    await send('touchEnd');
    // Where the line was, rows farther on, and the keyboard with it.
    await expect(reference(page)).toHaveText(/^A[4-9][0-9]$/);
    await expect(grid(page).locator('[aria-selected=true]')).toHaveText('3');
    const landed = Number((await reference(page).textContent())!.slice(1));
    await save(page);
    await close(page);
    const numbers = Array.from({ length: 200 }, (_, at) => at + 1);
    numbers.splice(landed - 1, 0, ...numbers.splice(2, 1));
    expect((await downloaded(page, 'far.csv')).toString()).toBe(
        numbers.map((at) => `${at},x\n`).join(''),
    );
});

test('a value half typed goes with its cell when its row is moved or one is added above it', async () => {
    await openEditor(page, 'halfway.csv');
    const typing = page.getByRole('textbox', { name: 'Cell value' });
    await cell(page, 2, 2).click();
    await page.keyboard.type('typed');
    await expect(typing).toHaveValue('typed');
    // As a screen reader presses a button: a click alone, with no mouse down to close the cell first.
    await numberOf(page, 2).dispatchEvent('click');
    await page.getByRole('menuitem', { name: 'Move row down', exact: true }).dispatchEvent('click');
    await expect(typing).toHaveCount(0);
    await expect(cell(page, 3, 2)).toHaveText('typed');
    await expect(cell(page, 2, 2)).toHaveText('f');
    await cell(page, 1, 1).click();
    await page.keyboard.type('first');
    await numberOf(page, 1).dispatchEvent('click');
    await page
        .getByRole('menuitem', { name: 'Insert row above', exact: true })
        .dispatchEvent('click');
    await expect(cell(page, 2, 1)).toHaveText('first');
    await expect(cell(page, 1, 1)).toHaveText('');
    await save(page);
    await close(page);
    expect((await downloaded(page, 'halfway.csv')).toString()).toBe(',\nfirst,b\ne,f\nc,typed\n');
});

test('a table with no rows left offers one', async () => {
    await openEditor(page, 'emptied.csv');
    await menu(page, numberOf(page, 1), 'Delete row');
    await expect(dialog(page).getByText('This table has no rows.')).toBeVisible();
    const insert = dialog(page).getByRole('button', { name: 'Insert row', exact: true });
    await expect(insert).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(cell(page, 1, 1)).toBeFocused();
    await page.keyboard.type('x');
    await page.keyboard.press('Enter');
    await expect(cell(page, 1, 1)).toHaveText('x');
    await save(page);
    await close(page);
    expect((await downloaded(page, 'emptied.csv')).toString()).toBe('x\n');
});

test('past 100,000 rows the Table tab is unavailable and the Text tab edits the file', async () => {
    await openEditor(page, 'rows.csv');
    await expect(
        dialog(page).getByText('This table is too large to show as a table. Edit it as text.'),
    ).toBeVisible();
    await expect(grid(page)).toHaveCount(0);
    await expect(tab(page, 'Table')).toHaveCount(0);
    await expect(editor(page)).toBeVisible();
    await close(page);
});

test('plain text that reads as a table opens on Text, with Table beside it', async () => {
    await row(page, 'export.txt').getByRole('link', { name: 'export.txt', exact: true }).click();
    await dialog(page).getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editor(page)).toBeVisible({ timeout: 60_000 });
    await expect(tab(page, 'Text')).toHaveAttribute('aria-pressed', 'true');
    await tab(page, 'Table').click();
    await expect(cell(page, 3, 2)).toHaveText('f');
    await close(page);
});

test('a value still being typed is saved with the rest, and Shift+Enter breaks the line inside it', async () => {
    await openEditor(page, 'typed.csv');
    await cell(page, 1, 1).click();
    await page.keyboard.type('x');
    // A line break in the cell, never the grid's Enter: the editor stays open.
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('y');
    const typing = page.getByRole('textbox', { name: 'Cell value' });
    await expect(typing).toHaveValue('x\ny');
    // Saved before Enter: the value typed is in the file.
    await save(page);
    await page.keyboard.press('Escape');
    await expect(typing).toHaveCount(0);
    await close(page);
    expect((await downloaded(page, 'typed.csv')).toString()).toBe('"x\ny",b\nc,d\n');
});

test('a cell typed while a save is on its way is asked about when Back lands after it', async () => {
    await openEditor(page, 'held.csv');
    await typeInto(page, 1, 1, 'kept');
    const restore = await slowListings(page, 4_000);
    await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
    // Typed into another cell, not yet kept, while the save is on its way; then Back.
    await cell(page, 2, 1).click();
    await page.keyboard.type('typed');
    await expect(page.getByRole('textbox', { name: 'Cell value' })).toHaveValue('typed');
    await page.goBack();
    // The save lands; the cell being typed is still unsaved, so the move asks instead of leaving.
    const ask = page.getByRole('alertdialog');
    await expect(ask).toContainText('Discard your changes?', { timeout: 60_000 });
    await restore();
    await ask.getByRole('button', { name: 'Keep editing' }).click();
    await save(page);
    await close(page);
    expect((await downloaded(page, 'held.csv')).toString()).toBe('kept,b\ntyped,d\n');
});

test('an input method’s Enter and Escape while composing are its own, not the grid’s', async () => {
    await openEditor(page, 'composed.csv');
    await cell(page, 1, 1).click();
    await page.keyboard.type('ka');
    const typing = page.getByRole('textbox', { name: 'Cell value' });
    await expect(typing).toHaveValue('ka');
    // What a browser sends while an input method composes: the cell's editor stays open, its text whole.
    for (const key of ['Enter', 'Escape']) {
        await typing.evaluate((area, key) => {
            area.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key,
                    isComposing: true,
                    bubbles: true,
                    cancelable: true,
                }),
            );
        }, key);
        await expect(typing, key).toHaveValue('ka');
    }
    // Composition over, Enter is the grid's again: the value is kept.
    await page.keyboard.press('Enter');
    await expect(typing).toHaveCount(0);
    await save(page);
    await close(page);
    expect((await downloaded(page, 'composed.csv')).toString()).toBe('ka,b\nc,d\n');
});

test('a paste goes into the selected cell, and a copy in a cell’s editor is what is selected there', async ({
    browserName,
}) => {
    test.skip(browserName === 'webkit', 'WebKit cannot grant clipboard permissions');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await openEditor(page, 'pasted.csv');
    await page.evaluate(() => navigator.clipboard.writeText('pasted'));
    await cell(page, 2, 2).click();
    await page.keyboard.press('ControlOrMeta+v');
    await expect(cell(page, 2, 2)).toHaveText('pasted');
    // In the cell's editor, only the selection is copied, never the whole cell.
    await cell(page, 1, 1).click();
    await page.keyboard.press('Enter');
    const typing = page.getByRole('textbox', { name: 'Cell value' });
    await typing.fill('hello world');
    await typing.evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(6, 11));
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('world');
    await page.keyboard.press('Escape');
    await save(page);
    await close(page);
    expect((await downloaded(page, 'pasted.csv')).toString()).toBe('a,b\nc,pasted\n');
});

test.describe('a grid that can’t load', () => {
    let lonely: Page;
    test.beforeAll(async ({ browser }) => {
        test.setTimeout(300_000);
        ({ page: lonely } = await editingAccount(browser, ['nogrid.csv'], {
            person: 'Ravi Menon',
            // Refused before the first Edit fetches it (WebKit serves a cached module without a request).
            before: (p) => p.route(appModule('table-grid'), (route) => route.abort()),
        }));
    });
    test.afterAll(async () => {
        await lonely.context().close();
    });

    test('leaves the Text tab editing the file', async () => {
        await openEditor(lonely, 'nogrid.csv');
        await expect(editor(lonely)).toBeVisible();
        await expect(tab(lonely, 'Table')).toHaveCount(0);
        await editor(lonely).click();
        await lonely.keyboard.press('ControlOrMeta+End');
        await lonely.keyboard.insertText('e,f\n');
        await save(lonely);
        await close(lonely);
        expect((await downloaded(lonely, 'nogrid.csv')).toString()).toBe('a,b\nc,d\ne,f\n');
    });
});
