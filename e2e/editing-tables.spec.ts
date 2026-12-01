import { expect, test, type Page } from '@playwright/test';
import { appModule } from './helpers';
import {
    close,
    dialog,
    downloaded,
    editingAccount,
    editor,
    grid,
    openEditor,
    row,
    slowListings,
} from './editing';

/*
 * Editing a CSV or TSV as a table (docs/editing-design.md section 1, "Tables: CSV and TSV"): a
 * file named as one opens on the Table tab over the same text as Text; a save keeps every cell the
 * person didn't touch byte for byte, the file's byte order mark, delimiter and each line break
 * (Excel's CRLF rows with an LF inside a quoted cell), quoting a changed cell only when it needs
 * it; rows and columns are added and removed; a formula-looking cell is warned of and never
 * rewritten; past 100,000 rows the Table tab is unavailable and Text edits the file. The other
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

async function menu(p: Page, menuName: 'Row' | 'Column', item: string) {
    await dialog(p).getByRole('button', { name: menuName, exact: true }).click();
    await p.getByRole('menuitem', { name: item, exact: true }).click();
    await expect(p.getByRole('menu')).toHaveCount(0);
}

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
    await cell(page, 5, 1).click();
    await menu(page, 'Row', 'Insert row below');
    await typeInto(page, 6, 1, 'Plum');
    await cell(page, 1, 3).click();
    await menu(page, 'Column', 'Insert column right');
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
    await cell(page, 1, 3).click();
    await menu(page, 'Column', 'Delete column');
    await cell(page, 4, 2).click();
    await menu(page, 'Row', 'Delete row');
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
