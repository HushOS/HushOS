import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { S3Client, SQL } from 'bun';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import Vips from 'wasm-vips';
import {
    appModule,
    e2eDatabase,
    grip,
    newFolder,
    newLink,
    newPersistentContext,
    openFolder,
    registerAccount,
    rightClick,
    sha256,
} from './helpers';
import { earlierVersions } from './editing';
import {
    closeEditor,
    colour,
    dialog,
    download,
    drag,
    near,
    openEditor,
    read,
    row,
    save,
    stage,
    status,
} from './editing-image';

/*
 * The image editor (docs/editing-design.md, section 2; editing milestone 3), against the production
 * build: the editor's chunk and libvips's WebAssembly come with the first image Edit and not
 * before; a sideways phone photo turned and marked saves as a new version, upright, its colour
 * profile and its location and camera details kept; a crop alone of a JPEG keeps its pixels exactly;
 * Remove location and camera details is off until ticked, a change to save of its own, and asks about
 * a shared photo's location only then; no save, with it or without, holds a picture of the photo
 * before the edit that a camera hid in it; a motion photo is never written over, whatever the edit; a
 * redaction saves a new file by default and leaves the original as it was; Replace and delete the
 * original asks first and then leaves no earlier version; HEIC is refused in words where the browser
 * can't decode it. Then the plaintext checks: the photo's canary is in no stored object,
 * IndexedDB, Cache Storage, private file system or the browser's profile on disk. Outputs are read
 * back with the same libvips, in Node.
 */

test.describe.configure({ mode: 'serial' });

const EDIT = join(__dirname, 'fixtures/images/edit');
const CONVERT = join(__dirname, 'fixtures/images/convert');
const FILES = [
    join(EDIT, 'photo.jpg'),
    join(EDIT, 'grid.png'),
    join(EDIT, 'photo.heic'),
    join(CONVERT, 'quadrants.jpg'),
    join(EDIT, 'animated/two.webp'),
    join(EDIT, 'photo.webp'),
    join(EDIT, 'details/camera.jpg'),
    join(EDIT, 'details/camera.webp'),
    join(CONVERT, 'motion-samsung.jpg'),
];
/* A text in every picture camera.jpg hides of itself, and in every place a leftover could come from. */
const MARKERS = Object.values(
    (
        JSON.parse(readFileSync(join(EDIT, 'details/details.json'), 'utf8')) as {
            markers: Record<string, string>;
        }
    ).markers,
);
const CANARY = Buffer.from('HushCanaryCam');
const WORKER_POLICY =
    "default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'; base-uri 'none'; form-action 'none'";

let page: Page;
let context: BrowserContext | undefined;
let profile: string | undefined;
let downloads: string | undefined;
let vips: Awaited<ReturnType<typeof Vips>>;
/* Every path the page asked for, from before the sign-up: the post-unlock preload's included. */
const fetched: string[] = [];
const remove = (p: Page) =>
    p.getByRole('menuitemcheckbox', { name: 'Remove location and camera details' });

/* Remove location and camera details, in the editor's overflow: turned to `on`, or left as it is. */
async function removeDetails(p: Page, was: boolean, on = was) {
    // A mark just drawn is selected, and its own menu is there instead: Escape lets go of it.
    if (await dialog(p).getByRole('button', { name: 'Delete', exact: true }).isVisible())
        await p.keyboard.press('Escape');
    await dialog(p).getByRole('button', { name: 'More', exact: true }).click();
    await expect(remove(p)).toBeChecked({ checked: was });
    if (on !== was) {
        await remove(p).click();
        // The menu stays open on its check, the one place that shows the choice.
        await expect(remove(p)).toBeChecked({ checked: on });
    }
    // Escape closes the menu, never the editor behind it.
    await p.keyboard.press('Escape');
    await expect(remove(p)).toHaveCount(0);
    await expect(stage(p)).toBeVisible();
}
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-editing-images-'))
        return;
    rmSync(dir, { recursive: true, force: true });
}

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(240_000);
    vips = await Vips();
    profile = mkdtempSync(join(tmpdir(), 'hushos-editing-images-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-editing-images-downloads-'));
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
    page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
    await registerAccount(page);
    await page.locator('input[type=file]').first().setInputFiles(FILES);
    for (const path of FILES)
        await expect(row(page, basename(path))).toBeVisible({ timeout: 120_000 });
    await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click();
});

