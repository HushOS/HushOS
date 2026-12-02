import Vips from 'wasm-vips';
import { expect, test, type Page } from '@playwright/test';
import {
    closeEditor,
    dialog,
    download,
    near,
    openEditor,
    read,
    row,
    save,
    stage,
    status,
} from './editing-image';
import { registerAccount } from './helpers';

/*
 * Choosing a crop's shape (docs/editing-design.md, "As built: a crop's shape"): Shift keeps the box's own
 * while a corner is dragged, before and in the middle of it, and Custom takes a typed one. The saved pixels
 * say which part of the photo was kept.
 */
test.describe.configure({ mode: 'serial' });

let vips: Awaited<ReturnType<typeof Vips>>;
let page: Page;

/* A 640 x 480 image whose every pixel says where it is: red by its column, green by its row. */
function mapped(suffix = '.png') {
    const data = new Uint8Array(640 * 480 * 3);
    for (let y = 0; y < 480; y++)
        for (let x = 0; x < 640; x++)
            data.set(
                [Math.round((x / 639) * 255), Math.round((y / 479) * 255), 90],
                (y * 640 + x) * 3,
            );
    return Buffer.from(
        vips.Image.newFromMemory(data, 640, 480, 3, vips.BandFormat.uchar)
            .copy({ interpretation: 'srgb' })
            .writeToBuffer(suffix),
    );
}

test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    vips = await Vips();
    page = await browser.newPage();
    await registerAccount(page);
    const names = ['shift.png', 'custom.png', 'grid.jpg'];
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles(
            names.map((name) => ({
                name,
                mimeType: name.endsWith('.jpg') ? 'image/jpeg' : 'image/png',
                buffer: mapped(name.slice(-4)),
            })),
        );
    for (const name of names) await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
});

test.afterAll(async () => {
    await page?.close();
});

const button = (name: string) => dialog(page).getByRole('button', { name, exact: true });
/* Where a point of the 640 x 480 picture is on screen. */
async function at(x: number, y: number) {
    const box = (await stage(page).boundingBox())!;
    return [box.x + (box.width * x) / 640, box.y + (box.height * y) / 480] as const;
}
/* The crop box as the editor has it, in the picture's pixels. */
const box = () =>
    page
        .locator('[data-crop-box]')
        .evaluate((rect) =>
            ['x', 'y', 'width', 'height'].map((name) => Number(rect.getAttribute(name))),
        );
