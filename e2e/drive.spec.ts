import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';
import {
    dragOnto,
    grip,
    newFolder,
    newPage,
    paintedWords,
    PASSWORD,
    registerAccount,
    sampleFiles,
    sha256,
    shortcutModifier,
} from './helpers';

/*
 * Drive, driven the way a person drives it: sign up, upload, preview, download,
 * organise, lock. One account and one page for the whole file, in order, because
 * each step builds on the last and a fresh account per test would spend most of
 * the run on OPAQUE registrations.
 */

test.describe.configure({ mode: 'serial' });

let page: Page;
let samples: ReturnType<typeof sampleFiles>;

const rows = (p: Page) => p.locator('[data-node-id]');
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');

async function openPreview(p: Page, name: string) {
    await row(p, name).locator('button').first().dblclick(grip);
    await expect(dialog(p)).toContainText(name);
}
async function closePreview(p: Page) {
    await p.keyboard.press('Escape');
    await expect(dialog(p)).toHaveCount(0);
}

test.beforeAll(async ({ browser }) => {
    // Registration runs OPAQUE and key setup in the browser; WebKit on a CI runner needs the room.
    test.setTimeout(300_000);
    page = await newPage(browser);
    samples = sampleFiles();
    await registerAccount(page);
});
test.afterAll(async () => {
    await page.close();
});

test('uploads encrypt on the device and land in the folder with thumbnails where they apply', async () => {
    const input = page.locator('input[type=file]').first();
    await input.setInputFiles([
        samples.files.binary,
        samples.files.markdown,
        samples.files.code,
        samples.files.image,
        samples.files.text,
    ]);
    // The folder is the witness, not the transfers panel: a dev-server reload on a
    // cold CI run empties the panel's in-memory list, the folder is the server's.
    await expect(rows(page)).toHaveCount(5, { timeout: 90_000 });
    // The image's thumbnail is rendered by the uploader and decrypted back for the row.
    await expect(row(page, 'pixel.png').locator('img')).toBeVisible({ timeout: 60_000 });
    await expect(row(page, 'payload.bin').locator('img')).toHaveCount(0);
});

test('the list sorts by a column, flips on a second click, and keeps the order after a reload', async () => {
    // Compared by id: a row's text changes as its thumbnail replaces the file-type label.
    const names = () =>
        rows(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-node-id') ?? ''));
    const bySize = page.getByRole('button', { name: 'Sort by size' });
    await bySize.click();
    await expect(page.locator('th[aria-sort=descending]')).toContainText('Size');
    const largestFirst = await names();
    await bySize.click();
    await expect(page.locator('th[aria-sort=ascending]')).toContainText('Size');
    expect(await names()).toEqual([...largestFirst].reverse());
    await page.reload();
    await expect(rows(page)).toHaveCount(5, { timeout: 60_000 });
    await expect(page.locator('th[aria-sort=ascending]')).toContainText('Size');
    expect(await names()).toEqual([...largestFirst].reverse());
    // Back to the default, so the rest of the file sees the order it expects.
    await page.getByRole('button', { name: 'Sort by name' }).click();
    await expect(page.locator('th[aria-sort=ascending]')).toContainText('Name');
});

test('Kind sorts from the sort menu, and keys pressed in the menu never act on the selection behind it', async () => {
    const names = () =>
        rows(page).evaluateAll((els) =>
            els.map((el) => el.querySelector('[data-row-name]')?.textContent ?? ''),
        );
    // Anything the selection's keys would send: Delete trashes it.
    const trashed: string[] = [];
    const watch = (request: { url(): string }) => {
        if (/\/api\/drive\/.*trash/.test(request.url())) trashed.push(request.url());
    };
    page.on('request', watch);
    // payload.bin selected: in the list, Enter would open it and Delete would trash it.
    await row(page, 'payload.bin').locator('button').first().click(grip);
    await expect(row(page, 'payload.bin')).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Sort', exact: true }).click();
    const kind = page.getByRole('menuitemradio', { name: 'Kind' });
    await kind.focus();
    await expect(kind).toBeFocused();
    // Backspace is left out: WebKit goes back a page on one nothing editable takes (e2e/README.md).
    await page.keyboard.press('Delete');
    await page.keyboard.press('Enter');
    await expect(kind).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('thead th').first()).toContainText('Kind');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(page).not.toHaveURL(/preview=/);
    await expect(dialog(page)).toHaveCount(0);
    // Folders first (none here), then Code, Document, Image, and the two of no known type last.
    expect(await names()).toEqual(['module.ts', 'notes.md', 'pixel.png', 'payload.bin', 'README']);
    // The listing is the server's word: still five after a reload, and no trash request was sent.
    await page.reload();
    await expect(rows(page)).toHaveCount(5, { timeout: 60_000 });
    expect(await names()).toEqual(['module.ts', 'notes.md', 'pixel.png', 'payload.bin', 'README']);
    page.off('request', watch);
    expect(trashed).toEqual([]);
    // Back to the default, so the rest of the file sees the order it expects.
    await page.getByRole('button', { name: 'Sort by name' }).click();
    await expect(page.locator('th[aria-sort=ascending]')).toContainText('Name');
});

