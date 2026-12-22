import { expect, test, type Page } from '@playwright/test';
import { grip, newPage, registerAccount, sampleFiles } from './helpers';

/*
 * Drive at phone width. The checks are the ones a person spots by eye and a
 * desktop run never does: nothing scrolls sideways, the selection toolbar
 * stays on one line, the header's search label is not clipped, and the
 * viewer still opens and closes with touch-sized controls.
 */

test.describe.configure({ mode: 'serial' });

let page: Page;
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });

test.beforeAll(async ({ browser }) => {
    // Registration runs OPAQUE and key setup in the browser; WebKit on a CI runner needs the room.
    test.setTimeout(300_000);
    page = await newPage(browser);
    await registerAccount(page);
    const samples = sampleFiles();
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles([samples.files.markdown, samples.files.image, samples.files.binary]);
    await expect(page.locator('section[aria-label=Transfers]')).toContainText(/3 files uploaded/, {
        timeout: 90_000,
    });
});
test.afterAll(async () => {
    await page.close();
});

async function noSidewaysScroll(p: Page) {
    const overflow = await p.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, 'page scrolls sideways').toBeLessThanOrEqual(0);
}

test('the folder view fits the phone: no sideways scroll, one-line toolbar, a compact top bar', async () => {
    await noSidewaysScroll(page);
    // The compact top bar keeps the menu and search on one line; the account menu is the
    // last row of the sheet the menu opens.
    const menu = page.getByRole('button', { name: 'Menu', exact: true });
    const search = page.getByRole('button', { name: 'Search' });
    for (const control of [menu, search]) await expect(control).toBeVisible();
    await expect(page.getByRole('button', { name: 'Account menu' })).toHaveCount(0);
    await menu.click();
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Account menu' })).toHaveCount(0);
    const middles = await Promise.all(
        [menu, search].map(async (control) => {
            const box = (await control.boundingBox())!;
            return box.y + box.height / 2;
        }),
    );
    expect(Math.max(...middles) - Math.min(...middles), 'top bar wrapped').toBeLessThanOrEqual(2);
    await search.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await row(page, 'pixel.png').locator('button').first().click(grip);
    const toolbar = page.locator('[data-selection-bar]');
    const box = await toolbar.boundingBox();
    expect(box, 'toolbar box').not.toBeNull();
    expect(box!.height, 'toolbar wrapped to a second line').toBeLessThanOrEqual(48);
    const fits = await toolbar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    expect(fits, 'toolbar overflows').toBe(true);
    await noSidewaysScroll(page);
});

test('the account menu is in the sheet, and what it opens is the page’s: the sheet closes and the dialog stays', async () => {
    const menu = page.getByRole('button', { name: 'Menu', exact: true });
    const account = page.getByRole('button', { name: 'Account menu' });
    // Your twelve words, from the palette: over the page, and gone with Escape.
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByPlaceholder(/Search files and folders/).fill('twelve words');
    await page.getByRole('option', { name: 'Your twelve words' }).click();
    const words = page.getByRole('dialog', { name: 'Your twelve words' });
    await expect(words).toBeVisible();
    await expect(account).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(words).toHaveCount(0);

    // Lock, then Sign out: each from the sheet, each over the page with the sheet gone.
    await menu.click();
    await account.click();
    await page.getByRole('menuitem', { name: 'Lock on this browser' }).click();
    const lock = page.getByRole('alertdialog', { name: 'Lock HushOS on this browser?' });
    await expect(lock).toBeVisible();
    await expect(account).toHaveCount(0);
    await lock.getByRole('button', { name: 'Cancel' }).click();
    await expect(lock).toHaveCount(0);

    await menu.click();
    await account.click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    const leave = page.getByRole('alertdialog', { name: 'Sign out of HushOS?' });
    await expect(leave).toBeVisible();
    await expect(account).toHaveCount(0);
    await leave.getByRole('button', { name: 'Cancel' }).click();
    await expect(leave).toHaveCount(0);
    // Still signed in, on the same page.
    await expect(menu).toBeVisible();
});

test('the viewer opens full screen and closes from its own control', async () => {
    await row(page, 'notes.md').locator('button').first().dblclick(grip);
    const dialog = page.locator('[data-slot=dialog-content]');
    await expect(dialog.locator('.rt-markdown')).toBeVisible({ timeout: 60_000 });
    const size = await dialog.boundingBox();
    const viewport = page.viewportSize()!;
    expect(Math.round(size!.width)).toBe(viewport.width);
    await dialog.getByRole('button', { name: /close preview/i }).click();
    await expect(dialog).toHaveCount(0);
    await noSidewaysScroll(page);
});

