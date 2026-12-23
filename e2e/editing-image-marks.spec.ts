import { expect, test, type Locator, type Page } from '@playwright/test';
import Vips from 'wasm-vips';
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
    spot,
    stage,
    status,
} from './editing-image';
import { registerAccount, rightClick } from './helpers';

/*
 * Marks on an image as things that stay (docs/editing-design.md, "As built: marks that stay objects"),
 * against the production build: a text typed where it goes on the picture; a mark picked again after a
 * crop and a turn, moved, turned, recoloured, put over and under the others and taken away, with the
 * pointer and with the keyboard alone; each change one step of Undo; and a redaction moved after a save,
 * which asks again and hides its new place in the file as well. What is saved is downloaded and read
 * back with libvips, in Node.
 */

test.describe.configure({ mode: 'serial' });

const RED = [229, 57, 53];
const WHITE = [255, 255, 255];

let page: Page;
let vips: Awaited<ReturnType<typeof Vips>>;

const mark = (name: string | RegExp) =>
    page.getByRole('group', { name: 'Marks' }).getByRole('button', { name });
const names = () =>
    page
        .locator('[data-mark]')
        .evaluateAll((marks) => marks.map((each) => each.getAttribute('aria-label')));
const tool = (name: string) => dialog(page).getByRole('button', { name, exact: true }).click();
const field = () => page.getByRole('textbox', { name: 'Text', exact: true });

const at = (where: [number, number]) => spot(page, where);
const click = async (where: [number, number], options?: { button: 'right' }) =>
    page.mouse.click(...(await at(where)), options);

/*
 * Keeps the picture as the editor shows it, every pixel, and says how many of its samples are not as they
 * were when it was kept before. Compared in the page: a picture is millions of numbers to hand over.
 */
const changedSince = (first: boolean) =>
    page.evaluate((first) => {
        const canvas = document
            .querySelector('[data-image-stage]')!
            .parentElement!.querySelector('canvas')!;
        const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
        const kept = window as unknown as { shown?: Uint8ClampedArray };
        const before = kept.shown;
        kept.shown = data;
        if (first || !before) return -1;
        if (before.length !== data.length) return Infinity;
        let off = 0;
        for (let i = 0; i < data.length; i++) if (Math.abs(data[i]! - before[i]!) > 40) off++;
        return off;
    }, first);

/* A plain white PNG, 640 x 480, with a darker corner to tell its top left by. */
function blank() {
    const white = vips.Image.black(640, 480, { bands: 3 }).linear([0, 0, 0], WHITE).cast('uchar');
    const corner = vips.Image.black(64, 48, { bands: 3 }).linear([0, 0, 0], [40, 60, 80]);
    return Buffer.from(
        white
            .insert(corner.cast('uchar'), 0, 0)
            .copy({ interpretation: 'srgb' })
            .writeToBuffer('.png'),
    );
}

/* Busy detail, so anything left of it under a redaction would show. */
function busy() {
    const data = new Uint8Array(640 * 480 * 3);
    for (let i = 0; i < data.length; i++) data[i] = (i * 37 + ((i >> 5) % 91) * 13) % 256;
    return Buffer.from(
        vips.Image.newFromMemory(data, 640, 480, 3, vips.BandFormat.uchar)
            .copy({ interpretation: 'srgb' })
            .writeToBuffer('.png'),
    );
}

test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    vips = await Vips();
    page = await browser.newPage();
    await registerAccount(page);
    const files = ['text', 'move', 'look', 'keys', 'order', 'undo', 'long', 'small', 'held'].map(
        (name) => ({
            name: `${name}.png`,
            mimeType: 'image/png',
            buffer: blank(),
        }),
    );
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles([...files, { name: 'busy.png', mimeType: 'image/png', buffer: busy() }]);
    for (const { name } of [...files, { name: 'busy.png' }])
        await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
});

test.afterAll(async () => {
    await page?.close();
});

