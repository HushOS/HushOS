import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import Vips from 'wasm-vips';
import { heifExtras } from '../apps/web/src/lib/images/heif';
import {
    grip,
    holdFirstLanded,
    newPersistentContext,
    registerAccount,
    rightClick,
} from './helpers';
import { noPlaintext, workspaceOf } from './plaintext';

/*
 * Image conversion (docs/file-tools-design.md, section 7 (e)), against the production build: a
 * phone photo stored sideways with GPS and a Display P3 profile converts to JPEG upright, the
 * profile and GPS kept, and to PNG with the location and camera details gone; WebP resized keeps
 * the aspect and never enlarges; HEIC converts where the browser decodes it (WebKit) and is
 * refused in words elsewhere; a 400-megapixel header is refused before anything is made; a run
 * cancelled once its first image landed leaves nothing. libvips's WebAssembly is fetched only once a
 * conversion starts, and its worker is served the policy that names no source. Then the plaintext
 * checks: the photo's canary is in no stored object, IndexedDB, Cache Storage, private file system
 * or the browser's profile on disk. Outputs are read back with the same libvips, in Node.
 */

test.describe.configure({ mode: 'serial' });

const FIXTURES = join(__dirname, 'fixtures/images/convert');
const IMAGES = ['quadrants.jpg', 'wide.png', 'quadrants.heic', 'bomb.png'];
const CANARY = Buffer.from('HushCanaryCam');
const WORKER_POLICY =
    "default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'; base-uri 'none'; form-action 'none'";
// The quadrants upright: the stored bottom-left (blue) is the top-left once turned.
const BLUE = [20, 20, 230];

let page: Page;
let context: BrowserContext | undefined;
let profile: string | undefined;
let downloads: string | undefined;
let vips: Awaited<ReturnType<typeof Vips>>;
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-images-convert-'))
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

