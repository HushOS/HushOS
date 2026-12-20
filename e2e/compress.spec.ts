import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { S3Client, SQL } from 'bun';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { CANARY as CANARY_TEXT } from './fixtures/archives/make';
import {
    e2eDatabase,
    grip,
    holdFirstLanded,
    newPersistentContext,
    registerAccount,
    rightClick,
} from './helpers';

/*
 * Compress (docs/file-tools-design.md, section 7 (f)): a folder of mixed files (a text file, a JPEG,
 * a 300 MiB film, incompressible text, an empty file, an empty folder, a Unicode folder name) becomes
 * one zip in Drive, made in a tools worker that names no source and streamed into its upload (past
 * what is held whole), which Python's zipfile and `unzip -t` read back byte for byte, the JPEG and
 * film stored and the text deflated, empty folders included. A name taken takes the next number;
 * several items are named after their folder. A cancel half-way leaves no file and no open upload.
 * Then the plaintext checks, after the cancelled run too: the canary in every file is in no stored
 * object, IndexedDB, Cache Storage, the private file system or the browser's profile on disk.
 */

test.describe.configure({ mode: 'serial' });

const CANARY = Buffer.from(CANARY_TEXT);
const MiB = 1024 * 1024;

let page: Page;
let context: BrowserContext | undefined;
let profile: string | undefined;
let downloads: string | undefined;
let inputs: string | undefined;
let workspace: string;
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-compress-')) return;
    rmSync(dir, { recursive: true, force: true });
}

/* make.ts's xorshift: bytes that look like nothing and don't deflate. */
function noise(seed: number, length: number) {
    let x = seed || 1;
    const out = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        out[i] = x & 0xff;
    }
    return out;
}

/* The files, each holding the canary: name, folder under Mixed ('' for Mixed itself), bytes. */
function files() {
    const block = noise(77, 4096);
    const film = Buffer.alloc(300 * MiB);
    for (let n = 0; n < 300; n++) {
        for (let at = 0; at < MiB; at += block.length) block.copy(film, n * MiB + at);
        CANARY.copy(film, n * MiB);
        film.writeUInt32BE(n, n * MiB + CANARY.length);
    }
    return [
        {
            folder: '',
            name: 'notes.txt',
            bytes: Buffer.from(`${CANARY_TEXT} a line said again\n`.repeat(5_000)),
        },
        // Would deflate well, but a JPEG by its name: stored.
        {
            folder: '',
            name: 'photo.jpg',
            bytes: Buffer.concat([CANARY, Buffer.alloc(80_000, 0x61)]),
        },
        { folder: '', name: 'film.mov', bytes: film },
        {
            folder: 'Ünïcode ✓',
            name: 'noise.txt',
            bytes: Buffer.concat([CANARY, noise(9, 60_000)]),
        },
        { folder: 'Ünïcode ✓', name: 'zero.md', bytes: Buffer.alloc(0) },
    ];
}

/* Makes a folder (a path like a/b) in the folder `p` shows, through the New folder dialog. */
async function makeFolder(p: Page, path: string) {
    await p.keyboard.press('Escape');
    await p.keyboard.press('Shift+N');
    await p.getByPlaceholder('Reports/2026').fill(path);
    await p.keyboard.press('Enter');
    await expect(p.getByRole('dialog')).toHaveCount(0);
}

async function into(p: Page, name: string) {
    await row(p, name).getByRole('link', { name, exact: true }).click();
    await expect(p.getByRole('heading', { level: 1 })).toContainText(name);
}

/* Compress from the row's own menu, the transfers panel's finished rows cleared first. */
async function openCompress(p: Page, name: string) {
    const clear = p.getByRole('button', { name: 'Clear finished' });
    if (await clear.isVisible()) await clear.click();
    // Nothing else selected: the menu then acts on this row alone. Not while the menu that opened the
    // last dialog still fades: it takes the focus back as that dialog closes, and the Escape with it.
    await expect(p.locator('[role=menu]')).toHaveCount(0);
    await p.keyboard.press('Escape');
    await rightClick(row(p, name), grip);
    await p.getByRole('menuitem', { name: 'Compress' }).click();
    await expect(dialog(p).getByRole('heading', { name: `Compress “${name}”` })).toBeVisible();
}

