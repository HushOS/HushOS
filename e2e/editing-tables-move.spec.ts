import { expect, test, type Page } from '@playwright/test';
import { close, dialog, downloaded, editingAccount, grid, openEditor, ORDER } from './editing';
import {
    ORDER_SHOWN,
    box,
    cell,
    choose,
    dragTo,
    fingers,
    letterOf,
    line,
    menu,
    numberOf,
    reference,
    save,
    shown,
    tab,
    typeInto,
} from './editing-table';

/*
 * Rows and columns of a table added and moved in place (docs/editing-design.md, "As built: tables"):
 * by the + between two of them, a drag of a row number or a column letter, or their menus. Each is one
 * step of Undo, every cell's text goes as it is, and what the file had between its rows stays.
 */

test.describe.configure({ mode: 'serial' });

let page: Page;

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    ({ page } = await editingAccount(browser, [
        'inserted.csv',
        'dragged.csv',
        'keyed.csv',
        'resized.csv',
        'columns.csv',
        'wide.csv',
        'ragged.csv',
        'ragged16.csv',
        'full.csv',
        'touched.csv',
        'far.csv',
        'halfway.csv',
        'emptied.csv',
    ]));
});
test.afterAll(async () => {
    await page.context().close();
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

test('columns added before and after a look at the Text tab are two to the grid', async () => {
    await openEditor(page, 'columns.csv');
    const width = async (column: number) => (await box(cell(page, 0, column))).width;
    await menu(page, letterOf(page, 1), 'Insert column right');
    await expect(cell(page, 0, 4)).toHaveText('D');
    await tab(page, 'Text').click();
    await expect(grid(page)).toHaveCount(0);
    await tab(page, 'Table').click();
    await menu(page, letterOf(page, 3), 'Insert column right');
    await expect(cell(page, 0, 5)).toHaveText('E');
    expect(await shown(page, 4, 5)).toEqual(ORDER_SHOWN.map(([a, b, c]) => [a, '', b, '', c]));
    // One resized: the other keeps its width, and each its own cells.
    const before = await width(4);
    const letter = await box(cell(page, 0, 2));
    await page.mouse.move(letter.x + letter.width - 4, letter.y + 26, { steps: 4 });
    await page.mouse.down();
    await page.mouse.move(letter.x + letter.width + 76, letter.y + 26, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => width(2)).toBeGreaterThan(before + 60);
    expect(await width(4)).toBeCloseTo(before, 0);
    await close(page, { discard: true });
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

test('a column move that would write out too much is refused, and says so', async () => {
    await openEditor(page, 'ragged.csv');
    const edge = await box(grid(page));
    // Column A to column CV: a value lands 99 cells past the end of each of 99,999 one-cell rows.
    await dragTo(page, letterOf(page, 1), edge.x + edge.width / 2, edge.y + 16);
    await grid(page).evaluate((element) => {
        element.scrollLeft = 16_000;
    });
    await page.mouse.move(edge.x + edge.width / 2 + 20, edge.y + 16, { steps: 2 });
    await expect(line(page)).toBeVisible();
    await page.mouse.up();
    const alert = dialog(page).getByRole('alert');
    await expect(alert).toHaveText('This can’t be moved there. The table would be too large.');
    // On a phone's width too, where the header has no room for it beside Save and Close.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: size.height });
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect(dialog(page).getByRole('button', { name: 'Close preview' })).toBeInViewport({
        ratio: 1,
    });
    await page.setViewportSize(size);
    // Nothing happened: there is nothing to save, and nothing to undo.
    const saves = dialog(page).getByRole('button', { name: 'Save', exact: true });
    await expect(saves).toBeDisabled();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(alert).toBeVisible();
    await expect(saves).toBeDisabled();
    // Said until the table changes.
    await grid(page).evaluate((element) => {
        element.scrollLeft = 0;
    });
    await typeInto(page, 2, 1, 'b');
    await expect(alert).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cell(page, 2, 1)).toHaveText('a');
    await expect(saves).toBeDisabled();
    await close(page);
});

test('a move is refused where the file it saves is one the editor won’t open again', async () => {
    await openEditor(page, 'full.csv');
    const alert = dialog(page).getByRole('alert');
    const refusal = 'This can’t be moved there. The table would be too large.';
    const saves = dialog(page).getByRole('button', { name: 'Save', exact: true });
    await menu(page, numberOf(page, 1), 'Move row down');
    await expect(alert).toHaveText(refusal);
    await expect(cell(page, 1, 1)).toHaveText('0001');
    await expect(saves).toBeDisabled();
    // A byte of it gone is room for the one the save adds.
    await typeInto(page, 2, 1, '002');
    await expect(alert).toHaveCount(0);
    await menu(page, numberOf(page, 1), 'Move row down');
    await expect(cell(page, 1, 1)).toHaveText('002');
    await expect(cell(page, 2, 1)).toHaveText('0001');
    await expect(alert).toHaveCount(0);
    // Back at its full size, it has none for a column either.
    await typeInto(page, 1, 1, '0002');
    await menu(page, letterOf(page, 1), 'Move column right');
    await expect(alert).toHaveText(refusal);
    await expect(cell(page, 2, 1)).toHaveText('0001');
    await close(page, { discard: true });
});

test('a row drops where the mouse was let go, over the grid as it is scrolled then', async () => {
    await openEditor(page, 'far.csv');
    const edge = await box(grid(page));
    const row = (at: number) => edge.y + 1 + 32 * at + 16;
    // The release, told with no move or scroll before it: as when the last ones are still on their way.
    const release = (y: number, scrolled: number) =>
        grid(page).evaluate(
            (element, [y, scrolled]) => {
                element.scrollTop = scrolled!;
                const at = { clientX: element.getBoundingClientRect().left + 20, clientY: y! };
                const pointerId = (window as unknown as { e2ePointer: number }).e2ePointer;
                window.dispatchEvent(new PointerEvent('pointerup', { ...at, pointerId }));
            },
            [y, scrolled],
        );
    await page.evaluate(() =>
        window.addEventListener(
            'pointerdown',
            (event: PointerEvent) =>
                ((window as unknown as { e2ePointer: number }).e2ePointer = event.pointerId),
            { capture: true },
        ),
    );
    await dragTo(page, numberOf(page, 2), edge.x + 20, row(4) + 10);
    await expect(line(page)).toBeVisible();
    await release(row(6) + 10, 0);
    await page.mouse.up();
    await expect(reference(page)).toHaveText('A6');
    await expect(cell(page, 6, 1)).toHaveText('2');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cell(page, 2, 1)).toHaveText('2');
    // The grid five rows on, the mouse where it was.
    await dragTo(page, numberOf(page, 2), edge.x + 20, row(4) + 10);
    await expect(line(page)).toBeVisible();
    await release(row(4) + 10, 160);
    await page.mouse.up();
    await expect(reference(page)).toHaveText('A9');
    await expect(cell(page, 9, 1)).toHaveText('2');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(dialog(page).getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await close(page);
});

test('a move refused keeps the cell being typed into, and is still said', async ({
    browserName,
}) => {
    test.skip(browserName === 'webkit', 'WebKit has no touch input to send from outside the page');
    await openEditor(page, 'ragged16.csv');
    await cell(page, 2, 1).click();
    await page.keyboard.type('typed');
    await expect(page.getByRole('textbox', { name: 'Cell value' })).toHaveValue('typed');
    // A finger on column A's letter: no mouse down, so the cell is still open when it lifts.
    const send = await fingers(page);
    const edge = await box(grid(page));
    const letter = await box(letterOf(page, 1));
    const middle = edge.x + edge.width / 2;
    await send('touchStart', letter.x + 60, edge.y + 16);
    await expect(dialog(page).locator('[data-table-dragged]')).toBeVisible();
    await send('touchMove', middle, edge.y + 16);
    await grid(page).evaluate((element) => {
        element.scrollLeft = 16_000;
    });
    await send('touchMove', middle + 10, edge.y + 16);
    await expect(line(page)).toBeVisible();
    await send('touchEnd');
    // 6 MB of text, and 12 MB as the UTF-16 file a save would write, which wouldn't open again.
    await expect(dialog(page).getByRole('alert')).toHaveText(
        'This can’t be moved there. The table would be too large.',
    );
    await grid(page).evaluate((element) => {
        element.scrollLeft = 0;
    });
    await expect(cell(page, 2, 1)).toHaveText('typed');
    await close(page, { discard: true });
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
    // A touch the system takes over drops nothing, wherever it had got to.
    await send('touchStart', x, from.y + 16);
    await expect(dialog(page).locator('[data-table-dragged]')).toBeVisible();
    await send('touchMove', x, to.y + 12);
    await expect(line(page)).toBeVisible();
    await send('touchCancel');
    await expect(line(page)).toHaveCount(0);
    expect(await shown(page, 4, 3)).toEqual([head, bob, cid, ann]);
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
    // Away from the edge the grid stands still, however far it got: the line the row is dropped at.
    await send('touchMove', x, edge.y + edge.height / 2);
    const scrolled = () => grid(page).evaluate((element) => element.scrollTop);
    let was = -1;
    await expect.poll(async () => was === (was = await scrolled())).toBe(true);
    const drawn = await box(line(page));
    // The line is the one above this row, by its place in the file: its letters' row, then 32 pixels a row.
    const below = Math.round((drawn.y + drawn.height / 2 - edge.y - 1 + was) / 32);
    expect(below).toBeGreaterThan(40);
    await send('touchEnd');
    // Row 3 has gone from above it: it is now the row over the line.
    const landed = below - 1;
    await expect(reference(page)).toHaveText(`A${landed}`);
    await expect(cell(page, landed, 1)).toHaveText('3');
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
    // Last in its second column, which the row added after it doesn't have.
    await cell(page, 1, 2).click();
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
