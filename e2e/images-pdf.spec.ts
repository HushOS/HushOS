import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SQL } from 'bun';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { ciphertextSize, THUMBNAIL_MAX_BYTES } from '../packages/crypto/src/drive/drive';
import { cutJpeg } from '../apps/web/src/lib/images-pdf/jpeg';
import {
    FIXTURES,
    leaks,
    looksUpright,
    readPdf,
} from '../apps/web/src/lib/images-pdf/pdf-reader.testkit';
import {
    e2eDatabase,
    grip,
    holdFirstLanded,
    newPersistentContext,
    registerAccount,
} from './helpers';
import { noPlaintext, storage, workspaceOf } from './plaintext';

/*
 * One PDF from a selection of images (docs/file-tools-design.md, section 7 (b)): three images
 * reordered make a three-page PDF in that order, read back with pdf.js; a JPEG with GPS EXIF
 * leaves none of it in the PDF (searched for in the PDF's bytes); a phone photo stored sideways
 * stands upright; the PDF lands in the folder at its padded size; a run cancelled as its PDF
 * landed leaves nothing. Then the plaintext checks: neither the images' metadata nor the PDF's
 * own bytes are in any stored object, IndexedDB, Cache Storage, the private file system or the
 * browser's profile on disk.
 */

test.describe.configure({ mode: 'serial' });

let page: Page;
let context: BrowserContext | undefined;
let profile: string | undefined;
let downloads: string | undefined;
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const IMAGES = ['page-1.jpg', 'page-2.jpg', 'page-3.jpg', 'gps.jpg', 'phone-rotated.jpg'];
/* The image data of gps.jpg, as cut: what its PDF holds in plaintext, and nothing in storage may. */
const PDF_CANARY = (() => {
    const cut = cutJpeg(new Uint8Array(readFileSync(join(FIXTURES, 'gps.jpg')))).bytes;
    return Buffer.from(cut.subarray(cut.length - 200, cut.length - 120));
})();
const SOURCE_CANARY = Buffer.from('HushCanaryCam');

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-images-pdf-'))
        return;
    rmSync(dir, { recursive: true, force: true });
}

async function select(p: Page, names: string[]) {
    await p.keyboard.press('Escape');
    for (const [index, name] of names.entries())
        await row(p, name)
            .locator('button')
            .first()
            .click(index === 0 ? grip : { ...grip, modifiers: ['ControlOrMeta'] });
}

/* Convert, then One PDF, from the selection's own menu. */
async function onePdf(p: Page, names: string[]) {
    await select(p, names);
    await row(p, names[0]!).click({ button: 'right', position: grip.position });
    await p.getByRole('menuitem', { name: 'Convert' }).click();
    await p.getByRole('menuitem', { name: 'One PDF' }).click();
    await expect(dialog(p).getByRole('heading', { name: /One PDF from/ })).toBeVisible();
}

async function download(p: Page, name: string) {
    await select(p, [name]);
    const [file] = await Promise.all([
        p.waitForEvent('download'),
        p.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    expect(file.suggestedFilename()).toBe(name);
    return new Uint8Array(readFileSync((await file.path())!));
}

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(240_000);
    profile = mkdtempSync(join(tmpdir(), 'hushos-images-pdf-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-images-pdf-downloads-'));
    const use = test.info().project.use;
    context = await newPersistentContext(playwright[browserName], profile, {
        ...launchOptions,
        baseURL: use.baseURL,
        viewport: use.viewport,
        userAgent: use.userAgent,
        deviceScaleFactor: use.deviceScaleFactor,
        acceptDownloads: true,
        downloadsPath: downloads,
    });
    page = context.pages()[0] ?? (await context.newPage());
    await registerAccount(page);
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles(IMAGES.map((name) => join(FIXTURES, name)));
    for (const name of IMAGES) await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
    await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click();
});

test.afterAll(async () => {
    await context?.close();
    removeMade(profile);
    removeMade(downloads);
});

