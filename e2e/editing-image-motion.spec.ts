import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SQL } from 'bun';
import { expect, test, type Page } from '@playwright/test';
import { e2eDatabase, grip, rightClick, sha256 } from './helpers';
import { earlierVersions } from './editing';
import {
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
    transfers,
    type ImageDrive,
} from './editing-image';

/*
 * Motion photos in the image editor (docs/editing-design.md, "As built: the photo's details"), against the
 * production build: a photo with a video beside its picture is never written over, whatever the edit; what
 * is saved is a new picture beside it, which takes versions as any other file does.
 */

test.describe.configure({ mode: 'serial' });

const CONVERT = join(__dirname, 'fixtures/images/convert');

let drive: ImageDrive | undefined;
let page: Page;
let vips: ImageDrive['vips'];

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    drive = await imageDrive({ playwright, browserName, launchOptions }, [
        join(CONVERT, 'motion-samsung.jpg'),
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

/* The photo as it was uploaded, version and bytes both: never written over. */
async function versionOf(name: string) {
    const database = new SQL(e2eDatabase().url);
    try {
        const id = await row(page, name).getAttribute('data-node-id');
        const [node] = await database`
            select current_version_id as version from drive_nodes where id = ${id}`;
        return node.version as string;
    } finally {
        await database.close();
    }
}
async function untouched(name: string, version: string, source = name) {
    expect(await earlierVersions(page, name)).toBe(0);
    expect(await versionOf(name)).toBe(version);
    expect(sha256(await download(page, name))).toBe(sha256(readFileSync(join(CONVERT, source))));
}

/* Each on a photo of its own, from another camera. */
const motionEdits: [edit: string, make: () => Promise<void>, source: string][] = [
    [
        'a crop',
        async () => {
            await dialog(page).getByRole('button', { name: 'Crop', exact: true }).click();
            await dialog(page).getByRole('button', { name: 'Square' }).click();
            await dialog(page).getByRole('button', { name: 'Apply', exact: true }).click();
        },
        'motion-google.jpg',
    ],
    [
        'a mark',
        async () => {
            await dialog(page).getByRole('button', { name: 'Box', exact: true }).click();
            await drag(page, [0.2, 0.2], [0.7, 0.7]);
        },
        'motion-microvideo.jpg',
    ],
    ['only its details removed', () => removeDetails(page, false, true), 'motion-samsung.jpg'],
];
for (const [edit, make, source] of motionEdits)
    test(`a motion photo with ${edit} is saved as a new picture beside it, and keeps its video`, async () => {
        await page.goto('/app/drive');
        const name = `${edit.replaceAll(' ', '-')}.jpg`;
        const saved = name.replace('.jpg', ' (2).jpg');
        const buffer = readFileSync(join(CONVERT, source));
        const input = page.locator('input[type=file]').first();
        await input.setInputFiles({ name, mimeType: 'image/jpeg', buffer });
        await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
        await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
        await page.getByRole('button', { name: 'Clear finished' }).click();
        const version = await versionOf(name);
        await openEditor(page, name);
        await expect(stage(page)).toBeVisible({ timeout: 60_000 });
        await dialog(page).getByRole('button', { name: 'More', exact: true }).click();
        await expect(page.getByRole('menu')).toContainText(
            'Saved as a new picture beside the original, which keeps its video.',
        );
        await page.keyboard.press('Escape');
        await make();
        await save(page).click();
        await expect(status(page)).toContainText(`Saved as “${saved}”`, { timeout: 60_000 });
        await expect(page.getByRole('alertdialog')).toHaveCount(0);

        // The session goes on with the new file, which takes versions as any other: said no more.
        const details = edit !== 'only its details removed';
        await removeDetails(page, !details);
        await dialog(page).getByRole('button', { name: 'Flip vertically' }).click();
        await dialog(page).getByRole('button', { name: 'More', exact: true }).click();
        await expect(remove(page)).toBeVisible();
        await expect(page.getByRole('menu')).not.toContainText('beside the original');
        await page.keyboard.press('Escape');
        await save(page).click();
        await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
        await expect(status(page)).not.toContainText('Saved as');
        await closeEditor(page);
        const made = await download(page, saved);
        expect(Buffer.from(made).includes('ftyp')).toBe(false);
        expect(read(vips, made).has('exif-data')).toBe(details);
        await untouched(name, version, source);
    });

test('a motion photo’s redaction isn’t asked about, and a version restored away still counts in its new file', async () => {
    await page.goto('/app/drive');
    const version = await versionOf('motion-samsung.jpg');
    await openEditor(page, 'motion-samsung.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });

    // The new file has nothing of the original behind it: no Replace and delete, which would lose the video.
    const asked = page.getByRole('alertdialog');
    const copy = 'motion-samsung (redacted).jpg';
    await dialog(page).getByRole('button', { name: 'Redact' }).click();
    await drag(page, [0.1, 0.1], [0.4, 0.4]);
    await save(page).click();
    await expect(status(page)).toContainText(`Saved as “${copy}”`, { timeout: 60_000 });
    await expect(asked).toHaveCount(0);
    await removeDetails(page, false, true);
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await expect(status(page)).not.toContainText('Saved as');

    /*
     * Someone saves the copy and then restores the version before: the current version is the one this
     * editor wrote, and what they saved is still in the history, so the next save asks about it.
     */
    const other = await page.context().newPage();
    await other.goto('/app/drive');
    await openEditor(other, copy);
    await expect(stage(other)).toBeVisible({ timeout: 60_000 });
    await dialog(other).getByRole('button', { name: 'Flip vertically' }).click();
    await save(other).click();
    await expect(status(other)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(other);
    await rightClick(row(other, copy), grip);
    await other.getByRole('menuitem', { name: 'Versions' }).click();
    await dialog(other).getByRole('button', { name: 'Restore earlier version' }).first().click();
    await expect(other.getByText(/Earlier version of .+ restored/)).toBeVisible();
    await other.close();

    await dialog(page).getByRole('button', { name: 'Flip horizontally' }).click();
    await save(page).click();
    await expect(asked).toContainText('Save the redacted image', { timeout: 60_000 });
    await asked.getByRole('button', { name: 'Replace and delete the original' }).click();
    await asked.getByRole('button', { name: 'Replace and delete' }).click();
    await expect(status(page)).toContainText('Saved. Earlier versions deleted.', {
        timeout: 60_000,
    });
    await closeEditor(page);
    expect(await earlierVersions(page, copy)).toBe(0);
    expect(read(vips, await download(page, copy)).has('exif-data')).toBe(false);
    await untouched('motion-samsung.jpg', version);
});
