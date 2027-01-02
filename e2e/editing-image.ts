import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
    expect,
    test,
    type BrowserContext,
    type LaunchOptions,
    type Page,
    type PlaywrightWorkerArgs,
} from '@playwright/test';
import Vips from 'wasm-vips';
import { grip, newPersistentContext, registerAccount } from './helpers';
import { noPlaintext as searchForPlaintext, workspaceOf } from './plaintext';

/*
 * What the image editor's specs share (editing-images.spec.ts and the editing-image-*.spec.ts): the editor
 * opened on a file of the drive, gestures at fractions of the picture, a mark's colour, the details' checkbox,
 * and a saved file downloaded and read back with libvips. And for the specs whose photos' own text must never
 * leave the device in the clear, an account of their own in a browser whose files on disk can be searched.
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

/*
 * Where on the page fractions of the picture's width and height are, cut to a whole pixel: what Playwright's
 * WebKit does with any pointer's place, so every browser gets the same one. A place in the picture is up to a
 * screen pixel off for it, and its left and top edges are a part of one outside it.
 */
export async function spot(p: Page, [x, y]: readonly [number, number]) {
    const box = (await stage(p).boundingBox())!;
    return [Math.floor(box.x + box.width * x), Math.floor(box.y + box.height * y)] as const;
}

/* A drag across the picture, from and to fractions of its width and height. */
export async function drag(p: Page, from: [number, number], to: [number, number]) {
    const ends = [await spot(p, from), await spot(p, to)] as const;
    await p.mouse.move(...ends[0]);
    await p.mouse.down();
    await p.mouse.move(...ends[1], { steps: 8 });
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

export const remove = (p: Page) =>
    p.getByRole('menuitemcheckbox', { name: 'Remove location and camera details' });

/* Remove location and camera details, in the editor's overflow: turned to `on`, or left as it is. */
export async function removeDetails(p: Page, was: boolean, on = was) {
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

export const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');

/* The text photos carry in their metadata, which nothing may hold but the files the person downloads. */
export const CANARY = Buffer.from('HushCanaryCam');

export type ImageDrive = {
    page: Page;
    vips: Awaited<ReturnType<typeof Vips>>;
    /* Every path the page asked for, from before the sign-up: the post-unlock preload's included. */
    fetched: string[];
    workspace: string;
    /* How many files it was made with: at least as many objects are in the store. */
    files: number;
    /* The browser's own files on disk. */
    profile: string;
    close(): Promise<void>;
};

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-editing-images-'))
        return;
    rmSync(dir, { recursive: true, force: true });
}

/* For a `beforeAll`: an account of its own, signed up in a browser of its own, with `files` in its drive. */
export async function imageDrive(
    {
        playwright,
        browserName,
        launchOptions,
    }: Pick<PlaywrightWorkerArgs, 'playwright'> & {
        browserName: 'chromium' | 'firefox' | 'webkit';
        launchOptions: LaunchOptions;
    },
    files: string[],
): Promise<ImageDrive> {
    test.setTimeout(240_000);
    const vips = await Vips();
    const profile = mkdtempSync(join(tmpdir(), 'hushos-editing-images-profile-'));
    const downloads = mkdtempSync(join(tmpdir(), 'hushos-editing-images-downloads-'));
    const fetched: string[] = [];
    let context: BrowserContext | undefined;
    const close = async () => {
        await context?.close();
        removeMade(profile);
        removeMade(downloads);
    };
    try {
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
        const page = context.pages()[0] ?? (await context.newPage());
        page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
        await registerAccount(page);
        await page.locator('input[type=file]').first().setInputFiles(files);
        for (const path of files)
            await expect(row(page, basename(path))).toBeVisible({ timeout: 120_000 });
        await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
        await page.getByRole('button', { name: 'Clear finished' }).click();
        const workspace = await workspaceOf(page, basename(files[0]!));
        return { page, vips, fetched, workspace, files: files.length, profile, close };
    } catch (error) {
        await close();
        throw error;
    }
}

/* After what a spec did in its drive, whose photos carry the canary: it is nowhere it may not be (plaintext.ts). */
export const noPlaintext = ({ page, workspace, profile, files }: ImageDrive) =>
    searchForPlaintext({ page, workspace, profile, canaries: [CANARY], objects: files });