/* What Python's zipfile reads of a zip (each entry's method and SHA-256), and `unzip -t`'s word. */
function readZip(path: string) {
    const script = [
        'import hashlib, json, sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as z:',
        '    assert z.testzip() is None',
        '    print(json.dumps({i.filename: [i.compress_type, hashlib.sha256(z.read(i)).hexdigest()] for i in z.infolist()}))',
    ].join('\n');
    const run = spawnSync('python3', ['-I', '-c', script, path], {
        encoding: 'utf8',
        maxBuffer: 16 * MiB,
    });
    if (run.status !== 0) throw new Error(run.stderr);
    const unzip = spawnSync('unzip', ['-t', path], { encoding: 'utf8', maxBuffer: 16 * MiB });
    return {
        entries: JSON.parse(run.stdout) as Record<string, [number, string]>,
        unzip: unzip.error ? null : { status: unzip.status, out: unzip.stdout },
    };
}

/* Items in the account's Drive that are still there: reached from its top through folders not deleted for good. */
async function liveNodes() {
    const database = new SQL(e2eDatabase().url);
    try {
        const [count] = await database`
            with recursive live as (
                select id from drive_nodes
                where workspace_id = ${workspace} and parent_id is null
                    and purged_at is null and removed_at is null
                union all
                select n.id from drive_nodes n join live on n.parent_id = live.id
                where n.purged_at is null and n.removed_at is null and n.trashed_at is null
            )
            select count(*)::int as n from live`;
        return count.n as number;
    } finally {
        await database.close();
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

/* Each file's folder, name and SHA-256, its bytes on disk only (written once the run starts). */
let made: { folder: string; name: string; sha256: string }[] = [];

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(600_000);
    profile = mkdtempSync(join(tmpdir(), 'hushos-compress-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-compress-downloads-'));
    inputs = mkdtempSync(join(tmpdir(), 'hushos-compress-inputs-'));
    made = files().map((file) => {
        mkdirSync(join(inputs!, file.folder), { recursive: true });
        writeFileSync(join(inputs!, file.folder, file.name), file.bytes);
        return { folder: file.folder, name: file.name, sha256: sha(file.bytes) };
    });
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
    await makeFolder(page, 'Mixed/empty');
    await expect(row(page, 'Mixed')).toBeVisible({ timeout: 30_000 });
    await into(page, 'Mixed');
    await expect(row(page, 'empty')).toBeVisible({ timeout: 30_000 });
    await makeFolder(page, 'Ünïcode ✓');
    await expect(row(page, 'Ünïcode ✓')).toBeVisible({ timeout: 30_000 });
    const upload = async (names: { folder: string; name: string }[]) => {
        await page
            .locator('input[type=file]')
            .first()
            .setInputFiles(names.map((file) => join(inputs!, file.folder, file.name)));
        for (const file of names)
            await expect(row(page, file.name)).toBeVisible({ timeout: 300_000 });
        await expect(transfers(page)).toContainText(/uploaded/, { timeout: 300_000 });
        await expect(transfers(page)).not.toContainText(/Uploading/, { timeout: 300_000 });
        await page.getByRole('button', { name: 'Clear finished' }).click();
    };
    await upload(made.filter((file) => file.folder === ''));
    await into(page, 'Ünïcode ✓');
    await upload(made.filter((file) => file.folder !== ''));
    await page.goto('/app/drive');
    await expect(row(page, 'Mixed')).toBeVisible({ timeout: 60_000 });
    const id = await row(page, 'Mixed').getAttribute('data-node-id');
    const database = new SQL(e2eDatabase().url);
    try {
        const [node] = await database`select workspace_id from drive_nodes where id = ${id}`;
        workspace = node.workspace_id;
    } finally {
        await database.close();
    }
});

test.afterAll(async () => {
    await context?.close();
    removeMade(profile);
    removeMade(downloads);
    removeMade(inputs);
});

