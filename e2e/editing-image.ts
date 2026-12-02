import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import type Vips from 'wasm-vips';
import { grip } from './helpers';

/*
 * What the image editor's specs share (editing-images.spec.ts, editing-image-marks.spec.ts): the editor
 * opened on a file of the drive, gestures at fractions of the picture, a mark's colour, and a saved file
 * downloaded and read back with libvips.
 */

export const dialog = (p: Page) => p.locator('[data-slot=dialog-content]').first();
export const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
export const stage = (p: Page) => p.locator('[data-image-stage]');
export async function openEditor(p: Page, name: string) {
    await row(p, name).getByRole('link', { name, exact: true }).click();
    await dialog(p).getByRole('button', { name: 'Edit', exact: true }).click();
}

export async function closeEditor(p: Page) {
    await dialog(p).getByRole('button', { name: 'Close preview' }).click();
    await expect(p.locator('[data-slot=dialog-content]')).toHaveCount(0);
}

/* A drag across the picture, from and to fractions of its width and height. */
export async function drag(p: Page, from: [number, number], to: [number, number]) {
    const box = (await stage(p).boundingBox())!;
    const at = ([x, y]: [number, number]) =>
        [box.x + box.width * x, box.y + box.height * y] as const;
    await p.mouse.move(...at(from));
    await p.mouse.down();
    for (let step = 1; step <= 8; step++) {
        const x = from[0] + ((to[0] - from[0]) * step) / 8;
        const y = from[1] + ((to[1] - from[1]) * step) / 8;
        await p.mouse.move(...at([x, y]));
    }
    await p.mouse.up();
}

export const save = (p: Page) => p.getByRole('button', { name: 'Save', exact: true });
export const status = (p: Page) => dialog(p).locator('header');

export async function download(p: Page, name: string) {
    await p.keyboard.press('Escape');
    await row(p, name).locator('button').first().click(grip);
    const [file] = await Promise.all([
        p.waitForEvent('download'),
        p.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    expect(file.suggestedFilename()).toBe(name);
    return new Uint8Array(readFileSync((await file.path())!));
}

export function read(vips: Awaited<ReturnType<typeof Vips>>, bytes: Uint8Array) {
    const image = vips.Image.newFromBuffer(bytes);
    return {
        image,
        format: image.getString('vips-loader'),
        pixel: (x: number, y: number) => image.getpoint(x, y).slice(0, 3),
        has: (name: string) => image.getTypeof(name) !== 0,
        profile: () =>
            image.getTypeof('icc-profile-data')
                ? Buffer.from(image.getBlob('icc-profile-data'))
                : null,
    };
}

export function near(actual: number[], expected: number[], tolerance = 30) {
    actual.forEach((value, i) =>
        expect(
            Math.abs(value - expected[i]!),
            `${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`,
        ).toBeLessThanOrEqual(tolerance),
    );
}

/* The colour of the selected mark, or of the next one: an offered one by its name, or any other by its hex. */
export async function colour(p: Page, value: string) {
    await p.getByRole('button', { name: 'Colour', exact: true }).click();
    if (value.startsWith('#')) {
        await p.getByRole('textbox', { name: 'Hex colour' }).fill(value);
        await p.keyboard.press('Enter');
    } else await p.getByRole('button', { name: value, exact: true }).click();
    await p.keyboard.press('Escape');
    await expect(p.getByRole('textbox', { name: 'Hex colour' })).toHaveCount(0);
}