const ratioOf = ([, , width = 0, height = 1]: number[]) => width / height;
async function openCrop(name: string) {
    await openEditor(page, name);
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await button('Crop').click();
    await expect.poll(box).toEqual([0, 0, 640, 480]);
}
const corner = (name: string) => page.locator(`[data-crop-handle=${name}]`);
async function hold(name: string) {
    const handle = (await corner(name).boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
}

test('Shift keeps the box’s shape while a corner is dragged: held before it, pressed and let go in the middle', async () => {
    await openCrop('shift.png');
    // Free without it: the corner goes where the pointer does.
    await hold('se');
    await page.mouse.move(...(await at(320, 400)), { steps: 4 });
    await page.mouse.up();
    const free = await box();
    expect(Math.abs(free[2]! - 320) + Math.abs(free[3]! - 400)).toBeLessThan(6);

    // Held before the drag, and through two of them.
    await page.keyboard.down('Shift');
    await hold('se');
    await page.mouse.move(...(await at(200, 200)), { steps: 4 });
    await page.mouse.up();
    const first = await box();
    expect(first[2]).toBeLessThan(300);
    expect(ratioOf(first)).toBeCloseTo(ratioOf(free), 1);
    await hold('se');
    // Far out of the picture: it stops whole at the bottom, its shape kept.
    await page.mouse.move(...(await at(900, 900)), { steps: 4 });
    await page.mouse.up();
    const second = await box();
    expect(second[1]! + second[3]!).toBe(480);
    expect(Math.abs(second[2]! - 480 * ratioOf(free))).toBeLessThanOrEqual(1);
    await page.keyboard.up('Shift');

    // Pressed in the middle of a drag, then let go, the pointer where it is.
    await hold('se');
    await page.mouse.move(...(await at(300, 150)), { steps: 4 });
    const before = await box();
    await page.keyboard.down('Shift');
    await page.mouse.move(...(await at(500, 150)), { steps: 4 });
    const kept = await box();
    expect(ratioOf(kept)).toBeCloseTo(ratioOf(before), 1);
    expect(kept[3]).toBeGreaterThan(before[3]! + 10);
    await page.keyboard.up('Shift');
    await expect.poll(async () => Math.abs((await box())[2]! - 500)).toBeLessThan(6);
    const loose = await box();
    expect(Math.abs(loose[3]! - 150)).toBeLessThan(6);
    // The window losing the keyboard lets go of it too.
    await page.keyboard.down('Shift');
    await page.mouse.move(...(await at(500, 400)), { steps: 4 });
    expect(ratioOf(await box())).toBeCloseTo(ratioOf(loose), 1);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect.poll(async () => Math.abs((await box())[3]! - 400)).toBeLessThan(6);
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await button('Cancel').click();

    // With a ratio Shift changes nothing.
    await button('Crop').click();
    await button('16:9').click();
    await page.keyboard.down('Shift');
    await hold('se');
    await page.mouse.move(...(await at(400, 200)), { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    expect(ratioOf(await box())).toBeCloseTo(16 / 9, 1);
    await page.keyboard.press('Escape');
    await closeEditor(page);
});

test('Custom keeps the box’s own shape until a ratio is typed: 4:5 of a landscape photo, saved as 384 by 480', async () => {
    await openCrop('custom.png');
    const width = dialog(page).getByRole('textbox', { name: 'Width' });
    const height = dialog(page).getByRole('textbox', { name: 'Height' });
    await expect(width).toHaveCount(0);
    await hold('se');
    await page.mouse.move(...(await at(301, 200)), { steps: 4 });
    await page.mouse.up();
    const own = await box();
    await button('Custom').click();
    // Nothing typed: the box and its shape are what they were.
    expect(await box()).toEqual(own);
    await hold('se');
    await page.mouse.move(...(await at(150, 120)), { steps: 4 });
    await page.mouse.up();
    expect(ratioOf(await box())).toBeCloseTo(ratioOf(own), 1);

    await width.fill('4');
    await height.fill('5');
    await expect.poll(box).toEqual([128, 0, 384, 480]);
    // What isn't a number leaves the box, and marks its field alone.
    for (const wrong of ['', '0', '1.234', 'four']) {
        await height.fill(wrong);
        await expect(height).toHaveAttribute('aria-invalid', 'true');
        await expect(width).not.toHaveAttribute('aria-invalid', 'true');
        expect(await box()).toEqual([128, 0, 384, 480]);
    }
    // More than the image has a pixel for.
    await height.fill('10000');
    await expect(width).toHaveAttribute('aria-invalid', 'true');
    expect(await box()).toEqual([128, 0, 384, 480]);
    // A comma as a full stop, and Enter is the field's: the ratio's, not the crop's.
    await width.fill('2,39');
    await height.fill('1');
    await page.keyboard.press('Enter');
    await expect.poll(box).toEqual([0, 106, 640, 268]);
    await button('Swap width and height').focus();
    await page.keyboard.press('Enter');
    await expect(width).toHaveValue('1');
    await expect.poll(box).toEqual([219, 0, 201, 480]);
    await width.fill('4');
    await height.fill('5');
    await expect.poll(box).toEqual([128, 0, 384, 480]);

    await button('Apply').click();
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    const out = read(vips, await download(page, 'custom.png'));
    expect([out.image.width, out.image.height]).toEqual([384, 480]);
    // Its own left and right edges are the photo's columns 128 and 511.
    near(out.pixel(0, 0), [Math.round((128 / 639) * 255), 0, 90], 1);
    near(out.pixel(383, 479), [Math.round((511 / 639) * 255), 255, 90], 1);
});

test('A JPEG’s free box keeps to its blocks, and one that keeps a shape is the shape exactly', async () => {
    await openCrop('grid.jpg');
    await hold('se');
    await page.mouse.move(...(await at(333, 219)), { steps: 4 });
    await page.mouse.up();
    // Blocks of 16: cut there, the JPEG isn't encoded again.
    expect(await box()).toEqual([0, 0, 320, 208]);
    await page.keyboard.down('Shift');
    await hold('se');
    await page.mouse.move(...(await at(250, 162)), { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    const [, , width = 0, height = 0] = await box();
    expect(width % 16).not.toBe(0);
    expect(Math.abs(height - (width * 208) / 320)).toBeLessThanOrEqual(0.5);
    await button('Custom').click();
    await dialog(page).getByRole('textbox', { name: 'Width' }).fill('2.39');
    await dialog(page).getByRole('textbox', { name: 'Height' }).fill('1');
    await expect.poll(box).toEqual([0, 106, 640, 268]);
    // All of it in one row on the smallest phone.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(button('Ratio')).toBeInViewport({ ratio: 1 });
    await expect(button('Apply')).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(size);
    await page.keyboard.press('Escape');
    await closeEditor(page);
});