test('previews render each kind on the device: Markdown as a document, code highlighted, unknown text sniffed', async () => {
    await openPreview(page, 'notes.md');
    const rendered = dialog(page).locator('.rt-markdown');
    // The first rich-text render pulls the Markdown pipeline and Shiki's core; a
    // cold dev server on a slow runner can take a while to serve those chunks.
    await expect(rendered).toBeVisible({ timeout: 60_000 });
    await expect(rendered.locator('h1')).toHaveText('Notes');
    // Raw HTML is dropped, the link opens only on a click, the fence highlights.
    await expect(dialog(page).locator('script')).toHaveCount(0);
    await expect(rendered.locator('a[href="https://example.com"]')).toHaveAttribute(
        'target',
        '_blank',
    );
    await expect(rendered.locator('.shiki span').first()).toBeVisible();
    await dialog(page).getByRole('button', { name: 'Source', exact: true }).click();
    await expect(dialog(page).locator('.rt-code')).toBeVisible();

    await page.keyboard.press('ArrowRight');
    await expect(dialog(page)).toContainText('payload.bin');
    await expect(dialog(page)).toContainText('no preview');

    await openPreviewVia(page, 'ArrowLeft', 'notes.md');
    await openPreviewVia(page, 'ArrowLeft', 'module.ts');
    await expect(dialog(page).locator('.rt-code[data-coloured]')).toHaveCount(1);
    await expect.poll(async () => (await paintedWords(page))[0]).toMatch(/^export\b/);
    // One number per line: the gutter is text now, drawn in blocks like the code beside it.
    await expect(dialog(page).locator('.rt-gutter')).toHaveText(/^\s*1\s+2\s+3\s+4\s*$/);

    await openPreviewVia(page, 'ArrowRight', 'notes.md');
    await closePreview(page);

    await openPreview(page, 'README');
    await expect(dialog(page).locator('.rt-code')).toContainText('plain text without an extension');
    await closePreview(page);

    await openPreview(page, 'pixel.png');
    await expect(dialog(page).locator('[data-viewer-body] img')).toBeVisible();
    await closePreview(page);
});

async function openPreviewVia(p: Page, key: 'ArrowLeft' | 'ArrowRight', expectName: string) {
    await p.keyboard.press(key);
    await expect(dialog(p)).toContainText(expectName);
}