async function discard() {
    await dialog(page).getByRole('button', { name: 'Close preview' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.locator('[data-slot=dialog-content]')).toHaveCount(0);
}

async function edit(name: string) {
    await openEditor(page, name);
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
}

test('a text is typed where it goes on the picture, kept on Escape, and is in the saved file', async () => {
    await edit('text.png');
    await tool('Text');
    await click([0.3, 0.3]);
    // No dialog: the caret is on the picture.
    await expect(field()).toBeFocused();
    await page.keyboard.type('Meet');
    await page.keyboard.press('Enter');
    await page.keyboard.type('here');
    // Closing now would lose it: the editor counts it as unsaved, and it is in the save as it stands.
    await dialog(page).getByRole('button', { name: 'Close preview' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Keep editing' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect.poll(names).toEqual(['Text, Meet here']);
    // Opened again with a double click, and typed on.
    await page.mouse.dblclick(...(await at([0.32, 0.3])));
    await expect(field()).toHaveValue('Meet\nhere');
    await page.keyboard.type(' now');
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);

    const out = read(vips, await download(page, 'text.png'));
    const data = out.image.extractBand(0, { n: 3 }).writeToMemory() as Uint8Array;
    const ink = (left: number, top: number, right: number, bottom: number) => {
        let count = 0;
        for (let y = top; y < bottom; y++)
            for (let x = left; x < right; x++) {
                const i = (y * 640 + x) * 3;
                if (RED.every((value, band) => Math.abs(data[i + band]! - value) < 24)) count++;
            }
        return count;
    };
    // 27 pixels tall, its first line centred on the press at (192, 144), the second 32 further down.
    expect(ink(188, 128, 300, 160)).toBeGreaterThan(150);
    expect(ink(188, 162, 340, 194)).toBeGreaterThan(200);
    expect(ink(0, 0, 640, 126) + ink(0, 198, 640, 480) + ink(0, 126, 186, 198)).toBe(0);
});

test('a box drawn before a crop and a turn is picked again and moved, and Undo takes the drag back whole', async () => {
    await edit('move.png');
    await tool('Box');
    await drag(page, [0.3, 0.3], [0.5, 0.5]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await tool('Crop');
    await dialog(page).getByRole('button', { name: 'Square' }).click();
    await dialog(page).getByRole('button', { name: 'Apply' }).click();
    await tool('Rotate right');
    // 640 x 480 is now its middle 480 x 480, turned: the box at (192..320, 144..240) is (240..336, 112..240),
    // or a pixel beside it, as the pointer's places were cut to the screen's whole ones (WebKit's are).
    const place = () => mark('Box, red').getAttribute('style');
    const before = await place();
    await drag(page, [240 / 480, 176 / 480], [300 / 480, 236 / 480]);
    await expect(mark('Box, red')).toHaveAttribute('aria-pressed', 'true');
    const after = await place();
    expect(after).not.toBe(before);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(place).toBe(before);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect.poll(place).toBe(after);
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    const out = read(vips, await download(page, 'move.png'));
    expect([out.image.width, out.image.height]).toEqual([480, 480]);
    // Moved 60 right and down, and in the file exactly where the screen has it: its sides there, nothing inside
    // them or where it was.
    const [was, is] = [before, after].map((style) => {
        const [left, top, width, height] = ['left', 'top', 'width', 'height'].map((side) =>
            Math.round((Number(new RegExp(`${side}: ([\\d.]+)%`).exec(style!)![1]) * 480) / 100),
        );
        return { left: left!, top: top!, width: width!, height: height! };
    });
    for (const side of ['left', 'top'] as const)
        expect(Math.abs(is![side] - was![side] - 60)).toBeLessThanOrEqual(2);
    expect([is!.width, is!.height]).toEqual([was!.width, was!.height]);
    const middle = { x: is!.left + is!.width / 2, y: is!.top + is!.height / 2 };
    near(out.pixel(is!.left, Math.round(middle.y)), RED, 4);
    near(out.pixel(Math.round(middle.x), is!.top), RED, 4);
    near(out.pixel(was!.left, is!.top - 10), WHITE, 0);
    near(out.pixel(Math.round(middle.x), Math.round(middle.y)), WHITE, 0);
});

test('a highlight takes any colour, in the file at its 40 per cent', async () => {
    await edit('look.png');
    await tool('Highlighter');
    await drag(page, [0.25, 0.5], [0.75, 0.5]);
    await colour(page, '#7c5cbf');
    await expect.poll(names).toEqual(['Highlight, #7C5CBF']);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(names).toEqual(['Highlight, yellow']);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    const out = read(vips, await download(page, 'look.png'));
    near(
        out.pixel(320, 240),
        [0x7c, 0x5c, 0xbf].map((value) => 0.4 * value + 0.6 * 255),
        3,
    );
    near(out.pixel(320, 280), WHITE, 0);
});

test('a redaction moved after a save asks again, and leaves nothing of its new place', async () => {
    await edit('busy.png');
    await tool('Redact');
    await drag(page, [0.1, 0.1], [0.3, 0.3]);
    // Drawn and taken away before any save: an ordinary edit.
    await page.keyboard.press('Delete');
    await page.keyboard.press('Escape');
    await tool('Flip horizontally');
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await expect(page.getByRole('alertdialog')).toHaveCount(0);

    await tool('Redact');
    await drag(page, [0.1, 0.1], [0.3, 0.3]);
    await save(page).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Save as a new file' }).click();
    await expect(status(page)).toContainText('Saved as “busy (redacted).png”', { timeout: 60_000 });
    // A mark over it and another colour hide nothing more: no question.
    await colour(page, '#0a7c5c');
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    // As many operations as were saved, and one of them elsewhere: the saved version shows what it now hides.
    await drag(page, [0.2, 0.2], [0.6, 0.6]);
    await save(page).click();
    const asked = page.getByRole('alertdialog');
    await expect(asked).toContainText('Save the redacted image');
    await asked.getByRole('button', { name: 'Replace and delete the original' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Replace and delete' }).click();
    await expect(status(page)).toContainText('Saved. Earlier versions deleted.', {
        timeout: 60_000,
    });
    await closeEditor(page);
    expect(await earlierVersions(page, 'busy (redacted).png')).toBe(0);
    const out = read(vips, await download(page, 'busy (redacted).png'));
    const data = out.image.extractBand(0, { n: 3 }).writeToMemory() as Uint8Array;
    // Its new place, half the picture's way on (64 + 256 .. 192 + 256 by 48 + 192 .. 144 + 192): one colour.
    for (let y = 242; y < 334; y++)
        for (let x = 322; x < 446; x++) {
            const i = (y * 640 + x) * 3;
            if (data[i] !== 0x0a || data[i + 1] !== 0x7c || data[i + 2] !== 0x5c)
                throw new Error(`${x},${y} is ${data.slice(i, i + 3).join()}`);
        }
});

test('the keyboard alone picks a mark, moves it, turns it, copies it and takes it away', async () => {
    await edit('keys.png');
    await tool('Box');
    await drag(page, [0.3, 0.3], [0.4, 0.4]);
    await tool('Arrow');
    await drag(page, [0.6, 0.6], [0.8, 0.7]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    // From here on, keys only.
    await mark('Box, red').focus();
    await expect(mark('Box, red')).toHaveAttribute('aria-pressed', 'true');
    const place = () => mark('Box, red').first().getAttribute('style');
    const start = await place();
    await page.keyboard.press('ArrowRight');
    const one = await place();
    expect(one).not.toBe(start);
    await page.keyboard.press('Shift+ArrowDown');
    expect(await place()).not.toBe(one);
    // Next after it, the handle that turns it.
    await page.keyboard.press('Tab');
    const turner = page.getByRole('slider', { name: 'Rotate' });
    await expect(turner).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(turner).toHaveAttribute('aria-valuetext', '1°');
    await page.keyboard.press('Shift+ArrowRight');
    await expect(turner).toHaveAttribute('aria-valuetext', '15°');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('ControlOrMeta+d');
    await expect.poll(names).toEqual(['Box, red', 'Box, red', 'Arrow, red']);
    await page.keyboard.press('Delete');
    await expect.poll(names).toEqual(['Box, red', 'Arrow, red']);
    await page.keyboard.press('Tab');
    await expect(mark('Box, red')).toBeFocused();
    await page.keyboard.press('Delete');
    await expect.poll(names).toEqual(['Arrow, red']);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(names).toEqual(['Box, red', 'Arrow, red']);
    await discard();
});

test('a text goes over and under the others past a turn and a flip, and the picture stays as it was', async () => {
    await edit('order.png');
    await tool('Text');
    await click([0.2, 0.3]);
    await page.keyboard.type('Two');
    await page.keyboard.press('Enter');
    await page.keyboard.type('lines');
    await page.keyboard.press('Escape');
    // Tilted by its handle.
    const handle = (await page.locator('[data-mark-handle=rotate]').boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + 40, handle.y + 20, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByRole('slider', { name: 'Rotate' })).not.toHaveAttribute(
        'aria-valuetext',
        '0°',
    );
    await tool('Rotate right');
    await tool('Flip horizontally');
    await tool('Redact');
    await drag(page, [0.1, 0.8], [0.3, 0.9]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await changedSince(true);
    const order = async (item: string) => {
        await mark(/^Text/).focus();
        await dialog(page).getByRole('button', { name: 'More', exact: true }).click();
        await page.getByRole('menuitem', { name: item }).click();
        await expect(page.getByRole('menu')).toHaveCount(0);
    };
    await order('Bring to front');
    await expect.poll(names).toEqual(['Redaction, black', 'Text, Two lines']);
    // The anti-aliased edge of a letter may fall half a pixel elsewhere; a line or a turn would be thousands.
    expect(await changedSince(false)).toBeLessThan(120);
    // At the front already, and a redaction keeps its place whatever goes past it.
    await dialog(page).getByRole('button', { name: 'More', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Bring to front' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+[');
    await expect.poll(names).toEqual(['Text, Two lines', 'Redaction, black']);
    // Its right-click has the same menu.
    const text = (await mark(/^Text/).boundingBox())!;
    const picture = (await stage(page).boundingBox())!;
    await rightClick(stage(page), {
        position: {
            x: text.x + text.width / 2 - picture.x,
            y: text.y + text.height / 2 - picture.y,
        },
    });
    await expect(page.getByRole('menuitem', { name: 'Duplicate' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect.poll(names).toEqual(['Redaction, black']);
    await discard();
});

test('a size, a colour and a turn are each undone alone, and a key in the middle of a drag loses nothing', async () => {
    await edit('undo.png');
    await tool('Highlighter');
    await drag(page, [0.25, 0.5], [0.75, 0.5]);
    const swatch = () =>
        dialog(page).locator('[data-mark-colour]').first().getAttribute('data-mark-colour');
    const thickness = dialog(page).getByRole('button', { name: 'Thickness', exact: true });
    const size = page.getByRole('slider', { name: 'Thickness' });
    const thick = async () => {
        await thickness.click();
        const value = await size.getAttribute('aria-valuetext');
        await page.keyboard.press('Escape');
        await expect(size).toHaveCount(0);
        return value;
    };
    const usual = await thick();
    await thickness.click();
    for (let press = 0; press < 12; press++) await size.press('ArrowRight');
    await page.keyboard.press('Escape');
    const thicker = await thick();
    expect(thicker).not.toBe(usual);
    await colour(page, 'Red');
    await colour(page, 'Blue');
    expect(await swatch()).toBe('#0071e3');
    // A highlight's turn, by the key alone: the one thing of it that changes.
    const turner = page.getByRole('slider', { name: 'Rotate' });
    await turner.focus();
    await page.keyboard.press('ArrowRight');
    await expect(turner).toHaveAttribute('aria-valuetext', '1°');
    const undo = () => page.keyboard.press('ControlOrMeta+z');
    await undo();
    await expect(turner).toHaveAttribute('aria-valuetext', '0°');
    expect(await swatch()).toBe('#0071e3');
    await undo();
    await expect.poll(swatch).toBe('#e53935');
    await undo();
    await expect.poll(swatch).toBe('#ffd60a');
    expect(await thick()).toBe(thicker);
    await undo();
    await expect.poll(thick).toBe(usual);

    // Undo while the mark is held: the drag so far is taken back, and letting go writes nothing over.
    await page.keyboard.press('Escape');
    const place = () => mark('Highlight, yellow').getAttribute('style');
    const before = await place();
    await page.mouse.move(...(await at([0.5, 0.5])));
    await page.mouse.down();
    await page.mouse.move(...(await at([0.5, 0.7])), { steps: 4 });
    await undo();
    await page.mouse.move(...(await at([0.5, 0.8])), { steps: 2 });
    await page.mouse.up();
    await expect.poll(names).toEqual(['Highlight, yellow']);
    expect(await place()).toBe(before);
    // Undo again while it is held: the mark itself goes, and nothing comes back with the button up.
    await page.mouse.move(...(await at([0.5, 0.5])));
    await page.mouse.down();
    await page.mouse.move(...(await at([0.5, 0.7])), { steps: 4 });
    await undo();
    await undo();
    await page.mouse.up();
    await expect.poll(names).toEqual([]);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect.poll(names).toEqual(['Highlight, yellow']);
    await discard();
});

test('a colour and a size picked while a finger holds the mark keep where it has it, and Undo takes each back alone', async () => {
    await edit('held.png');
    await tool('Box');
    await drag(page, [0.2, 0.2], [0.4, 0.4]);
    const place = () => mark('Box, red').getAttribute('style');
    const before = await place();
    await page.mouse.move(...(await at([0.2, 0.3])));
    await page.mouse.down();
    await page.mouse.move(...(await at([0.5, 0.6])), { steps: 4 });
    // Another finger: the mouse is down on the box throughout.
    const press = (button: Locator) => button.evaluate((element: HTMLElement) => element.click());
    await press(page.getByRole('button', { name: 'Colour', exact: true }));
    await press(page.getByRole('button', { name: 'Blue', exact: true }));
    await page.mouse.up();
    await page.keyboard.press('Escape');
    await expect.poll(names).toEqual(['Box, blue']);
    const moved = await mark('Box, blue').getAttribute('style');
    expect(moved).not.toBe(before);
    await stage(page).press('ControlOrMeta+z');
    await expect.poll(names).toEqual(['Box, red']);
    expect(await place()).toBe(moved);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(place).toBe(before);
    await discard();
});

test('a paste into a label with little room takes what fits, and never the end of what was there', async () => {
    await edit('held.png');
    await tool('Text');
    await page.mouse.click(...(await at([0.1, 0.5])));
    const field = page.getByRole('textbox', { name: 'Text', exact: true });
    const there = `${'x'.repeat(498)}z`;
    await field.fill(there);
    const paste = (text: string) =>
        field.evaluate((element: HTMLTextAreaElement, put) => {
            element.setSelectionRange(0, 0);
            document.execCommand('insertText', false, put);
        }, text);
    const caret = () => field.evaluate((element: HTMLTextAreaElement) => element.selectionStart);
    await paste('0123456789');
    await expect(field).toHaveValue(`0${there}`);
    // After what was taken, where the next letter goes.
    expect(await caret()).toBe(1);
    // Full: nothing more, and the field shows none of it.
    await paste('no');
    await expect(field).toHaveValue(`0${there}`);
    expect(await caret()).toBe(0);
    await page.keyboard.press('Escape');
    await discard();
});

test('a text longer than the picture, turned half round, is in the saved file with its emoji’s own colours', async () => {
    await edit('long.png');
    await tool('Text');
    await click([0.02, 0.5]);
    // Wider than the picture's two sides together, its end far past the right edge.
    await page.keyboard.type('Meet us at the station on Friday '.repeat(5));
    await page.keyboard.insertText('🟩🟩');
    await page.keyboard.press('Escape');
    const turner = page.getByRole('slider', { name: 'Rotate' });
    await turner.focus();
    for (let press = 0; press < 12; press++) await page.keyboard.press('Shift+ArrowRight');
    await expect(turner).toHaveAttribute('aria-valuetext', '180°');
    // About its middle, so its end is now where it began.
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    const out = read(vips, await download(page, 'long.png'));
    const data = out.image.extractBand(0, { n: 3 }).writeToMemory() as Uint8Array;
    const count = (left: number, right: number, like: (pixel: number[]) => boolean) => {
        let found = 0;
        for (let y = 200; y < 280; y++)
            for (let x = left; x < right; x++)
                if (like(Array.from(data.subarray((y * 640 + x) * 3, (y * 640 + x) * 3 + 3))))
                    found++;
        return found;
    };
    const green = ([r = 0, g = 0, b = 0]: number[]) => g > r + 40 && g > b + 40;
    const red = (pixel: number[]) =>
        RED.every((value, band) => Math.abs(pixel[band]! - value) < 24);
    expect(count(0, 100, green)).toBeGreaterThan(200);
    expect(count(100, 640, red)).toBeGreaterThan(1_000);
    expect(count(0, 60, red)).toBe(0);
});

test('the picture on screen shows no more of a redaction than the file has, once made smaller', async () => {
    await edit('small.png');
    await tool('Redact');
    // A narrow one beside a wide one, then a tenth of the size.
    await drag(page, [0.5, 0.2], [0.505, 0.8]);
    await drag(page, [0.2, 0.2], [0.35, 0.8]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await tool('Resize');
    const dialogs = page.getByRole('dialog').last();
    await dialogs.getByLabel('Width').fill('64');
    await dialogs.getByRole('button', { name: 'Resize', exact: true }).click();
    await expect(stage(page)).toHaveAttribute('viewBox', '0 0 64 48');
    // The middle row of the picture as the screen has it, drawn at the file's own size.
    const shown = await stage(page).evaluate((svg) => {
        const canvas = svg.parentElement!.querySelector('canvas')!;
        const { data } = canvas.getContext('2d')!.getImageData(0, 24, canvas.width, 1);
        return Array.from({ length: canvas.width }, (_, x) => data[x * 4]!);
    });
    expect(shown).toHaveLength(64);
    await save(page).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Save as a new file' }).click();
    await expect(status(page)).toContainText('Saved as “small (redacted).png”', {
        timeout: 60_000,
    });
    await closeEditor(page);
    const out = read(vips, await download(page, 'small (redacted).png'));
    expect([out.image.width, out.image.height]).toEqual([64, 48]);
    const saved = Array.from({ length: 64 }, (_, x) => out.pixel(x, 24)[0]!);
    const dark = (row: number[], from: number, to: number) =>
        row.slice(from, to).reduce((sum, value) => sum + (255 - value) / 255, 0);
    // The narrow one covers a part of a column or two, the wide one the columns it did.
    expect(dark(saved, 29, 36)).toBeLessThan(0.9);
    for (const [from, to] of [
        [29, 36],
        [10, 26],
    ] as const)
        expect(
            Math.abs(dark(shown, from, to) - dark(saved, from, to)),
            `${shown.slice(from, to).join()} and ${saved.slice(from, to).join()}`,
        ).toBeLessThan(0.25);
});

test('Undo of a new order leaves the mark that moved selected, and Delete takes that one', async () => {
    await edit('undo.png');
    await tool('Box');
    await drag(page, [0.2, 0.2], [0.4, 0.4]);
    await drag(page, [0.6, 0.6], [0.8, 0.8]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    const boxes = () =>
        page
            .locator('[data-mark]')
            .evaluateAll((all) => all.map((one) => one.getAttribute('style')));
    const [first, second] = await boxes();
    await mark('Box, red').first().focus();
    await page.keyboard.press('ControlOrMeta+]');
    await expect.poll(boxes).toEqual([second, first]);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(boxes).toEqual([first, second]);
    await page.keyboard.press('Delete');
    await expect.poll(boxes).toEqual([second]);
    await discard();
});

test('there is one menu: the mark’s own while one is selected, the editor’s once nothing is, with the turns where the row has no room', async () => {
    await openEditor(page, 'busy.png');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    const size = page.viewportSize()!;
    const more = dialog(page).getByRole('button', { name: 'More', exact: true });
    const item = (name: string) => page.getByRole('menuitem', { name });
    const remove = page.getByRole('menuitemcheckbox', {
        name: 'Remove location and camera details',
    });
    for (const width of [size.width, 375]) {
        await page.setViewportSize({ width, height: size.height });
        await expect(more).toHaveCount(1);
        await more.click();
        await expect(remove).toBeVisible();
        await expect(item('Rotate right')).toHaveCount(width === 375 ? 1 : 0);
        await page.keyboard.press('Escape');
        await expect(remove).toHaveCount(0);

        await dialog(page).getByRole('button', { name: 'Box', exact: true }).click();
        await drag(page, [0.2, 0.2], [0.4, 0.4]);
        await expect(more).toHaveCount(1);
        await more.click();
        await expect(item('Duplicate')).toBeVisible();
        await expect(remove).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(item('Duplicate')).toHaveCount(0);
        // Lets go of the box, then of the tool.
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await dialog(page).getByRole('button', { name: 'Undo', exact: true }).click();
    }
    // Turned from the menu.
    const box = (await stage(page).boundingBox())!;
    await more.click();
    await item('Rotate right').click();
    await expect
        .poll(async () => {
            const now = (await stage(page).boundingBox())!;
            return now.width / now.height;
        })
        .toBeCloseTo(box.height / box.width, 1);
    await dialog(page).getByRole('button', { name: 'Undo', exact: true }).click();
    await page.setViewportSize(size);
    await closeEditor(page);
});

test('a save the server takes no session for asks nothing: tried again under one, and gone to sign-in without', async () => {
    const asked = page.getByRole('alertdialog');
    const mine = '**/api/drive/shares/given';
    await edit('undo.png');
    await tool('Redact');
    await drag(page, [0.1, 0.1], [0.4, 0.4]);
    // One lookup refused, for a session this tab no longer has: it has another by now, so it stays.
    await page.route(mine, (route) =>
        route.fulfill({ status: 401, json: { message: 'Sign in again.' } }),
    );
    await save(page).click();
    await expect(dialog(page)).toContainText('Sign in again.');
    await expect(asked).toHaveCount(0);
    await page.unroute(mine);
    await save(page).click();
    await expect(asked).toContainText('Save the redacted image');
    await asked.getByRole('button', { name: 'Cancel' }).click();
    await expect(asked).toHaveCount(0);

    // Every question asked from here on, however briefly it is up.
    await page.evaluate(() => {
        const seen = ((window as unknown as { asked: string[] }).asked = [] as string[]);
        new MutationObserver(() => {
            const text = document.querySelector('[role=alertdialog]')?.textContent;
            if (text) seen.push(text);
        }).observe(document.body, { childList: true, subtree: true });
    });
    await page.context().clearCookies();
    await save(page).click();
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
    expect(await page.evaluate(() => (window as unknown as { asked: string[] }).asked)).toEqual([]);
});
