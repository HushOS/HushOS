import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { grip, newFolder, newLink, openFolder, rightClick } from './helpers';
import { earlierVersions } from './editing';
import {
    CANARY,
    closeEditor,
    dialog,
    download,
    drag,
    imageDrive,
    noPlaintext,
    openEditor,
    read,
    remove,
    removeDetails,
    row,
    save,
    stage,
    status,
    type ImageDrive,
} from './editing-image';

/*
 * The image editor's saves and who can open the photo (docs/editing-design.md, "As built: the photo's
 * details"), against the production build: removing a shared photo's location asks before a version that
 * keeps it in the history, about the file the editor writes and never another; who can open it is asked of
 * the server at every save, through a close and after someone else saved or moved it.
 */

test.describe.configure({ mode: 'serial' });

const EDIT = join(__dirname, 'fixtures/images/edit');

let drive: ImageDrive | undefined;
let page: Page;
let vips: ImageDrive['vips'];

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    drive = await imageDrive({ playwright, browserName, launchOptions }, [
        join(EDIT, 'photo.jpg'),
        join(EDIT, 'details/camera.webp'),
    ]);
    ({ page, vips } = drive);
});

test.afterAll(async () => {
    // As editing-images.spec.ts's last test, of what was saved here.
    try {
        if (drive) await noPlaintext(drive);
    } finally {
        await drive?.close();
    }
});

/* A link to `name`, made from its row in `p`. */
async function link(p: Page, name: string) {
    await p.keyboard.press('Escape');
    await rightClick(row(p, name), grip);
    await p.getByRole('menuitem', { name: 'Share', exact: true }).click();
    await expect(dialog(p)).toContainText('Who can open this?');
    await newLink(p);
    await dialog(p).getByRole('button', { name: 'Done' }).click();
    await expect(p.locator('[data-slot=dialog-content]')).toHaveCount(0);
}

test('only the original shared: the save that removes its location asks, and its copy’s never do', async () => {
    await link(page, 'photo.jpg');
    const asked = page.getByRole('alertdialog');
    await openEditor(page, 'photo.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    // Its details kept: nothing is being removed, so a plain version.
    await dialog(page).getByRole('button', { name: 'Flip vertically' }).click();
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await expect(asked).toHaveCount(0);
    // Not the session's first save, but the first that removes them.
    await removeDetails(page, false, true);
    await save(page).click();
    await expect(asked).toContainText('Save without the location');
    await asked.getByRole('button', { name: 'Save as a new file' }).click();
    await expect(status(page)).toContainText('Saved as “photo (no location).jpg”', {
        timeout: 60_000,
    });
    // The editor writes the copy now, which nobody else can open: put back and removed again, no question.
    for (const [was, on] of [
        [true, false],
        [false, true],
    ] as const) {
        await removeDetails(page, was, on);
        await save(page).click();
        await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
        await expect(save(page)).toBeDisabled();
        await expect(asked).toHaveCount(0);
    }
    await closeEditor(page);
    const cleaned = await download(page, 'photo (no location).jpg');
    expect(read(vips, cleaned).has('exif-data')).toBe(false);
    expect(Buffer.from(cleaned).includes(CANARY)).toBe(false);
    // The photo itself: the flipped version, its place still in it.
    expect(
        read(vips, await download(page, 'photo.jpg')).image.getString('exif-ifd3-GPSLatitude'),
    ).toContain('51');
});

test('only the copy shared: removing its location asks about the copy, and so does a redaction', async () => {
    const asked = page.getByRole('alertdialog');
    const save1 = 'camera (redacted).webp';
    await openEditor(page, 'camera.webp');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'Redact' }).click();
    await drag(page, [0.1, 0.1], [0.4, 0.4]);
    await save(page).click();
    await asked.getByRole('button', { name: 'Replace and delete the original' }).click();
    // Nobody else can open the original: nobody is named.
    await expect(asked).toContainText('Delete the original for good?');
    await expect(asked).not.toContainText('could already have opened');
    await asked.getByRole('button', { name: 'Cancel' }).click();
    await expect(asked).toHaveCount(0);
    await save(page).click();
    await asked.getByRole('button', { name: 'Save as a new file' }).click();
    await expect(status(page)).toContainText(`Saved as “${save1}”`, { timeout: 60_000 });

    // Shared meanwhile, from another tab: the editor hears of it only by asking at the save.
    const other = await page.context().newPage();
    await other.goto('/app/drive');
    await expect(row(other, save1)).toBeVisible({ timeout: 60_000 });
    await link(other, save1);
    await other.close();

    await removeDetails(page, false, true);
    await save(page).click();
    await expect(asked).toContainText('Save without the location', { timeout: 60_000 });
    await asked.getByRole('button', { name: 'Cancel' }).click();
    await expect(asked).toHaveCount(0);
    // A new redaction asks as itself, and its confirmation names who has the copy.
    await drag(page, [0.6, 0.6], [0.9, 0.9]);
    await save(page).click();
    await expect(asked).toContainText('Save the redacted image', { timeout: 60_000 });
    await asked.getByRole('button', { name: 'Replace and delete the original' }).click();
    await expect(asked).toContainText('Anyone with the link could already have opened or kept it.');
    await asked.getByRole('button', { name: 'Replace and delete' }).click();
    await expect(status(page)).toContainText('Saved. Earlier versions deleted.', {
        timeout: 60_000,
    });
    await closeEditor(page);
    expect(await earlierVersions(page, save1)).toBe(0);
    expect(read(vips, await download(page, save1)).has('exif-data')).toBe(false);
    expect(await earlierVersions(page, 'camera.webp')).toBe(0);
});

