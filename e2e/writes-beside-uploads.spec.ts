import { expect, test, type Route } from '@playwright/test';
import {
    dragOnto,
    listSettled,
    newFolder,
    newLink,
    newPage,
    openFolder,
    registerAccount,
} from './helpers';

/*
 * Folders renamed, made, moved, linked and deleted while files go up beside them. A page holds its writes back
 * while its feed is behind another device's change (docs/fast-open-design.md, rule 9), and tells its
 * own changes by the numbers the server's answers name. So the page's own pulls of the feed are held
 * here: the answers alone must say that nobody else changed anything.
 */

test('a rename, a new folder, a move, a link and a delete go through while a drop of small files uploads', async ({
    browser,
}) => {
    test.setTimeout(240_000);
    const page = await newPage(browser);
    await registerAccount(page);
    const row = (name: string) =>
        page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });
    // Not by role: a toast that offers Undo has it too.
    const dialog = page.locator('[data-slot=dialog-content]');
    for (const name of ['Before', 'Loose']) {
        await newFolder(page);
        await page.getByPlaceholder('Reports/2026').fill(name);
        await page.keyboard.press('Enter');
        await expect(dialog).toHaveCount(0, { timeout: 60_000 });
        await expect(row(name)).toBeVisible({ timeout: 60_000 });
    }

    // Opened again from the device: from here its writes wait for the feed.
    await page.goto('/app/drive');
    await expect(row('Before')).toBeVisible({ timeout: 60_000 });
    await page.waitForFunction(
        () => performance.getEntriesByName('open:catalogue-ready').length > 0,
        undefined,
        { timeout: 60_000 },
    );
    await listSettled(page);

    // A pull names a page size; the app's poll, which asks whether anything is new, does not.
    const pulls: Route[] = [];
    let pulling = false;
    await page.route(
        (url) => url.pathname.endsWith('/changes') && url.searchParams.has('limit'),
        (route) => (pulling ? route.continue() : void pulls.push(route)),
    );
    // Four files land, and the store answers the rest only once the other writes are done.
    const parts: Route[] = [];
    let storing = false;
    let stored = 0;
    await page.route(
        (url) => url.port === '9000',
        (route) =>
            route.request().method() !== 'PUT' || storing || ++stored <= 4
                ? route.continue()
                : void parts.push(route),
    );
    const names = Array.from({ length: 12 }, (_, index) => `note-${index + 1}.txt`);
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles(
            names.map((name) => ({
                name,
                mimeType: 'text/plain',
                buffer: Buffer.from(`what ${name} says\n`),
            })),
        );
    // As many requests to the store as go at once, all waiting: files landed, and more were begun.
    await expect.poll(() => parts.length, { timeout: 60_000 }).toBe(4);

    await page.getByRole('button', { name: 'More for Before', exact: true }).click();
    await page
        .getByRole('menu')
        .getByRole('menuitem', { name: /^Rename/ })
        .click();
    await dialog.getByRole('textbox').fill('After');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0, { timeout: 60_000 });
    await expect(row('After')).toBeVisible();
    await expect(page.locator('[role=menu]')).toHaveCount(0);

    await newFolder(page);
    await page.getByPlaceholder('Reports/2026').fill('Beside');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0, { timeout: 60_000 });
    await expect(row('Beside')).toBeVisible();

    // A link to one folder, another deleted, and a third moved: last, as its toast covers the menus.
    await page.getByRole('button', { name: 'More for After', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Share/ }).click();
    await newLink(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: 'More for Beside', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Move to Trash/ }).click();
    await expect(row('Beside')).toHaveCount(0);
    await dragOnto(page, row('Loose'), row('After'), 'Move to “After”');
    await expect(page.getByText('“Loose” moved to “After”')).toBeVisible();
    await expect(row('Loose')).toHaveCount(0);

    // The rest of the files, with the feed still out of reach.
    storing = true;
    await Promise.all(parts.map((route) => route.continue()));
    for (const name of names) await expect(row(name)).toBeVisible({ timeout: 60_000 });
    pulling = true;
    await Promise.all(pulls.map((route) => route.continue().catch(() => {})));

    // As the server has it.
    await page.reload();
    for (const name of ['After', ...names])
        await expect(row(name)).toBeVisible({ timeout: 60_000 });
    for (const name of ['Before', 'Beside', 'Loose']) await expect(row(name)).toHaveCount(0);
    await openFolder(page, 'After');
    await expect(row('Loose')).toBeVisible({ timeout: 60_000 });
    await page.context().close();
});