test.afterAll(async () => {
    await context?.close();
    removeMade(profile);
    removeMade(downloads);
});

test('the editor and libvips come with the first image Edit, never before', async () => {
    // Signed up, unlocked (the post-unlock preload ran), files uploaded, and an image open.
    await row(page, 'quadrants.jpg')
        .getByRole('link', { name: 'quadrants.jpg', exact: true })
        .click();
    await expect(dialog(page).getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
    // A pointer passing over Edit fetches nothing of the image editor: only pressing it does.
    await dialog(page).getByRole('button', { name: 'Edit', exact: true }).hover();
    // Long enough for the preload (and any hover) to have asked for everything it asks for.
    await page.waitForTimeout(3_000);
    expect(fetched.filter((path) => appModule('image-editor').test(path))).toEqual([]);
    expect(fetched.filter((path) => /\/assets\/vips-[\w-]+\.wasm$/.test(path))).toEqual([]);
    const worker = page.waitForResponse((response) =>
        /\/assets\/images\.tool-worker-[\w-]+\.js$/.test(new URL(response.url()).pathname),
    );
    await dialog(page).getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    // The photo is on screen before any edit: the canvas under the stage holds its pixels.
    await expect
        .poll(() =>
            page.evaluate(() => {
                const canvas = document
                    .querySelector('[data-image-stage]')
                    ?.parentElement?.querySelector('canvas');
                if (!canvas || !canvas.width) return 0;
                const { data } = canvas
                    .getContext('2d')!
                    .getImageData(0, 0, canvas.width, canvas.height);
                let opaque = 0;
                for (let i = 3; i < data.length; i += 4) if (data[i]) opaque++;
                return opaque / (canvas.width * canvas.height);
            }),
        )
        .toBeGreaterThan(0.99);
    expect((await worker).headers()['content-security-policy']).toBe(WORKER_POLICY);
    expect(fetched.filter((path) => appModule('image-editor').test(path)).length).toBe(1);
    expect(fetched.filter((path) => /\/assets\/vips-[\w-]+\.wasm$/.test(path)).length).toBe(1);
    await removeDetails(page, false);
    await expect(save(page)).toBeDisabled();
    await closeEditor(page);
});

test('a sideways phone photo turned and marked saves as a new version: upright, its profile and details kept', async () => {
    await openEditor(page, 'quadrants.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'Rotate right' }).click();
    await dialog(page).getByRole('button', { name: 'Box', exact: true }).click();
    await colour(page, 'Blue');
    await drag(page, [0.3, 0.3], [0.7, 0.7]);
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    expect(await earlierVersions(page, 'quadrants.jpg')).toBe(1);

    const out = read(vips, await download(page, 'quadrants.jpg'));
    expect(out.format).toBe('jpegload_buffer');
    // Upright 48 x 64 turned right: 64 x 48, the upright bottom-left (yellow) now top-left.
    expect([out.image.width, out.image.height]).toEqual([64, 48]);
    near(out.pixel(3, 3), [240, 240, 20]);
    near(out.pixel(60, 3), [20, 20, 230]);
    near(out.pixel(3, 44), [20, 200, 20]);
    near(out.pixel(60, 44), [230, 20, 20]);
    // The box's left edge, drawn in blue, a third of the way in.
    near(out.pixel(Math.round(64 * 0.3), 24), [0, 113, 227], 60);
    const orientation = out.image.getTypeof('orientation') ? out.image.getInt('orientation') : 1;
    expect(orientation).toBe(1);
    for (const field of ['xmp-data', 'iptc-data']) expect(out.has(field)).toBe(false);
    expect(out.image.getString('exif-ifd0-Make')).toContain('HushCanaryCam');
    expect(out.image.getString('exif-ifd2-PixelXDimension')).toContain('64');
    const source = read(vips, new Uint8Array(readFileSync(join(CONVERT, 'quadrants.jpg'))));
    expect(out.profile()?.equals(source.profile()!)).toBe(true);
});

test('a crop alone of a JPEG keeps its pixels exactly', async () => {
    await openEditor(page, 'photo.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'Crop', exact: true }).click();
    // The largest square, centred: 192 x 192 from x 32, on the photo's 16-pixel block grid.
    await dialog(page).getByRole('button', { name: 'Square' }).click();
    await dialog(page).getByRole('button', { name: 'Apply' }).click();
    await save(page).click();
    // Not a redaction and not shared: no question, a new version.
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    const bytes = await download(page, 'photo.jpg');
    expect(Buffer.from(bytes).includes(CANARY)).toBe(true);
    expect(read(vips, bytes).image.getString('exif-ifd3-GPSLatitude')).toContain('51');
    const out = vips.Image.newFromBuffer(bytes);
    expect([out.width, out.height]).toEqual([192, 192]);
    const mine = out.writeToMemory() as Uint8Array;
    const source = vips.Image.newFromBuffer(readFileSync(join(EDIT, 'photo.jpg')));
    const theirs = source.writeToMemory() as Uint8Array;
    // Away from the cut edges (where chroma is smoothed across them): not one value changed.
    let changed = 0;
    for (let y = 16; y < 176; y++)
        for (let x = 16; x < 176; x++)
            for (let band = 0; band < 3; band++)
                if (mine[(y * 192 + x) * 3 + band] !== theirs[(y * 256 + x + 32) * 3 + band])
                    changed++;
    expect(changed).toBe(0);
    expect(
        read(vips, bytes)
            .profile()
            ?.equals(read(vips, new Uint8Array(readFileSync(join(EDIT, 'photo.jpg')))).profile()!),
    ).toBe(true);
});

test('the checkbox alone is a change: off until ticked, saved without its details, then with them again', async () => {
    await openEditor(page, 'camera.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await expect(save(page)).toBeDisabled();
    // Ticked: unsaved, and leaving asks; unticked again: as it was opened.
    await removeDetails(page, false, true);
    await expect(save(page)).toBeEnabled();
    // A change of its own: there is nothing for Undo to take back.
    await expect(dialog(page).getByRole('button', { name: 'Undo' })).toBeDisabled();
    await dialog(page).getByRole('button', { name: 'Close preview' }).click();
    const leaving = page.getByRole('alertdialog');
    await expect(leaving).toContainText('Discard your changes?');
    await leaving.getByRole('button', { name: 'Keep editing' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await removeDetails(page, true, false);
    await expect(save(page)).toBeDisabled();

    // On, saved, off again and saved: the details are back, from the photo as it was opened.
    for (let saved = 0; saved < 2; saved++) {
        await removeDetails(page, saved === 1, saved === 0);
        await expect(save(page)).toBeEnabled();
        await save(page).click();
        await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
        await expect(save(page)).toBeDisabled();
    }
    await closeEditor(page);
    const pixels = (bytes: Uint8Array) =>
        sha256(new Uint8Array(vips.Image.newFromBuffer(bytes).writeToMemory() as Uint8Array));
    const source = new Uint8Array(readFileSync(join(EDIT, 'details/camera.jpg')));
    const kept = await download(page, 'camera.jpg');
    const out = read(vips, kept);
    expect(out.image.getString('exif-ifd2-DateTimeOriginal')).toContain('2026:11:30 16:20:05');
    expect(out.image.getString('exif-ifd3-GPSLatitude')).toContain('51');

    // Off each time the editor opens. Nobody else can open the photo, so removing them asks nothing.
    await openEditor(page, 'camera.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await removeDetails(page, false, true);
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    const removed = await download(page, 'camera.jpg');
    for (const field of ['exif-data', 'xmp-data', 'iptc-data'])
        expect(read(vips, removed).has(field)).toBe(false);
    expect(Buffer.from(removed).includes(CANARY)).toBe(false);

    const held = MARKERS.filter((marker) => Buffer.from(source).includes(marker));
    expect(held.length).toBeGreaterThan(12);
    for (const bytes of [kept, removed]) {
        for (const marker of held) expect(Buffer.from(bytes).includes(marker), marker).toBe(false);
        // Only the details changed: not one pixel encoded again.
        expect(pixels(bytes)).toBe(pixels(source));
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
    const waiting = page.waitForRequest('**/api/drive/shares/mine');
    await page.route('**/api/drive/shares/mine', async (route) => {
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
    const answered = page.waitForResponse('**/api/drive/shares/mine');
    held.resolve();
    await answered;
    await page.unroute('**/api/drive/shares/mine');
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
        'A new version would keep the unredacted original in this file’s history, where anyone who can open the file can see it.',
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
        'The unredacted original and its earlier versions are deleted for good.',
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
    // Every delete of an earlier version (held to the saved one, on its own route) held, then refused.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let asked = 0;
    await page.route(/\/api\/drive\/versions\/[0-9a-f-]+\/beneath\/[0-9a-f-]+$/, async (route) => {
        if (route.request().method() !== 'DELETE') return route.continue();
        asked++;
        await held;
        await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'unavailable', message: 'Please try again.' }),
        });
    });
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
        'Saved. An earlier version couldn’t be deleted: delete it from Versions.',
    );
    await expect(stage(page)).toBeVisible();
    await note.getByRole('button', { name: 'OK' }).click();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await expect(stage(page)).toBeVisible();
    await closeEditor(page);
    expect(await earlierVersions(page, 'photo.webp')).toBeGreaterThan(0);
});

test('an animated image is refused before anything could flatten it', async () => {
    await openEditor(page, 'two.webp');
    await expect(dialog(page)).toContainText(
        'This image is animated, so HushOS can’t edit it without losing its frames.',
        { timeout: 60_000 },
    );
    await expect(stage(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await closeEditor(page);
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

test('HEIC opens for editing where the browser decodes it, and is refused in words elsewhere', async ({
    browserName,
}) => {
    await openEditor(page, 'photo.heic');
    if (browserName !== 'webkit') {
        await expect(dialog(page)).toContainText(
            'This browser can’t open HEIC photos. Use Safari, or HushOS on your phone.',
            { timeout: 60_000 },
        );
        await closeEditor(page);
        return;
    }
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'More', exact: true }).click();
    await expect(page.getByRole('menu')).toContainText('Saved as a new JPEG beside the original.');
    await page.keyboard.press('Escape');
    await dialog(page).getByRole('button', { name: 'Rotate right' }).click();
    await save(page).click();
    await expect(status(page)).toContainText('Saved as “photo (2).jpg”', { timeout: 60_000 });
    await closeEditor(page);
    // The HEIC's own details, in the JPEG made from it.
    const made = read(vips, await download(page, 'photo (2).jpg')).image;
    expect(made.getString('exif-ifd0-Make')).toContain('HushCanaryCam');
    expect(made.getString('exif-ifd3-GPSLatitude')).toContain('51');
});

function storage() {
    return new S3Client({
        endpoint: process.env.STORAGE_ENDPOINT || 'http://127.0.0.1:9000',
        region: process.env.STORAGE_REGION || 'us-east-1',
        accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || 'hushos-drive',
        secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
        bucket: process.env.E2E_STORAGE_BUCKET ?? process.env.STORAGE_BUCKET,
    });
}

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    const needle = [...CANARY];
    const found = await page.evaluate(async (needle) => {
        const hits: string[] = [];
        const holds = (data: ArrayBuffer | ArrayBufferView) => {
            const bytes =
                data instanceof ArrayBuffer
                    ? new Uint8Array(data)
                    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
                for (let j = 0; j < needle.length; j++)
                    if (bytes[i + j] !== needle[j]) continue outer;
                return true;
            }
            return false;
        };
        const text = String.fromCharCode(...needle);
        const visit = async (value: unknown, where: string, depth = 0): Promise<void> => {
            if (depth > 8 || value === null || value === undefined) return;
            if (typeof value === 'string') {
                if (value.includes(text)) hits.push(where);
            } else if (value instanceof Blob) {
                if (holds(await value.arrayBuffer())) hits.push(where);
            } else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
                if (holds(value)) hits.push(where);
            } else if (typeof value === 'object')
                for (const inner of Object.values(value as Record<string, unknown>))
                    await visit(inner, where, depth + 1);
        };
        for (const info of await indexedDB.databases()) {
            if (!info.name) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open(info.name!);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            for (const store of db.objectStoreNames) {
                const values = await new Promise<unknown[]>((resolve, reject) => {
                    const request = db.transaction(store).objectStore(store).getAll();
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                for (const value of values) await visit(value, `idb ${info.name}/${store}`);
            }
            db.close();
        }
        for (const name of await caches.keys()) {
            const cache = await caches.open(name);
            for (const request of await cache.keys()) {
                const response = await cache.match(request);
                if (response && holds(await response.arrayBuffer()))
                    hits.push(`cache ${name} ${request.url}`);
            }
        }
        const walk = async (dir: FileSystemDirectoryHandle, path: string) => {
            for await (const [name, handle] of (
                dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }
            ).entries()) {
                if (handle.kind === 'directory')
                    await walk(handle as FileSystemDirectoryHandle, `${path}/${name}`);
                else if (
                    holds(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer())
                )
                    hits.push(`opfs ${path}/${name}`);
            }
        };
        const root = await navigator.storage.getDirectory().catch(() => null);
        if (root) await walk(root, '');
        return hits;
    }, needle);
    expect(found).toEqual([]);

    // Every object of this account's workspace: the photos' and every save's, ciphertext only.
    const database = new SQL(e2eDatabase().url);
    let workspace: string;
    try {
        const id = await row(page, 'photo.jpg').getAttribute('data-node-id');
        const [node] = await database`select workspace_id from drive_nodes where id = ${id}`;
        workspace = node.workspace_id;
    } finally {
        await database.close();
    }
    const client = storage();
    let inspected = 0;
    let startAfter: string | undefined;
    for (;;) {
        const listing = await client.list({
            prefix: `ws/${workspace}/`,
            startAfter,
            maxKeys: 1000,
        });
        const contents = listing.contents ?? [];
        for (const item of contents) {
            const bytes = Buffer.from(await client.file(item.key).bytes());
            expect(bytes.includes(CANARY), item.key).toBe(false);
            inspected++;
        }
        if (!listing.isTruncated || contents.length === 0) break;
        startAfter = contents.at(-1)!.key;
    }
    expect(inspected).toBeGreaterThanOrEqual(5);

    // The browser's own files on disk; downloads are kept apart.
    const hits: string[] = [];
    const scanDisk = (dir: string) => {
        let names: string[] = [];
        try {
            names = readdirSync(dir);
        } catch {
            return;
        }
        for (const name of names) {
            const path = join(dir, name);
            try {
                const info = lstatSync(path);
                if (info.isDirectory()) scanDisk(path);
                else if (info.isFile() && readFileSync(path).includes(CANARY)) hits.push(path);
            } catch {
                // Gone meanwhile (the browser's own temporary files).
            }
        }
    };
    scanDisk(profile!);
    expect(hits).toEqual([]);
});