test('a swipe across the viewer goes to the next file and back, and a short one stays', async () => {
    // Real touches through the DevTools protocol: Playwright has a tap but no swipe.
    const cdp = await page.context().newCDPSession(page);
    const { width, height } = page.viewportSize()!;
    const y = Math.round(height * 0.6);
    const swipe = async (from: number, to: number, steps: number, pause: number) => {
        await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: from, y }],
        });
        for (let step = 1; step <= steps; step++) {
            const x = from + ((to - from) * step) / steps;
            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchMove',
                touchPoints: [{ x, y }],
            });
            // Slow on purpose where it must not read as a flick; a slower runner only makes it slower.
            if (pause) await page.waitForTimeout(pause);
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    await row(page, 'notes.md').locator('button').first().dblclick(grip);
    const dialog = page.locator('[data-slot=dialog-content]');
    await expect(dialog.locator('.rt-markdown')).toBeVisible({ timeout: 60_000 });
    const where = dialog.locator('[data-slot=dialog-description]');
    const content = dialog.locator('[data-viewer-swipe] > div');
    await expect(where).toContainText('1 of 3');
    // A slow move of a tenth of the width: the page follows, then settles back on the same file.
    await swipe(Math.round(width * 0.8), Math.round(width * 0.7), 8, 50);
    await expect(content).not.toHaveAttribute('style', /translateX/);
    await expect(where).toContainText('1 of 3');
    await expect(dialog.getByRole('heading', { name: 'notes.md' })).toBeVisible();
    // Most of the width to the left: the next file in the folder's order.
    await swipe(Math.round(width * 0.85), Math.round(width * 0.2), 10, 0);
    await expect(where).toContainText('2 of 3');
    await expect(dialog.getByRole('heading', { name: 'payload.bin' })).toBeVisible();
    // And back to the right.
    await swipe(Math.round(width * 0.15), Math.round(width * 0.8), 10, 0);
    await expect(where).toContainText('1 of 3');
    await expect(dialog.getByRole('heading', { name: 'notes.md' })).toBeVisible();
    await cdp.detach();
    await dialog.getByRole('button', { name: /close preview/i }).click();
    await expect(dialog).toHaveCount(0);
});

test('on a touch screen taps toggle rows into the selection, and a second tap removes one', async () => {
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-selection-bar]')).toHaveCount(0);
    await row(page, 'pixel.png').locator('button').first().click(grip);
    // With one row selected, every row's thumbnail shows the badge that adds it.
    await expect(page.getByRole('checkbox', { name: 'Select notes.md' })).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select notes.md' }).click();
    await expect(page.getByText(/^2 selected$/)).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Select notes.md' })).toBeChecked();
    await page.getByRole('checkbox', { name: 'Select pixel.png' }).click();
    await expect(page.getByText(/^1 selected$/)).toBeVisible();
    // Select all lives behind the bar's menu; the bar's own close button lets go of everything.
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Select all' }).click();
    await expect(page.getByText(/^3 selected$/)).toBeVisible();
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await expect(page.locator('[data-selection-bar]')).toHaveCount(0);
    // With nothing selected the badges go, and the thumbnails stay.
    await expect(page.getByRole('checkbox', { name: 'Select notes.md' })).toBeHidden();
    await row(page, 'notes.md').locator('button').first().click(grip);
    await expect(page.getByText(/^1 selected$/)).toBeVisible();
    // The rest of the actions live behind one menu, so the bar stays one line.
    await page.getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByRole('menuitem', { name: 'Versions' })).toBeVisible();
    // Escape closes one layer at a time: the menu, then the button's tooltip when it shows, then
    // the selection. None of them takes the selection with it.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(page.getByText(/^1 selected$/)).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-selection-bar]')).toHaveCount(0);
    await noSidewaysScroll(page);
});

test('the grid view lays tiles out without overflow', async () => {
    await page.getByRole('button', { name: /show as grid/i }).click();
    await expect(row(page, 'pixel.png')).toBeVisible();
    await noSidewaysScroll(page);
    await page.getByRole('button', { name: /show as list/i }).click();
});