test('three images reordered make a three-page PDF in that order', async ({ browserName }) => {
    await onePdf(page, ['page-1.jpg', 'page-2.jpg', 'page-3.jpg']);
    const form = dialog(page);
    await expect(form).toContainText('Location, camera and other photo details are left out.');
    const name = form.getByRole('textbox', { name: 'Name' });
    await expect(name).toHaveValue('page-1.pdf');
    // page-3 to the front with its own button (the keyboard's way), then page-1 to the end.
    await form.getByRole('button', { name: 'Move page-3.jpg earlier' }).click();
    await form.getByRole('button', { name: 'Move page-3.jpg earlier' }).click();
    await form.getByRole('button', { name: 'Move page-1.jpg later' }).click();
    await expect(form.locator('[data-image-id]')).toHaveText([
        /page-3\.jpg/,
        /page-2\.jpg/,
        /page-1\.jpg/,
    ]);
    // The name follows the first image until the person types one.
    await expect(name).toHaveValue('page-3.pdf');
    await form.getByRole('button', { name: 'Fit to each image' }).click();
    // The list's own shortcuts sleep while the dialog is open: Delete here never trashes the images behind it.
    await form.getByRole('button', { name: 'Fit to each image' }).focus();
    await page.keyboard.press('Delete');
    // Playwright's WebKit goes back a page on a Backspace nobody handled (Safari doesn't).
    if (browserName !== 'webkit') await page.keyboard.press('Backspace');
    await form.getByRole('button', { name: 'Make PDF' }).click();
    await expect(form).toHaveCount(0);
    await expect(transfers(page)).toContainText('Making page-3.pdf');
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });
    await expect(row(page, 'page-3.pdf')).toBeVisible();
    for (const name of ['page-1.jpg', 'page-2.jpg', 'page-3.jpg'])
        await expect(row(page, name)).toBeVisible();

    const pdf = await download(page, 'page-3.pdf');
    const pages = await readPdf(pdf);
    // Fit: each page is its image. page-3 is 250x250, page-2 200x300, page-1 300x200.
    expect(pages.map((each) => [each.width, each.height])).toEqual([
        [250, 250],
        [200, 300],
        [300, 200],
    ]);
    for (const each of pages) expect(looksUpright(each)).toBe(true);
});

test('a JPEG with GPS EXIF leaves none inside the PDF, and a rotated phone photo stands upright', async () => {
    await onePdf(page, ['phone-rotated.jpg', 'gps.jpg']);
    const form = dialog(page);
    await form.getByRole('button', { name: 'A4' }).click();
    await form.getByRole('button', { name: '12 mm' }).click();
    await form.getByRole('textbox', { name: 'Name' }).fill('Trip.pdf');
    await form.getByRole('button', { name: 'Make PDF' }).click();
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });
    const pdf = await download(page, 'Trip.pdf');
    // Searched in the PDF's own bytes: no EXIF, XMP or IPTC signature, no GPS latitude, no canary.
    expect(leaks(pdf)).toEqual([]);
    expect(Buffer.from(pdf).includes(Buffer.from('Exif'))).toBe(false);
    const pages = await readPdf(pdf);
    // In the list's order: gps.jpg, then the phone photo.
    expect(pages.map((each) => each.image)).toEqual([
        { width: 240, height: 160 },
        { width: 300, height: 400 },
    ]);
    const phone = pages[1]!;
    // Stored 300x400, sideways; shown on landscape A4, turned upright.
    expect(phone.width).toBeGreaterThan(phone.height);
    expect(looksUpright(phone)).toBe(true);
    expect(looksUpright(pages[0]!)).toBe(true);
});

test('the PDF appears in the folder at its padded size', async () => {
    const pdf = await download(page, 'Trip.pdf');
    const id = await row(page, 'Trip.pdf').getAttribute('data-node-id');
    const database = new SQL(e2eDatabase().url);
    try {
        const [object] = await database`
            select o.object_key, o.ciphertext_size, o.content_suite
            from file_versions v join drive_objects o on o.id = v.object_id
            where v.node_id = ${id}`;
        expect(object).toBeTruthy();
        const stored = Number(object.ciphertext_size);
        // What the store holds is that size, to the byte.
        const client = storage();
        expect((await client.file(object.object_key).bytes()).byteLength).toBe(stored);
        // A Padmé-padded size for these plaintext bytes and some thumbnail, never the bare length.
        let matches = false;
        for (let thumbnail = 0; thumbnail <= THUMBNAIL_MAX_BYTES && !matches; thumbnail++)
            matches = ciphertextSize(object.content_suite, pdf.byteLength, thumbnail) === stored;
        expect(matches).toBe(true);
    } finally {
        await database.close();
    }
});

test('a run cancelled as its PDF landed leaves nothing, not in the Trash either', async () => {
    const run = await holdFirstLanded(page);
    await onePdf(page, ['page-1.jpg', 'page-2.jpg']);
    await dialog(page).getByRole('textbox', { name: 'Name' }).fill('Landed.pdf');
    await dialog(page).getByRole('button', { name: 'Make PDF' }).click();
    await run.cancel('Making Landed.pdf');
});

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    // The five images and the two PDFs.
    await noPlaintext({
        page,
        workspace: await workspaceOf(page, 'Trip.pdf'),
        profile: profile!,
        canaries: [PDF_CANARY, SOURCE_CANARY],
        objects: IMAGES.length + 2,
    });
});
