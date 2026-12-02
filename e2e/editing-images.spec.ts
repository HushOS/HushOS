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
    newPersistentContext,
    registerAccount,
    sha256,
} from './helpers';
import { earlierVersions } from './editing';

/*
 * The image editor (docs/editing-design.md, section 2; editing milestone 3), against the production
 * build: the editor's chunk and libvips's WebAssembly come with the first image Edit and not
 * before; a sideways phone photo turned and marked saves as a new version, upright, its colour
 * profile kept and its location and camera details gone; a crop alone of a JPEG keeps its pixels
 * exactly; a redaction saves a new file by default and leaves the original as it was; Replace and
 * delete the original asks first and then leaves no earlier version; HEIC is refused in words where
 * the browser can't decode it. Then the plaintext checks: the photo's canary is in no stored object,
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
];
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
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]').first();
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const stage = (p: Page) => p.locator('[data-image-stage]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-editing-images-'))
        return;
    rmSync(dir, { recursive: true, force: true });
}

async function openEditor(p: Page, name: string) {
    await row(p, name).getByRole('link', { name, exact: true }).click();
    await dialog(p).getByRole('button', { name: 'Edit', exact: true }).click();
}

async function closeEditor(p: Page) {
    await dialog(p).getByRole('button', { name: 'Close preview' }).click();
    await expect(p.locator('[data-slot=dialog-content]')).toHaveCount(0);
}

/* A drag across the picture, from and to fractions of its width and height. */
async function drag(p: Page, from: [number, number], to: [number, number]) {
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

const save = (p: Page) => p.getByRole('button', { name: 'Save', exact: true });
const status = (p: Page) => dialog(p).locator('header');

async function download(p: Page, name: string) {
    await p.keyboard.press('Escape');
    await row(p, name).locator('button').first().click(grip);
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
        has: (name: string) => image.getTypeof(name) !== 0,
        profile: () =>
            image.getTypeof('icc-profile-data')
                ? Buffer.from(image.getBlob('icc-profile-data'))
                : null,
    };
}

function near(actual: number[], expected: number[], tolerance = 30) {
    actual.forEach((value, i) =>
        expect(
            Math.abs(value - expected[i]!),
            `${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`,
        ).toBeLessThanOrEqual(tolerance),
    );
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
    await expect(dialog(page)).toContainText(
        'Location and camera details are removed when you save.',
    );
    await closeEditor(page);
});

test('a sideways phone photo turned and marked saves as a new version: upright, its profile kept, its location gone', async () => {
    await openEditor(page, 'quadrants.jpg');
    await expect(stage(page)).toBeVisible({ timeout: 60_000 });
    await dialog(page).getByRole('button', { name: 'Rotate right' }).click();
    await dialog(page).getByRole('button', { name: 'Box', exact: true }).click();
    await dialog(page).getByRole('button', { name: 'Blue' }).click();
    await drag(page, [0.3, 0.3], [0.7, 0.7]);
    await save(page).click();
    await expect(status(page)).toContainText('Saved', { timeout: 60_000 });
    await closeEditor(page);
    expect(await earlierVersions(page, 'quadrants.jpg')).toBe(1);

    const out = read(await download(page, 'quadrants.jpg'));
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
    for (const field of ['exif-data', 'xmp-data', 'iptc-data']) expect(out.has(field)).toBe(false);
    const source = read(new Uint8Array(readFileSync(join(CONVERT, 'quadrants.jpg'))));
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
    expect(Buffer.from(bytes).includes(CANARY)).toBe(false);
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
        read(bytes)
            .profile()
            ?.equals(read(new Uint8Array(readFileSync(join(EDIT, 'photo.jpg')))).profile()!),
    ).toBe(true);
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
    const out = read(await download(page, 'grid (redacted).png'));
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
    await dialog(page).getByRole('button', { name: 'White' }).click();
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
    const out = read(await download(page, 'grid.png'));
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
    await expect(dialog(page)).toContainText('Saved as a new JPEG beside the original.');
    await dialog(page).getByRole('button', { name: 'Rotate right' }).click();
    await save(page).click();
    await expect(status(page)).toContainText('Saved as “photo (2).jpg”', { timeout: 60_000 });
    await closeEditor(page);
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
