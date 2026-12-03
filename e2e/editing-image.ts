import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { S3Client, SQL } from 'bun';
import {
    expect,
    test,
    type BrowserContext,
    type LaunchOptions,
    type Page,
    type PlaywrightWorkerArgs,
} from '@playwright/test';
import Vips from 'wasm-vips';
import { e2eDatabase, grip, newPersistentContext, registerAccount } from './helpers';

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
        const database = new SQL(e2eDatabase().url);
        try {
            const id = await row(page, basename(files[0]!)).getAttribute('data-node-id');
            const [node] = await database`select workspace_id from drive_nodes where id = ${id}`;
            const { workspace_id: workspace } = node;
            return { page, vips, fetched, workspace, files: files.length, profile, close };
        } finally {
            await database.close();
        }
    } catch (error) {
        await close();
        throw error;
    }
}

function storage() {
    return new S3Client({
        endpoint: process.env.STORAGE_ENDPOINT || 'http://127.0.0.1:9000',
        region: process.env.STORAGE_REGION || 'us-east-1',
        accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || 'hushos-drive',
        secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
        bucket: process.env.E2E_STORAGE_BUCKET ?? process.env.STORAGE_BUCKET,
    });
}

/*
 * After what a spec did in its drive, whose photos carry the canary: it is in no stored object of that drive,
 * and in no IndexedDB, Cache Storage, private file system or file of the browser's.
 */
export async function noPlaintext(drive: ImageDrive) {
    const { page, workspace, files, profile } = drive;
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
    expect(inspected).toBeGreaterThanOrEqual(files);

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
    scanDisk(profile);
    expect(hits).toEqual([]);
}