test('a folder of mixed files becomes a zip in Drive that a standard unzip reads back byte for byte', async () => {
    test.setTimeout(900_000);
    // The engine is a tools worker: built, `/assets/compress.tool-worker-<hash>.js`; served from source
    // by the dev server, `compress.tool-worker.ts`. Only a build carries the policy that names no source.
    const script = page.waitForResponse((response) =>
        /\/compress\.tool-worker(-[\w-]+\.js|\.ts)$/.test(new URL(response.url()).pathname),
    );
    await openCompress(page, 'Mixed');
    const form = dialog(page);
    await expect(form.getByLabel('Name')).toHaveValue('Mixed.zip', { timeout: 30_000 });
    await expect(form).toContainText('5 files, 3 folders');
    // Past 256 MB of files: the card asks first.
    await expect(form).toContainText('Compressing them takes a while.');
    await form.getByRole('button', { name: 'Continue' }).click();
    await expect(form).toHaveCount(0);
    const served = await script;
    if (new URL(served.url()).pathname.startsWith('/assets/'))
        expect(served.headers()['content-security-policy']).toBe(
            "default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'; base-uri 'none'; form-action 'none'",
        );
    await expect(transfers(page)).toContainText('Compressing Mixed.zip');
    await expect(transfers(page)).toContainText('Saved in My files', { timeout: 600_000 });
    // One row for the run: its upload is under it, never a row of its own.
    await expect(transfers(page).locator('li')).toHaveCount(1);
    await expect(row(page, 'Mixed.zip')).toBeVisible({ timeout: 30_000 });

    await page.keyboard.press('Escape');
    await row(page, 'Mixed.zip').locator('button').first().click(grip);
    const [file] = await Promise.all([
        page.waitForEvent('download', { timeout: 120_000 }),
        page.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    const path = (await file.path())!;
    const read = readZip(path);
    if (read.unzip) expect(read.unzip.status, read.unzip.out).toBe(0);
    const want: Record<string, [number, string]> = {
        'Mixed/': [0, sha(Buffer.alloc(0))],
        'Mixed/empty/': [0, sha(Buffer.alloc(0))],
        'Mixed/Ünïcode ✓/': [0, sha(Buffer.alloc(0))],
    };
    for (const each of made) {
        const at = each.folder ? `Mixed/${each.folder}/${each.name}` : `Mixed/${each.name}`;
        // The text deflated; the JPEG and film stored by name; noise and the empty file stored as no smaller.
        want[at] = [each.name === 'notes.txt' ? 8 : 0, each.sha256];
    }
    expect(read.entries).toEqual(want);
});

test('a name taken takes the next number, and several items are named after their folder', async () => {
    await openCompress(page, 'Mixed');
    await expect(dialog(page).getByLabel('Name')).toHaveValue('Mixed (2).zip', { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await row(page, 'Mixed').locator('button').first().click(grip);
    await row(page, 'Mixed.zip')
        .locator('button')
        .first()
        .click({ ...grip, modifiers: ['ControlOrMeta'] });
    await rightClick(row(page, 'Mixed.zip'), grip);
    await page.getByRole('menuitem', { name: 'Compress' }).click();
    await expect(dialog(page).getByRole('heading', { name: 'Compress 2 items' })).toBeVisible();
    // At the top of the Drive: "HushOS files.zip", as a download of the selection is named.
    await expect(dialog(page).getByLabel('Name')).toHaveValue('HushOS files.zip', {
        timeout: 30_000,
    });
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
});

test('a cancel half-way leaves no file and no open upload', async () => {
    test.setTimeout(600_000);
    const before = await liveNodes();
    const held: Route[] = [];
    await page.route(
        (url) => /^https?:\/\/(127\.0\.0\.1|localhost):9000\//.test(url.href),
        (route) => (route.request().method() === 'PUT' ? void held.push(route) : route.continue()),
    );
    await openCompress(page, 'Mixed');
    await expect(dialog(page).getByLabel('Name')).toHaveValue('Mixed (2).zip', { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    // Measured, its upload begun, its first parts on their way.
    await expect.poll(() => held.length, { timeout: 300_000 }).toBeGreaterThan(0);
    await transfers(page).getByRole('button', { name: 'Cancel Compressing Mixed (2).zip' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Stop compressing?');
    await expect(page.getByRole('alertdialog')).toContainText('The zip won’t be saved.');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    for (const route of held) await route.continue().catch(() => {});
    await expect(transfers(page)).toContainText(/Cancelled\. Nothing was saved\./, {
        timeout: 120_000,
    });
    await expect.poll(liveNodes, { timeout: 60_000 }).toBe(before);
    const database = new SQL(e2eDatabase().url);
    try {
        const open = await database`
            select count(*)::int as n from drive_uploads
            where workspace_id = ${workspace} and status in ('open', 'completing')`;
        expect(open[0].n).toBe(0);
        const [room] = await database`
            select reserved_bytes::text as reserved from workspace_storage where workspace_id = ${workspace}`;
        expect(room.reserved).toBe('0');
    } finally {
        await database.close();
    }
    await page.reload();
    await expect(row(page, 'Mixed.zip')).toBeVisible({ timeout: 60_000 });
    await expect(row(page, 'Mixed (2).zip')).toHaveCount(0);
});

test('a cancel as the zip landed leaves nothing, not in the Trash either', async () => {
    test.setTimeout(600_000);
    const run = await holdFirstLanded(page);
    await openCompress(page, 'Mixed');
    await expect(dialog(page).getByLabel('Name')).toHaveValue('Mixed (2).zip', { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await run.cancel('Compressing Mixed (2).zip');
});

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    const needle = [...CANARY];
    const scan = () =>
        page.evaluate(async (bytes) => {
            const hits: string[] = [];
            const holds = (data: ArrayBuffer | ArrayBufferView) => {
                const view =
                    data instanceof ArrayBuffer
                        ? new Uint8Array(data)
                        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                outer: for (let i = 0; i + bytes.length <= view.length; i++) {
                    for (let j = 0; j < bytes.length; j++)
                        if (view[i + j] !== bytes[j]) continue outer;
                    return true;
                }
                return false;
            };
            const text = String.fromCharCode(...bytes);
            const visit = async (value: unknown, where: string, depth = 0): Promise<void> => {
                if (depth > 8 || value === null || value === undefined) return;
                if (typeof value === 'string') {
                    if (value.includes(text)) hits.push(where);
                } else if (value instanceof Blob) {
                    if (holds(await value.arrayBuffer())) hits.push(where);
                } else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
                    if (holds(value)) hits.push(where);
                } else if (typeof value === 'object') {
                    for (const item of Object.values(value)) await visit(item, where, depth + 1);
                }
            };
            for (const info of await indexedDB.databases()) {
                if (!info.name) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(info.name!);
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                for (const store of Array.from(db.objectStoreNames)) {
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
                        holds(
                            await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer(),
                        )
                    )
                        hits.push(`opfs ${path}/${name}`);
                }
            };
            const root = await navigator.storage.getDirectory().catch(() => null);
            if (root) await walk(root, '');
            return hits;
        }, needle);
    expect(await scan()).toEqual([]);

    // Every object of the account's workspace (the files and the zip): ciphertext only.
    const database = new SQL(e2eDatabase().url);
    let keys: string[];
    try {
        const objects = await database`
            select o.object_key from drive_nodes n
            join file_versions v on v.node_id = n.id
            join drive_objects o on o.id = v.object_id
            where n.workspace_id = ${workspace}`;
        keys = objects.map((object: { object_key: string }) => object.object_key);
        expect(keys.length).toBeGreaterThanOrEqual(made.length + 1);
    } finally {
        await database.close();
    }
    const client = storage();
    const inspected = new Set<string>();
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
            inspected.add(item.key);
        }
        if (!listing.isTruncated || contents.length === 0) break;
        startAfter = contents.at(-1)!.key;
    }
    expect(keys.filter((key) => !inspected.has(key))).toEqual([]);

    // The browser's own files on disk (a Blob paged out would land here); downloads are kept apart.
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
    // Last: the scanner finds what it looks for, planted once everything was scanned.
    const planted = join(profile!, 'canary-probe.bin');
    writeFileSync(planted, CANARY);
    scanDisk(profile!);
    expect(hits).toContain(planted);
});
