import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { appModule, sha256 } from './helpers';
import { earlierVersions, slowListings } from './editing';
import {
    CANARY,
    closeEditor,
    colour,
    dialog,
    download,
    drag,
    imageDrive,
    near,
    noPlaintext,
    openEditor,
    read,
    removeDetails,
    row,
    save,
    stage,
    status,
    type ImageDrive,
} from './editing-image';

/*
 * The image editor (docs/editing-design.md, section 2; editing milestone 3), against the production
 * build: the editor's chunk and libvips's WebAssembly come with the first image Edit and not
 * before; a sideways phone photo turned and marked saves as a new version, upright, its colour
 * profile and its location and camera details kept; a crop alone of a JPEG keeps its pixels exactly;
 * Remove location and camera details is off until ticked and a change to save of its own; no save, with
 * it or without, holds a picture of the photo before the edit that a camera hid in it; an animated image
 * is refused, and HEIC in words where the browser can't decode it. Then the plaintext checks: the photo's
 * canary is in no stored object, IndexedDB, Cache Storage, private file system or the browser's profile on
 * disk. Outputs are read back with the same libvips, in Node. Who can open a photo is asked about in
 * editing-image-sharing.spec.ts, redactions are in editing-image-redactions.spec.ts, and motion photos in
 * editing-image-motion.spec.ts.
 */

test.describe.configure({ mode: 'serial' });

const EDIT = join(__dirname, 'fixtures/images/edit');
const CONVERT = join(__dirname, 'fixtures/images/convert');
/* A text in every picture camera.jpg hides of itself, and in every place a leftover could come from. */
const MARKERS = Object.values(
    (
        JSON.parse(readFileSync(join(EDIT, 'details/details.json'), 'utf8')) as {
            markers: Record<string, string>;
        }
    ).markers,
);
const WORKER_POLICY =
    "default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'; base-uri 'none'; form-action 'none'";

let drive: ImageDrive | undefined;
let page: Page;
let vips: ImageDrive['vips'];

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    drive = await imageDrive({ playwright, browserName, launchOptions }, [
        join(EDIT, 'photo.jpg'),
        join(EDIT, 'photo.heic'),
        join(CONVERT, 'quadrants.jpg'),
        join(EDIT, 'animated/two.webp'),
        join(EDIT, 'details/camera.jpg'),
    ]);
    ({ page, vips } = drive);
});

test.afterAll(async () => {
    await drive?.close();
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
    expect(drive!.fetched.filter((path) => appModule('image-editor').test(path))).toEqual([]);
    expect(drive!.fetched.filter((path) => /\/assets\/vips-[\w-]+\.wasm$/.test(path))).toEqual([]);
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
    expect(drive!.fetched.filter((path) => appModule('image-editor').test(path)).length).toBe(1);
    expect(drive!.fetched.filter((path) => /\/assets\/vips-[\w-]+\.wasm$/.test(path)).length).toBe(
        1,
    );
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
    // However late the list is after the save, the download is of what was saved: the version before
    // it still says where the photo was taken.
    const restore = await slowListings(page, 3_000);
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    const removed = await download(page, 'camera.jpg');
    await restore();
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

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    await noPlaintext(drive!);
});