test('holding an arrow key through every file never locks the device', async () => {
    await openPreview(page, 'module.ts');
    for (let i = 0; i < 40; i++)
        await page.keyboard.press(i % 3 === 2 ? 'ArrowLeft' : 'ArrowRight');
    await page.waitForTimeout(1500);
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByText('HushOS is locked here')).toHaveCount(0);
    await expect(page.getByText('Something went wrong')).toHaveCount(0);
    await closePreview(page);
    // The worker still holds its keys: a preview opens normally afterwards.
    await openPreview(page, 'pixel.png');
    await expect(dialog(page).locator('[data-viewer-body] img')).toBeVisible();
    await closePreview(page);
});

test('a downloaded file decrypts to the exact bytes that were uploaded', async () => {
    await row(page, 'payload.bin').locator('button').first().click(grip);
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    expect(download.suggestedFilename()).toBe('payload.bin');
    const path = await download.path();
    expect(sha256(readFileSync(path!))).toBe(samples.hashes.binary);
    await expect(transfers(page)).toContainText(/Downloaded/);
});

test('folders nest from one dialog, rows drag into them, and a selection downloads as a zip', async () => {
    // The folder's own controls give way to the selection bar while anything is selected.
    await page.keyboard.press('Escape');
    await newFolder(page);
    await page.getByPlaceholder('Reports/2026').fill('photos/inner');
    await page.keyboard.press('Enter');
    await expect(row(page, 'photos')).toBeVisible();
    // The row lands while the dialog is still on its way out; a drag does not wait for it.
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await dragOnto(page, row(page, 'pixel.png'), row(page, 'photos'), 'Move to “photos”');
    await expect(page.getByText(/moved to “photos”/)).toBeVisible();
    await expect(row(page, 'pixel.png')).toHaveCount(0);

    await row(page, 'photos').locator('button').first().dblclick(grip);
    const crumb = page.locator('[data-crumb-id]').first();
    await expect(crumb).toHaveText('My files');
    await expect(row(page, 'inner')).toBeVisible();
    await expect(row(page, 'pixel.png')).toBeVisible();
    // Dropping on a breadcrumb moves back up.
    await dragOnto(page, row(page, 'pixel.png'), crumb, 'Move to “My files”');
    await expect(page.getByText(/moved to My files/)).toBeVisible();

    // A folder in the path drags too: inner, picked up from the breadcrumb and dropped on
    // Drive, moves to the top with the page still showing it. Its own parent is no target.
    await row(page, 'inner').locator('button').first().dblclick(grip);
    const open = page.locator('[data-crumb-drag]').last();
    await expect(open).toHaveText('inner');
    await dragOnto(page, open, page.locator('[data-crumb-id]').nth(1), 'Drop on a folder');
    await expect(page.locator('[data-crumb-id]')).toHaveCount(2);
    await dragOnto(page, open, crumb, 'Move to “My files”');
    await expect(page.getByText('“inner” moved to My files')).toBeVisible();
    await expect(page.locator('[data-crumb-id]')).toHaveCount(1);
    await crumb.click();
    await expect(row(page, 'inner')).toBeVisible();
    // Back where the rest of this suite expects it, by the ordinary route.
    await dragOnto(page, row(page, 'inner'), row(page, 'photos'), 'Move to “photos”');
    await expect(page.getByText('“inner” moved to “photos”')).toBeVisible();
    await expect(row(page, 'pixel.png')).toBeVisible();

    await page.keyboard.press(`${await shortcutModifier(page)}+a`);
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('d')]);
    expect(download.suggestedFilename()).toBe('HushOS files.zip');
    const path = await download.path();
    const listing = execFileSync('unzip', ['-l', path!]).toString();
    for (const name of ['payload.bin', 'notes.md', 'module.ts', 'pixel.png', 'README'])
        expect(listing).toContain(name);
});

