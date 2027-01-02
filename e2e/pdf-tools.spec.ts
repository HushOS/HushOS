import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SQL } from 'bun';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { pdfPages } from '../apps/web/src/lib/pdf-tools/pdf-reader.testkit';
import expected from './fixtures/pdfs/expected.json';
import {
    e2eDatabase,
    grip,
    holdFirstLanded,
    newPersistentContext,
    registerAccount,
} from './helpers';
import { noPlaintext, storage, workspaceOf } from './plaintext';

/*
 * Edit pages (docs/file-tools-design.md, section 7 (c)), against e2e/fixtures/pdfs: merging gives
 * the sum of the pages, in the order and turned as the dialog left them; splitting gives one file a
 * range; a new version keeps the earlier one; Save as images gives one image a page at the size the
 * resolution makes it; the signed PDF warns, and the password PDF and one whose object stream unpacks
 * past its bound are refused, the worker still standing; each kind of run cancelled once its first
 * file landed leaves nothing. Then the plaintext checks, after those too: the fixtures' canary is in no stored object,
 * IndexedDB, Cache Storage, the private file system or the browser's profile on disk.
 */

test.describe.configure({ mode: 'serial' });

const FIXTURES = join(__dirname, 'fixtures/pdfs');
const FILES = [
    'plain.pdf',
    'rotated.pdf',
    'signed.pdf',
    'encrypted.pdf',
    'outline-form.pdf',
    'transparency.pdf',
    'user-unit.pdf',
    'inflate-stream.pdf',
];
const CANARY = Buffer.from(expected.canary);
const pagesOf = (name: string) => expected.files.find((file) => file.file === name)!.pages!;

let page: Page;
let context: BrowserContext | undefined;
let profile: string | undefined;
let downloads: string | undefined;
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-pdf-tools-')) return;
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

/* Edit pages from the selection's own menu, the transfers panel's finished rows cleared first. */
async function editPages(p: Page, names: string[]) {
    const clear = p.getByRole('button', { name: 'Clear finished' });
    if (await clear.isVisible()) await clear.click();
    await select(p, names);
    await row(p, names[0]!).click({ button: 'right', position: grip.position });
    await p.getByRole('menuitem', { name: 'Edit pages' }).click();
    await expect(dialog(p).getByRole('heading', { name: /^Edit pages of/ })).toBeVisible();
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

const readBack = pdfPages;

/* A PNG's width and height from its header. */
function pngSize(bytes: Uint8Array) {
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return { width: view.getUint32(16), height: view.getUint32(20) };
}

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(240_000);
    profile = mkdtempSync(join(tmpdir(), 'hushos-pdf-tools-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-pdf-tools-downloads-'));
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
        .setInputFiles(FILES.map((name) => join(FIXTURES, name)));
    for (const name of FILES) await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
    await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click();
});

test.afterAll(async () => {
    await context?.close();
    removeMade(profile);
    removeMade(downloads);
});