/* Convert, then Format or size, from the row's menu. */
async function convert(p: Page, names: string[]) {
    await select(p, names);
    await rightClick(row(p, names[0]!), grip);
    await p.getByRole('menuitem', { name: 'Convert' }).click();
    await p.getByRole('menuitem', { name: 'Format or size' }).click();
    await expect(dialog(p).getByRole('heading', { name: /^Convert/ })).toBeVisible();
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

function read(bytes: Uint8Array) {
    const image = vips.Image.newFromBuffer(bytes);
    return {
        image,
        format: image.getString('vips-loader'),
        pixel: (x: number, y: number) => image.getpoint(x, y).slice(0, 3),
        field: (name: string) => (image.getTypeof(name) ? image.getString(name) : null),
        profile: () =>
            image.getTypeof('icc-profile-data')
                ? Buffer.from(image.getBlob('icc-profile-data'))
                : null,
    };
}

function near(actual: number[], expected: number[], tolerance = 24) {
    actual.forEach((value, i) =>
        expect(Math.abs(value - expected[i]!)).toBeLessThanOrEqual(tolerance),
    );
}

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(240_000);
    vips = await Vips();
    profile = mkdtempSync(join(tmpdir(), 'hushos-images-convert-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-images-convert-downloads-'));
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

test('a sideways phone photo becomes an upright JPEG, its profile and GPS kept', async () => {
    const wasm: string[] = [];
    page.on('request', (request) => {
        if (/\/assets\/vips-[\w-]+\.wasm$/.test(new URL(request.url()).pathname))
            wasm.push(request.url());
    });
    // The dialog reads the headers in the image worker, a tools worker, before anything else.
    const script = page.waitForResponse((response) =>
        /\/assets\/images\.tool-worker-[\w-]+\.js$/.test(new URL(response.url()).pathname),
    );
    await convert(page, ['quadrants.jpg']);
    expect((await script).headers()['content-security-policy']).toBe(WORKER_POLICY);
    const form = dialog(page);
    await expect(form.getByRole('button', { name: 'JPEG' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    await expect(form.getByRole('button', { name: 'Original' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    // Off by default: converting is not editing.
    await expect(
        form.getByRole('checkbox', { name: 'Remove location and camera details' }),
    ).not.toBeChecked();
    // Nothing of libvips's WebAssembly yet: it loads when a conversion starts.
    expect(wasm).toEqual([]);
    await form.getByRole('button', { name: 'Convert', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(transfers(page)).toContainText('Converting quadrants.jpg');
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });
    expect(wasm.length).toBe(1);
    // Beside its source, under the next free name.
    await expect(row(page, 'quadrants (2).jpg')).toBeVisible();

    const out = read(await download(page, 'quadrants (2).jpg'));
    expect(out.format).toBe('jpegload_buffer');
    expect([out.image.width, out.image.height]).toEqual([48, 64]);
    near(out.pixel(4, 4), BLUE);
    expect(out.image.getInt('orientation')).toBe(1);
    expect(out.field('exif-ifd3-GPSLatitude')).toMatch(/^51\/1 30\/1 /);
    const source = read(new Uint8Array(readFileSync(join(FIXTURES, 'quadrants.jpg'))));
    expect(out.profile()?.equals(source.profile()!)).toBe(true);
});

test('to PNG with location and camera details removed: none left, the profile kept', async () => {
    await convert(page, ['quadrants.jpg']);
    const form = dialog(page);
    await form.getByRole('button', { name: 'PNG' }).click();
    // A longest side of 1024 is past the photo's: never enlarged, so not "(resized)".
    await form.getByRole('button', { name: '1024 px' }).click();
    await form.getByRole('checkbox', { name: 'Remove location and camera details' }).click();
    await form.getByRole('button', { name: 'Convert', exact: true }).click();
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });
    const bytes = await download(page, 'quadrants.png');
    expect(Buffer.from(bytes).includes(CANARY)).toBe(false);
    const out = read(bytes);
    expect(out.format).toBe('pngload_buffer');
    expect([out.image.width, out.image.height]).toEqual([48, 64]);
    near(out.pixel(4, 4), BLUE);
    expect(out.field('exif-ifd3-GPSLatitude')).toBeNull();
    expect(out.image.getTypeof('exif-data')).toBe(0);
    expect(out.profile()).not.toBeNull();
});

test('WebP resized keeps the aspect and the corners', async () => {
    await convert(page, ['wide.png']);
    const form = dialog(page);
    await form.getByRole('button', { name: 'WebP' }).click();
    await form.getByRole('button', { name: 'Custom' }).click();
    await form.getByRole('textbox', { name: 'Pixels' }).fill('100');
    await form.getByRole('button', { name: 'Convert', exact: true }).click();
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });
    const out = read(await download(page, 'wide (resized).webp'));
    expect(out.format).toBe('webpload_buffer');
    // 300 x 200 to a longest side of 100: 100 x 67.
    expect([out.image.width, out.image.height]).toEqual([100, 67]);
    near(out.pixel(4, 4), [230, 20, 20]);
    near(out.pixel(95, 62), [240, 240, 20]);
});

test('HEIC converts where the browser decodes it, and is refused in words elsewhere', async ({
    browserName,
}) => {
    await convert(page, ['quadrants.heic']);
    await dialog(page).getByRole('button', { name: 'Convert', exact: true }).click();
    if (browserName !== 'webkit') {
        await expect(transfers(page)).toContainText(
            'This browser can’t open HEIC photos such as “quadrants.heic”. Use Safari or the HushOS app.',
            { timeout: 60_000 },
        );
        await expect(row(page, 'quadrants (3).jpg')).toHaveCount(0);
        return;
    }
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 60_000 });
    const out = read(await download(page, 'quadrants (3).jpg'));
    expect([out.image.width, out.image.height]).toEqual([48, 64]);
    near(out.pixel(4, 4), BLUE, 40);
    expect(out.field('exif-ifd3-GPSLatitude')).toMatch(/^51\/1 30\/1 /);
    // The HEIC's own profile, byte for byte: not another one that also happens to be Display P3.
    const { icc } = heifExtras(new Uint8Array(readFileSync(join(FIXTURES, 'quadrants.heic'))));
    expect(icc).not.toBeNull();
    expect(out.profile()?.equals(Buffer.from(icc!))).toBe(true);
});

test('a header of 400 megapixels is refused before anything is made', async () => {
    await convert(page, ['bomb.png']);
    await expect(dialog(page).getByRole('alert')).toHaveText(
        'This image is too large to convert here.',
        { timeout: 30_000 },
    );
    await expect(dialog(page).getByRole('button', { name: 'Convert', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    // Nothing was made from it, under any of the names a conversion would give it.
    for (const name of ['bomb.jpg', 'bomb.webp', 'bomb (2).png'])
        await expect(row(page, name)).toHaveCount(0);
});

test('a run cancelled once its first image landed leaves nothing, not in the Trash either', async () => {
    const run = await holdFirstLanded(page);
    await convert(page, ['wide.png', 'quadrants.jpg']);
    await dialog(page).getByRole('button', { name: 'WebP' }).click();
    await dialog(page).getByRole('button', { name: 'Convert', exact: true }).click();
    await run.cancel('Converting 2 images');
});

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    // The four images and the three made of them.
    await noPlaintext({
        page,
        workspace: await workspaceOf(page, 'quadrants.jpg'),
        profile: profile!,
        canaries: [CANARY],
        objects: IMAGES.length + 3,
    });
});