test('copy: a file copies beside itself under a “(copy)” name, a folder copies with what is inside, and Alt-drag copies', async () => {
    await row(page, 'notes.md').locator('button').first().click(grip);
    await page.keyboard.press('c');
    await expect(dialog(page)).toContainText('Copy “notes.md”');
    await page.getByRole('button', { name: 'Copy here' }).click();
    await expect(row(page, 'notes (copy).md')).toBeVisible();
    await expect(row(page, 'notes.md')).toBeVisible();

    // The copy is a real file: it previews as the same document.
    await openPreview(page, 'notes (copy).md');
    await expect(dialog(page).locator('.rt-markdown')).toContainText('Notes');
    await closePreview(page);

    // A folder copy walks the tree: photos/inner comes along.
    await row(page, 'photos')
        .locator('button')
        .first()
        .click({ ...grip, button: 'right' });
    await page.getByRole('menuitem', { name: /^Copy/ }).click();
    await page.getByRole('button', { name: 'Copy here' }).click();
    await expect(row(page, 'photos (copy)')).toBeVisible();
    await row(page, 'photos (copy)').locator('button').first().dblclick(grip);
    await expect(row(page, 'inner')).toBeVisible();
    await page.locator('[data-crumb-id]').first().click();

    // Alt while dropping copies instead of moving.
    await page.keyboard.down('Alt');
    await dragOnto(page, row(page, 'pixel.png'), row(page, 'photos'), 'Copy to “photos”');
    await page.keyboard.up('Alt');
    await expect(page.getByText(/copied to “photos”/)).toBeVisible();
    await expect(row(page, 'pixel.png')).toBeVisible();
    await row(page, 'photos').locator('button').first().dblclick(grip);
    await expect(row(page, 'pixel.png')).toBeVisible();
    await page.locator('[data-crumb-id]').first().click();
    await expect(row(page, 'notes.md')).toBeVisible();
});