test('merging gives the sum of the pages, turned and in the order the dialog left them', async () => {
    await editPages(page, ['plain.pdf', 'rotated.pdf']);
    const form = dialog(page);
    const tiles = form.locator('[data-page]');
    await expect(tiles).toHaveCount(5, { timeout: 30_000 });
    // As read: plain's three, then rotated's two, each turned as its PDF has it.
    expect(
        await tiles.evaluateAll((all) => all.map((tile) => tile.getAttribute('data-rotate'))),
    ).toEqual(['0', '0', '0', '180', '90']);
    // Page 1 turned a quarter; page 3 put first with its own button, the keyboard's way.
    await form.getByRole('button', { name: 'Rotate page 1' }).click();
    await form.getByRole('button', { name: 'Move page 3 earlier' }).click();
    await form.getByRole('button', { name: 'Move page 2 earlier' }).click();
    // Several PDFs are one new file, named after the first.
    await expect(form.getByRole('button', { name: 'One file' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    await expect(form.getByRole('textbox', { name: 'Name' })).toHaveValue('plain (merged).pdf');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(transfers(page)).toContainText('Making plain (merged).pdf');
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });

    const merged = await readBack(await download(page, 'plain (merged).pdf'));
    const [letter, a4, small] = pagesOf('plain.pdf');
    const [rotatedLetter, wide] = pagesOf('rotated.pdf');
    expect(merged).toEqual([
        { ...small, label: 'Page 3' },
        { ...letter, rotate: 90, label: 'Page 1' },
        { ...a4, label: 'Page 2' },
        { ...rotatedLetter, label: 'Page 1' },
        { ...wide, label: 'Page 2' },
    ]);
    // The sources are untouched beside it.
    for (const name of ['plain.pdf', 'rotated.pdf']) await expect(row(page, name)).toBeVisible();
});

test('splitting gives one file a range, named for its pages', async () => {
    await editPages(page, ['plain.pdf']);
    const form = dialog(page);
    await expect(form.locator('[data-page]')).toHaveCount(3, { timeout: 30_000 });
    await form.getByRole('button', { name: 'Split after page 1' }).click();
    await expect(form.getByRole('button', { name: 'Split after page 1' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    // Split, a new version can't be: the choice is the files.
    await expect(form.getByRole('button', { name: 'New version' })).toHaveCount(0);
    await expect(form.getByRole('button', { name: '2 files' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    await expect(form.getByRole('list', { name: 'Files' })).toHaveText(
        /plain \(page 1\)\.pdf\s*plain \(pages 2–3\)\.pdf/,
    );
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(transfers(page)).toContainText('Splitting plain.pdf');
    // One run, one row, two files.
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });
    await expect(row(page, 'plain (page 1).pdf')).toBeVisible();
    await expect(row(page, 'plain (pages 2–3).pdf')).toBeVisible();
    const [letter, a4, small] = pagesOf('plain.pdf');
    expect(await readBack(await download(page, 'plain (page 1).pdf'))).toEqual([
        { ...letter, label: 'Page 1' },
    ]);
    expect(await readBack(await download(page, 'plain (pages 2–3).pdf'))).toEqual([
        { ...a4, label: 'Page 2' },
        { ...small, label: 'Page 3' },
    ]);
});

test('a new version keeps the earlier one, which still has every page', async () => {
    const id = await row(page, 'plain.pdf').getAttribute('data-node-id');
    await editPages(page, ['plain.pdf']);
    const form = dialog(page);
    await expect(form.locator('[data-page]')).toHaveCount(3, { timeout: 30_000 });
    // Nothing changed yet: a version the same as the last isn't offered.
    await expect(form.getByRole('button', { name: 'New version' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    await expect(form.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await form.getByRole('button', { name: 'Remove page 2' }).click();
    await expect(form.locator('[data-page]')).toHaveCount(2);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(transfers(page)).toContainText('Saved as a new version', { timeout: 60_000 });
    // Two versions of the one file, the earlier one's object still in the store at its size.
    const database = new SQL(e2eDatabase().url);
    try {
        const versions = await database`
            select v.id, o.object_key, o.ciphertext_size from file_versions v
            join drive_objects o on o.id = v.object_id
            where v.node_id = ${id} order by v.created_at`;
        expect(versions).toHaveLength(2);
        const client = storage();
        for (const version of versions)
            expect((await client.file(version.object_key).bytes()).byteLength).toBe(
                Number(version.ciphertext_size),
            );
    } finally {
        await database.close();
    }
    // The file as the folder lists it now is the new version.
    await page.reload();
    await expect(row(page, 'plain.pdf')).toBeVisible({ timeout: 60_000 });
    const [letter, , small] = pagesOf('plain.pdf');
    expect(await readBack(await download(page, 'plain.pdf'))).toEqual([
        { ...letter, label: 'Page 1' },
        { ...small, label: 'Page 3' },
    ]);
    await expect(row(page, 'plain (2).pdf')).toHaveCount(0);
});

test('Save as images gives one PNG a page, at 150 dpi, turned with the page', async () => {
    await editPages(page, ['rotated.pdf']);
    const form = dialog(page);
    await expect(form.locator('[data-page]')).toHaveCount(2, { timeout: 30_000 });
    await form.getByRole('button', { name: 'Images' }).click();
    await expect(form.getByRole('button', { name: 'PNG' })).toHaveAttribute('aria-pressed', 'true');
    await expect(form.getByRole('button', { name: '150 dpi' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    // The renderer holds the decrypted PDFs: it is a tools worker, served the policy that names no source.
    const script = page.waitForResponse((response) =>
        /\/assets\/pdf-render\.tool-worker-[\w-]+\.js$/.test(new URL(response.url()).pathname),
    );
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await script).headers()['content-security-policy']).toBe(
        "default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'; base-uri 'none'; form-action 'none'",
    );
    await expect(transfers(page)).toContainText('Saving rotated.pdf as images');
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 90_000 });
    await row(page, 'rotated (images)').getByRole('link', { name: 'rotated (images)' }).click();
    await expect(row(page, 'page 001.png')).toBeVisible({ timeout: 30_000 });
    await expect(row(page, 'page 002.png')).toBeVisible();
    await expect(page.locator('[data-node-id]')).toHaveCount(2);
    // Letter turned 180 stays 1275 by 1650; the wide page turned 90 stands 844 by 1500.
    expect(pngSize(await download(page, 'page 001.png'))).toEqual({ width: 1275, height: 1650 });
    expect(pngSize(await download(page, 'page 002.png'))).toEqual({ width: 844, height: 1500 });
    await page.goBack();
    await expect(row(page, 'rotated.pdf')).toBeVisible();
});

test('Save as images draws a transparency group, and a page in units of two points at its full size', async () => {
    await editPages(page, ['transparency.pdf', 'user-unit.pdf']);
    const form = dialog(page);
    await expect(form.locator('[data-page]')).toHaveCount(2, { timeout: 30_000 });
    await form.getByRole('button', { name: 'Images' }).click();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 90_000 });
    await row(page, 'transparency (images)')
        .getByRole('link', { name: 'transparency (images)' })
        .click();
    await expect(row(page, 'page 002.png')).toBeVisible({ timeout: 30_000 });
    expect(pngSize(await download(page, 'page 001.png'))).toEqual({ width: 1275, height: 1650 });
    // 300 by 200 units of two points: 600 by 400 points, 1250 by 833 at 150 dpi, never clipped to its MediaBox.
    expect(pngSize(await download(page, 'page 002.png'))).toEqual({ width: 1250, height: 833 });
    await page.goBack();
    await expect(row(page, 'plain.pdf')).toBeVisible();
});

test('the signed PDF warns before saving, a form warns, and the password and inflating PDFs are refused', async () => {
    await editPages(page, ['signed.pdf']);
    let form = dialog(page);
    await expect(form.locator('[data-page]')).toHaveCount(1, { timeout: 30_000 });
    await expect(form).toContainText('Its digital signature won’t be valid in the new file.');
    await expect(form).toContainText('Bookmarks and form fields may not carry over.');
    await form.getByRole('button', { name: 'Cancel' }).click();

    await editPages(page, ['outline-form.pdf']);
    form = dialog(page);
    await expect(form.locator('[data-page]')).toHaveCount(2, { timeout: 30_000 });
    await expect(form).toContainText('Bookmarks and form fields may not carry over.');
    await expect(form).not.toContainText('digital signature');
    await form.getByRole('button', { name: 'Cancel' }).click();

    await editPages(page, ['encrypted.pdf']);
    form = dialog(page);
    await expect(form.getByRole('alert')).toHaveText(
        'This PDF has a password. Remove it in another app first.',
        { timeout: 30_000 },
    );
    await expect(form.locator('[data-page]')).toHaveCount(0);
    await expect(form.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
    await form.locator('form').getByRole('button', { name: 'Close' }).click();
    // Merging it with another is refused the same way, naming it.
    await editPages(page, ['plain.pdf', 'encrypted.pdf']);
    await expect(dialog(page).getByRole('alert')).toHaveText(
        '“encrypted.pdf” has a password. Remove it in another app first.',
        { timeout: 30_000 },
    );
    await dialog(page).locator('form').getByRole('button', { name: 'Close' }).click();
    // An object stream unpacking past 64 MiB: refused in words, never inflated until the worker dies.
    await editPages(page, ['inflate-stream.pdf']);
    await expect(dialog(page).getByRole('alert')).toHaveText(
        'This PDF is too complex to edit here.',
        { timeout: 30_000 },
    );
    await dialog(page).locator('form').getByRole('button', { name: 'Close' }).click();
});

test('a save, a split and Save as images cancelled once the first file landed leave nothing, not in the Trash either', async () => {
    const save = await holdFirstLanded(page);
    await editPages(page, ['rotated.pdf', 'outline-form.pdf']);
    await dialog(page).getByRole('textbox', { name: 'Name' }).fill('Landed.pdf');
    await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
    await save.cancel('Making Landed.pdf');

    const split = await holdFirstLanded(page);
    // Two pages since the new version saved above.
    await editPages(page, ['plain.pdf']);
    await expect(dialog(page).locator('[data-page]')).toHaveCount(2, { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Split after page 1' }).click();
    await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
    await split.cancel('Splitting plain.pdf');

    const images = await holdFirstLanded(page);
    await editPages(page, ['rotated.pdf']);
    await expect(dialog(page).locator('[data-page]')).toHaveCount(2, { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Images' }).click();
    await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
    await images.cancel('Saving rotated.pdf as images');
});

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    // Seven sources, the merge, two splits, a second version and four images.
    await noPlaintext({
        page,
        workspace: await workspaceOf(page, 'plain.pdf'),
        profile: profile!,
        canaries: [CANARY],
        objects: 15,
    });
});
