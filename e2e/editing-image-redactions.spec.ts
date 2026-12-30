import { join } from 'node:path';
import { SQL } from 'bun';
import { expect, test, type Page } from '@playwright/test';
import { e2eDatabase, sha256 } from './helpers';
import { earlierVersions } from './editing';
import {
    closeEditor,
    colour,
    dialog,
    download,
    drag,
    imageDrive,
    openEditor,
    read,
    row,
    save,
    stage,
    status,
    type ImageDrive,
} from './editing-image';

/*
 * What a redaction leaves behind (docs/editing-design.md, section 2), against the production build: it saves
 * a new file by default and leaves the original as it was; Replace and delete the original asks first and
 * then leaves no earlier version, and says so when it couldn't.
 */

test.describe.configure({ mode: 'serial' });

const EDIT = join(__dirname, 'fixtures/images/edit');

let drive: ImageDrive | undefined;
let page: Page;
let vips: ImageDrive['vips'];

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    drive = await imageDrive({ playwright, browserName, launchOptions }, [
        join(EDIT, 'grid.png'),
        join(EDIT, 'photo.webp'),
    ]);
    ({ page, vips } = drive);
});

test.afterAll(async () => {
    await drive?.close();
});

test('a redaction saves a new file by default, and the original stays as it was', async () => {
    const before = await download(page, 'grid.png');
    await openEditor(page, 'grid.png');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'Redact' }).click();
    // Over the second and third cells of the top row (24..72 by 0..16 of 96 x 64), well inside.
    await drag(page, [0.25, 0.0], [0.75, 0.5]);
    await save(page).click();
    const asked = page.getByRole('alertdialog');
    await expect(asked).toContainText('Save the redacted image');
    await expect(asked).toContainText(
        'A new version keeps the original in Versions, where anyone who can open the file sees it.',
    );
    await asked.getByRole('button', { name: 'Save as a new file' }).click();
    await expect(status(page)).toContainText('Saved as “grid (redacted).png”', { timeout: 60_000 });
    await closeEditor(page);
    await expect(row(page, 'grid (redacted).png')).toBeVisible();
    // The original: its bytes and no earlier version.
    expect(sha256(await download(page, 'grid.png'))).toBe(sha256(before));
    expect(await earlierVersions(page, 'grid.png')).toBe(0);
    const out = read(vips, await download(page, 'grid (redacted).png'));
    expect([out.image.width, out.image.height]).toEqual([96, 64]);
    for (let y = 2; y < 30; y += 3)
        for (let x = 26; x < 70; x += 3) expect(out.pixel(x, y)).toEqual([0, 0, 0]);
    // Outside it, the cells as they were.
    expect(out.pixel(80, 56)).toEqual([90, 40, 160]);
});

test('Replace and delete the original asks first, then leaves no earlier version', async () => {
    await openEditor(page, 'grid.png');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    // A plain save first: an earlier version to delete.
    await dialog(page).getByRole('button', { name: 'Flip horizontally' }).click();
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'Redact' }).click();
    await colour(page, 'White');
    await drag(page, [0.0, 0.5], [0.5, 1.0]);
    await save(page).click();
    await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Replace and delete the original' })
        .click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText('Delete the original for good?');
    await expect(confirm).toContainText(
        'The original and its earlier versions are deleted for good.',
    );
    // Cancel: nothing saved, nothing deleted.
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await save(page).click();
    await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Replace and delete the original' })
        .click();
    // Undo pressed under the confirmation changes nothing: what it described is what is saved and purged.
    await expect(page.getByRole('alertdialog')).toContainText('Delete the original for good?');
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+z');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Replace and delete' }).click();
    await expect(status(page)).toContainText('Saved. Earlier versions deleted.', {
        timeout: 60_000,
    });
    await closeEditor(page);
    expect(await earlierVersions(page, 'grid.png')).toBe(0);
    const database = new SQL(e2eDatabase().url);
    try {
        const id = await row(page, 'grid.png').getAttribute('data-node-id');
        const versions = await database`
            select count(*)::int as n from file_versions
            where node_id = ${id} and object_id is not null`;
        expect(versions[0].n).toBe(1);
    } finally {
        await database.close();
    }
    const out = read(vips, await download(page, 'grid.png'));
    // Flipped, then the lower-left quarter white.
    for (let y = 34; y < 62; y += 3)
        for (let x = 2; x < 46; x += 3) expect(out.pixel(x, y)).toEqual([255, 255, 255]);
    expect(out.pixel(4, 4)).toEqual([128, 128, 0]);
});

test('a Replace and delete whose purge doesn’t finish keeps the editor open until it is acknowledged', async () => {
    await openEditor(page, 'photo.webp');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    // A plain save first: an earlier version to delete.
    await dialog(page).getByRole('button', { name: 'Flip vertically' }).click();
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'Redact' }).click();
    await drag(page, [0.1, 0.1], [0.5, 0.5]);
    // The delete of the earlier versions (all at once, held to the saved one) held, then refused.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let asked = 0;
    await page.route(
        /\/api\/drive\/nodes\/[0-9a-f-]+\/history\/beneath\/[0-9a-f-]+$/,
        async (route) => {
            if (route.request().method() !== 'DELETE') return route.continue();
            asked++;
            await held;
            await route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ code: 'unavailable', message: 'Please try again.' }),
            });
        },
    );
    await save(page).click();
    await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Replace and delete the original' })
        .click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Replace and delete' }).click();
    await expect.poll(() => asked, { timeout: 60_000 }).toBeGreaterThan(0);
    // Close while the purge is on its way: it waits for the save, which landed, and the purge, which didn't.
    await dialog(page).getByRole('button', { name: 'Close preview' }).click();
    release();
    const note = page.getByRole('alertdialog');
    await expect(note).toContainText('The original is still in this file’s history', {
        timeout: 60_000,
    });
    await expect(note).toContainText(
        'Saved, but earlier versions are still there. Delete them in Versions.',
    );
    await expect(stage(page)).toBeVisible();
    await note.getByRole('button', { name: 'OK' }).click();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await expect(stage(page)).toBeVisible();
    await closeEditor(page);
    expect(await earlierVersions(page, 'photo.webp')).toBeGreaterThan(0);
});