/*
 * Who can open the photo is asked when it is saved, every time, and only its answer lets a save go: a
 * close while it is asked lets go of it, and Save on top asks again, about where the photo is by then.
 */
test('the question before a save holds through a close, and is asked again by Save on top', async () => {
    // Two tabs, a share and a move: about 80 seconds on a WebKit runner, and half as long again beside a heavy spec.
    test.setTimeout(300_000);
    const asked = page.getByRole('alertdialog');
    await page.keyboard.press('Escape');
    for (const name of ['Trip', 'Everyone']) {
        await newFolder(page);
        await page.getByPlaceholder('Reports/2026').fill(name);
        await page.keyboard.press('Enter');
        await expect(row(page, name)).toBeVisible();
        await expect(page.locator('[data-slot=dialog-content]')).toHaveCount(0);
    }
    await link(page, 'Everyone');
    const other = await page.context().newPage();
    await other.goto('/app/drive');
    await expect(row(other, 'Trip')).toBeVisible({ timeout: 60_000 });
    await openFolder(page, 'Trip');
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles({
            name: 'boats.jpg',
            mimeType: 'image/jpeg',
            buffer: readFileSync(join(EDIT, 'details/camera.jpg')),
        });
    await expect(row(page, 'boats.jpg')).toBeVisible({ timeout: 60_000 });
    // This tab hears of nothing from here on but what it asks for itself.
    await page.route('**/api/drive/**/changes*', (route) => route.abort());

    await openEditor(page, 'boats.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await removeDetails(page, false, true);
    const held = Promise.withResolvers<void>();
    const waiting = page.waitForRequest('**/api/drive/shares/given');
    await page.route('**/api/drive/shares/given', async (route) => {
        await held.promise;
        await route.continue();
    });
    // By its key, with the menu open: the menu goes, so what it shows is never other than what is saved.
    await dialog(page).getByRole('button', { name: 'More', exact: true }).click();
    await expect(remove(page)).toBeVisible();
    await page.keyboard.press('ControlOrMeta+s');
    await waiting;
    await expect(remove(page)).toHaveCount(0);
    await expect(dialog(page).getByRole('button', { name: 'More', exact: true })).toBeDisabled();
    await dialog(page).getByRole('button', { name: 'Close preview' }).click();
    await expect(asked).toContainText('Discard your changes?');
    const answered = page.waitForResponse('**/api/drive/shares/given');
    held.resolve();
    await answered;
    await page.unroute('**/api/drive/shares/given');
    // Only this person can open the photo, so that answer would have saved it, behind the question.
    await asked.getByRole('button', { name: 'Keep editing' }).click();
    await expect(save(page)).toBeEnabled();
    await expect(status(page)).not.toContainText('Saved');

    // Someone saves it first; and while the choices are up, its folder goes into one a link opens.
    await openFolder(other, 'Trip');
    await openEditor(other, 'boats.jpg');
    await expect(stage(other)).toBeVisible({ timeout: 60_000 });
    await dialog(other).getByRole('button', { name: 'Flip vertically' }).click();
    await save(other).click();
    await expect(status(other)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(other);
    await save(page).click();
    await expect(asked).toContainText('This file changed', { timeout: 60_000 });
    await other.goto('/app/drive');
    await rightClick(row(other, 'Trip'), grip);
    await other.getByRole('menuitem', { name: /^Move M/ }).click();
    const moving = other.getByRole('dialog');
    await moving.getByRole('button', { name: 'Everyone', exact: true }).click();
    await moving.getByRole('button', { name: 'Move here' }).click();
    await expect(row(other, 'Trip')).toHaveCount(0);
    await asked.getByRole('button', { name: 'Save on top' }).click();
    await expect(asked).toContainText('Save without the location', { timeout: 60_000 });
    // Nothing of it landed: one version before theirs, whose place is still the file's.
    await asked.getByRole('button', { name: 'Cancel' }).click();
    await expect(save(page)).toBeEnabled();
    await other.close();
    await page.unroute('**/api/drive/**/changes*');
    await dialog(page).getByRole('button', { name: 'Close preview' }).click();
    await asked.getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.locator('[data-slot=dialog-content]')).toHaveCount(0);
    expect(await earlierVersions(page, 'boats.jpg')).toBe(1);
    await page.goto('/app/drive');
});