test('versions: uploading a name again keeps the earlier version, which opens, downloads, restores and deletes', async () => {
    // A README with other words, and another length: each version must be read as itself.
    const newer = join(mkdtempSync(join(tmpdir(), 'hushos-version-')), 'README');
    writeFileSync(newer, 'a newer README, longer than the first one was\n');
    await page.locator('input[type=file]').first().setInputFiles([newer]);
    // The name is taken, so nothing uploads until the person chooses.
    await expect(dialog(page)).toContainText('“README” is already here');
    // Replace is the choice the dialog starts on.
    await expect(dialog(page).getByRole('radio', { name: /Replace/ })).toBeChecked();
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await expect(
        transfers(page).getByRole('listitem').filter({ hasText: 'README' }).last(),
    ).toContainText('Uploaded', { timeout: 60_000 });
    await expect(rows(page)).toHaveCount(8);

    await row(page, 'README')
        .locator('button')
        .first()
        .click({ ...grip, button: 'right' });
    await page.getByRole('menuitem', { name: 'Versions' }).click();
    await expect(dialog(page)).toContainText('Versions of “README”');
    await expect(dialog(page).getByText('Current version', { exact: true })).toBeVisible();
    await expect(dialog(page).getByText('Earlier version', { exact: true })).toBeVisible();
    // The earlier version downloads as the bytes first uploaded, not the current ones.
    const [earlier] = await Promise.all([
        page.waitForEvent('download'),
        dialog(page).getByRole('button', { name: 'Download earlier version' }).click(),
    ]);
    expect(readFileSync((await earlier.path())!, 'utf8')).toBe(
        readFileSync(samples.files.text, 'utf8'),
    );
    // It opens in the viewer as itself, with Restore beside it.
    await dialog(page).getByRole('button', { name: 'Preview earlier version' }).click();
    const viewer = dialog(page).filter({ hasText: 'Restore this version' });
    await expect(viewer.locator('.rt-code')).toContainText('plain text without an extension', {
        timeout: 60_000,
    });
    await expect(viewer).not.toContainText('a newer README');
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await dialog(page).getByRole('button', { name: 'Restore earlier version' }).click();
    await expect(page.getByText(/Earlier version of “README” restored/)).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);

    await row(page, 'README')
        .locator('button')
        .first()
        .click({ ...grip, button: 'right' });
    await page.getByRole('menuitem', { name: 'Versions' }).click();
    await expect(dialog(page).getByText('Earlier version', { exact: true })).toBeVisible();
    await dialog(page).getByRole('button', { name: 'Delete earlier version' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete version' }).click();
    await expect(page.getByText(/Earlier version of “README” deleted/)).toBeVisible();
    await expect(dialog(page).getByText('Earlier version', { exact: true })).toHaveCount(0);
    await expect(dialog(page).getByText('Current version', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
});

test('versions opened while a new version is still on its way catch up when it lands', async () => {
    // The upload's last step is held on the wire, so Versions reads the list before the server
    // has made the new version current.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const held = new Promise<void>((resolve) => (arrived = resolve));
    const complete = '**/api/drive/uploads/*/complete';
    await page.route(complete, async (route) => {
        arrived();
        await released;
        await route.continue();
    });

    const newer = join(mkdtempSync(join(tmpdir(), 'hushos-version-')), 'README');
    writeFileSync(newer, 'a third README, so there is an earlier one again\n');
    await page.locator('input[type=file]').first().setInputFiles([newer]);
    await expect(dialog(page)).toContainText('“README” is already here');
    await expect(dialog(page).getByRole('radio', { name: /Replace/ })).toBeChecked();
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await held;

    await row(page, 'README')
        .locator('button')
        .first()
        .click({ ...grip, button: 'right' });
    await page.getByRole('menuitem', { name: 'Versions' }).click();
    await expect(dialog(page)).toContainText('Versions of “README”');
    // The list as it stood before the new version landed: the previous test deleted the earlier one.
    await expect(dialog(page).getByText(/Older versions stay here/)).toBeVisible();

    release();
    // The same dialog, never reopened, now shows the version the upload replaced.
    await expect(dialog(page).getByText('Earlier version', { exact: true })).toBeVisible({
        timeout: 30_000,
    });
    await expect(dialog(page).getByText(/Older versions stay here/)).toHaveCount(0);
    await page.unroute(complete);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(8);
});

test('a taken name can also be kept under another name or skipped, once or for the whole drop', async () => {
    const input = page.locator('input[type=file]').first();
    // Keep both, with the suggested "(2)" name edited.
    await input.setInputFiles([samples.files.markdown]);
    await expect(dialog(page)).toContainText('“notes.md” is already here');
    await dialog(page)
        .getByRole('radio', { name: /Keep both/ })
        .click();
    const name = dialog(page).getByRole('textbox');
    await expect(name).toHaveValue('notes (2).md');
    await name.fill('notes.md');
    await expect(dialog(page).getByRole('button', { name: 'Continue' })).toBeDisabled();
    await name.fill('notes-again.md');
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await expect(row(page, 'notes-again.md')).toBeVisible({ timeout: 60_000 });
    await expect(rows(page)).toHaveCount(9);

    // Skip, applied to the rest of the drop: one dialog, nothing uploads.
    await input.setInputFiles([samples.files.markdown, samples.files.text]);
    await expect(dialog(page)).toContainText('“notes.md” is already here');
    await expect(dialog(page)).toContainText('Do the same for the other one');
    await dialog(page).getByRole('radio', { name: /Skip/ }).click();
    await dialog(page).getByRole('checkbox').click();
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(9);
    await expect(transfers(page)).not.toContainText(/Uploading/);

    // Closing the dialog is a skip as well.
    await input.setInputFiles([samples.files.image]);
    await expect(dialog(page)).toContainText('“pixel.png” is already here');
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(9);
});

test('the viewer lives in the URL: a name link opens it, arrows replace the entry, back closes it', async () => {
    await row(page, 'notes.md').getByRole('link', { name: 'notes.md' }).click();
    await expect(dialog(page)).toContainText('notes.md');
    await expect(page).toHaveURL(/preview=/);
    const first = page.url();
    await page.keyboard.press('ArrowRight');
    await expect(page).not.toHaveURL(first);
    await expect(page).toHaveURL(/preview=/);
    await page.goBack();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/preview=/);

    // A modifier click is left to the browser, which opens the link in a new tab, and
    // that link opens the same preview. The tab the browser would open is not driven:
    // when a background tab's first page lands before Playwright has attached to it
    // (the production server answers in milliseconds), Playwright never reports the
    // tab, and a wait on it hangs until the test times out. So a listener on the
    // document, behind React's own (the root is hydrated onto the document), notes
    // whether the app claimed the click and then stops the browser opening the tab, and
    // the link's address is opened in a page of its own.
    await page.evaluate(() => {
        document.addEventListener(
            'click',
            (event) => {
                document.documentElement.dataset.modifierClick = event.defaultPrevented
                    ? 'claimed'
                    : 'left';
                event.preventDefault();
            },
            { once: true },
        );
    });
    const link = row(page, 'notes.md').getByRole('link', { name: 'notes.md' });
    await link.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.locator('html')).toHaveAttribute('data-modifier-click', 'left');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/preview=/);
    const href = await link.getAttribute('href');
    expect(href).toMatch(/preview=/);
    const tab = await page.context().newPage();
    await tab.goto(href!);
    await expect(dialog(tab)).toContainText('notes.md', { timeout: 60_000 });
    await tab.close();

    // Closing from the viewer's own control also steps back, so the history has no leftover entry.
    await row(page, 'notes.md').getByRole('link', { name: 'notes.md' }).click();
    await expect(page).toHaveURL(/preview=/);
    await dialog(page)
        .getByRole('button', { name: /close preview/i })
        .click();
    await expect(page).not.toHaveURL(/preview=/);
    // A folder name is a link too.
    await row(page, 'photos').getByRole('link', { name: 'photos' }).click();
    await expect(page).toHaveURL(/\/app\/drive\/f\//);
    await expect(row(page, 'inner')).toBeVisible();
    await page.locator('[data-crumb-id]').first().click();
});

test('the grid view shows thumbnails and the choice survives a reload', async () => {
    await page.getByRole('button', { name: /show as grid/i }).click();
    await expect(row(page, 'pixel.png').locator('img')).toBeVisible({ timeout: 60_000 });
    await page.reload();
    await expect(page.getByRole('button', { name: /show as list/i })).toBeVisible();
    await page.getByRole('button', { name: /show as list/i }).click();
});

test('locking drops every key and unlocking opens the same folder again', async () => {
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Lock on this browser' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Lock', exact: true }).click();
    await expect(
        page.getByRole('heading', { level: 1, name: 'HushOS is locked here' }),
    ).toBeVisible();
    // Locking must not leave the header's unlock dialog open over the page.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.locator('input[autocomplete=current-password]').fill(PASSWORD);
    await page.locator('input[autocomplete=current-password]').press('Enter');
    await expect(rows(page).first()).toBeVisible({ timeout: 60_000 });
    await openPreview(page, 'notes.md');
    await expect(dialog(page).locator('.rt-markdown')).toBeVisible();
    await closePreview(page);
});

test('trash: restore brings a file back, delete forever and empty trash remove the rest for good', async () => {
    await row(page, 'module.ts').locator('button').first().click(grip);
    await page.keyboard.press('Backspace');
    await expect(row(page, 'module.ts')).toHaveCount(0);
    await row(page, 'README').locator('button').first().click(grip);
    await page.keyboard.press('Backspace');
    await expect(row(page, 'README')).toHaveCount(0);

    await page.goto('/app/trash');
    await expect(page.getByRole('heading', { name: 'Trash' })).toBeVisible();
    // In no family there is one Trash: no tabs.
    await expect(page.getByRole('tablist', { name: 'Whose Trash' })).toHaveCount(0);
    await expect(page.getByText('module.ts')).toBeVisible();
    await page.getByRole('button', { name: /delete “module.ts” forever/i }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete forever' }).click();
    await expect(page.getByText(/Deleted “module.ts” forever/)).toBeVisible();
    await expect(page.getByText('module.ts')).toHaveCount(0);
    await expect(page.getByText('README')).toBeVisible();

    await page.getByRole('button', { name: /empty trash/i }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Empty trash' }).click();
    await expect(page.getByText(/Trash emptied/)).toBeVisible();
    await expect(page.getByText('Trash is empty')).toBeVisible();

    await page.goto('/app/drive');
    await expect(row(page, 'notes.md')).toBeVisible();
    await expect(row(page, 'module.ts')).toHaveCount(0);
    await expect(row(page, 'README')).toHaveCount(0);
});

test('the transfers panel closes from its header once everything has finished, and asks before cancelling what has not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hushos-close-'));
    const path = join(dir, 'closing.txt');
    writeFileSync(path, 'a note on the way out\n');
    await page.locator('input[type=file]').first().setInputFiles([path]);
    await expect(row(page, 'closing.txt')).toBeVisible({ timeout: 60_000 });
    await expect(transfers(page)).toContainText(/uploaded/, { timeout: 60_000 });
    // Finished: the cross simply closes the panel, keeping every file where it is.
    await transfers(page).getByRole('button', { name: 'Close transfers' }).click();
    await expect(transfers(page)).toHaveCount(0);
    await expect(row(page, 'closing.txt')).toBeVisible();
    // On its way: the cross asks first, and "Keep going" leaves the transfer alone.
    const big = join(dir, 'still-going.bin');
    writeFileSync(big, Buffer.alloc(24 * 1024 * 1024, 7));
    // The store holds every part, or a fast engine finishes 24 MiB before the pause lands.
    const held: Route[] = [];
    const parts = (url: URL) => url.port === '9000';
    await page
        .context()
        .route(parts, (route) =>
            route.request().method() === 'PUT' ? void held.push(route) : route.continue(),
        );
    await page.locator('input[type=file]').first().setInputFiles([big]);
    await expect(transfers(page)).toBeVisible();
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await transfers(page).getByRole('button', { name: 'Pause all' }).click();
    await expect(transfers(page)).toContainText(/paused/i);
    // Paused, nothing more is sent; the parts that were held go nowhere.
    await page.context().unroute(parts);
    await Promise.all(held.map((route) => route.abort().catch(() => {})));
    await transfers(page).getByRole('button', { name: 'Cancel all transfers' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Cancel this transfer?');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Keep going' }).click();
    await expect(transfers(page)).toContainText(/paused/i);
    await transfers(page).getByRole('button', { name: 'Cancel all transfers' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel it' }).click();
    await expect(transfers(page)).toHaveCount(0);
    await expect(row(page, 'still-going.bin')).toHaveCount(0);
});

test('on a phone a Markdown document stays inside the screen: wide tables and code scroll in their own box', async ({
    browserName,
}) => {
    // Shaped like a real working note: a heading that wraps, a table of long cells, a fenced
    // command on one long line (highlighted, so it keeps its line), nested lists, a bare URL.
    const dir = mkdtempSync(join(tmpdir(), 'hushos-phone-md-'));
    const path = join(dir, 'automation-ideas.md');
    writeFileSync(
        path,
        [
            '# Automation ideas for FY27 Endpoint Operations: candidates, owners and targets for phase 1',
            '',
            'Collected from the *FY27 Endpoint Operations* planning sessions and the *Service Desk Retrospective*.',
            '',
            '---',
            '',
            '| Measure | Baseline across every region and device class | Target | Notes for the owners |',
            '| --- | --- | --- | --- |',
            '| Patch compliance within fourteen days of release | 61% of managed endpoints | ≥ 75% | From the weekly export, retired devices left out |',
            '| Password reset and lockout tickets | 4,210 a quarter | ≥ 30% reduction YoY | Self-service reset is the main lever |',
            '',
            '1. Self-service password reset',
            '   - Enrol every account at first sign-in',
            '     - Ask again after 30 days',
            '',
            '```sh',
            `curl --silent --header 'Accept: text/csv' 'https://reports.example.com/endpoint-operations/fy27/patch-compliance/weekly/export?region=all&class=all&retired=excluded' --output patch-compliance-weekly.csv`,
            '```',
            '',
            'Reference: https://learn.example.com/en-us/endpoint-operations/automation/patch-compliance/reporting/weekly-export-with-filters?view=fy27-planning',
            '',
        ].join('\n'),
    );
    // A neighbour, so Right has a next file to step to when the table doesn't keep the key.
    const neighbour = join(dir, 'automation-notes.txt');
    writeFileSync(neighbour, 'the next file\n');
    const desk = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    try {
        await page.locator('input[type=file]').first().setInputFiles([path, neighbour]);
        await expect(row(page, 'automation-ideas.md')).toBeVisible({ timeout: 60_000 });
        await expect(row(page, 'automation-notes.txt')).toBeVisible({ timeout: 60_000 });
        await openPreview(page, 'automation-ideas.md');
        const body = dialog(page).locator('[data-viewer-body]');
        const rendered = body.locator('.rt-markdown');
        // Measured once the fence is highlighted: its <pre> keeps the long line whole.
        await expect(rendered.locator('pre.shiki')).toBeVisible({ timeout: 60_000 });
        const sideways = () => body.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(await sideways(), 'the viewer scrolls sideways').toBeLessThanOrEqual(0);
        // The heading starts and ends on the screen, not past its left edge.
        const heading = (await rendered.locator('h1').boundingBox())!;
        expect(heading.x, 'the heading starts off the screen').toBeGreaterThanOrEqual(0);
        expect(heading.x + heading.width).toBeLessThanOrEqual(390);
        // The table and the code are as wide as the screen allows and scroll inside themselves.
        for (const wide of [rendered.locator('.rt-table'), rendered.locator('pre.shiki')]) {
            const box = (await wide.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(390);
            expect(await wide.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
        }
        await expect(rendered.getByRole('table')).toBeVisible();
        // From the keyboard, a focused box scrolls with the arrows; they don't step to the next file.
        await expect(dialog(page).getByRole('button', { name: 'Next file' })).toBeEnabled();
        for (const wide of [rendered.locator('.rt-table'), rendered.locator('pre.shiki')]) {
            await wide.focus();
            // The event is kept to read once dispatch is over: nothing on the way may cancel it.
            await wide.evaluate((el) =>
                el.addEventListener('keydown', (event) => Object.assign(el, { pressed: event }), {
                    once: true,
                }),
            );
            await page.keyboard.press('ArrowRight');
            await expect(dialog(page).getByRole('heading', { level: 2 })).toHaveText(
                'automation-ideas.md',
                { timeout: 3_000 },
            );
            const cancelled = await wide.evaluate(
                (el) => (el as HTMLElement & { pressed?: KeyboardEvent }).pressed?.defaultPrevented,
            );
            expect(cancelled, 'the arrow key was taken from the box').toBe(false);
            // Playwright's WebKit doesn't scroll a focused box from a pressed arrow at all.
            if (browserName === 'chromium')
                await expect.poll(() => wide.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
        }
        // The source wraps on a phone: nothing sideways there either.
        await dialog(page).getByRole('button', { name: 'Source', exact: true }).click();
        await expect(body.locator('.rt-code')).toBeVisible();
        expect(await sideways(), 'the source scrolls sideways').toBeLessThanOrEqual(0);
        await closePreview(page);
    } finally {
        await page.setViewportSize(desk);
    }
});
