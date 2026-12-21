import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { S3Client, SQL } from 'bun';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import table from './fixtures/archives/tar/tar.json';
import {
    streamedTarFile,
    TAR_CANARY,
    TAR_DIR,
    writeTarFixture,
} from './fixtures/archives/make-tar';
import {
    e2eDatabase,
    grip,
    newPersistentContext,
    registerAccount,
    rightClick,
    sha256,
} from './helpers';

/*
 * tar and tar.gz (docs/file-tools-design.md, section 7 (g)), against e2e/fixtures/archives/tar and
 * its tar.json: a tar.gz opens as its list in a tools worker that names no source, a folder
 * inside opens, a text entry previews and an entry downloads byte for byte; one of three gzip
 * members lists completely; a link with a size and a gzip past 200:1 are refused with their
 * words; a sparse entry is listed as one HushOS can't open. Extract recreates a tar.gz's tree byte
 * for byte, leaves out and names links, devices and paths outside the folder, refuses a sparse
 * entry before anything is made, streams a 300 MiB file from a tar.gz into its upload, and a
 * cancel half-way leaves nothing. Then the plaintext checks: the fixtures' canary is in no stored
 * object, IndexedDB, Cache Storage, the private file system or the browser's profile on disk.
 */

test.describe.configure({ mode: 'serial' });

const FILES = [
    'basic.tar.gz',
    'multi.tar.gz',
    'links.tar',
    'paths.tar',
    'sparse.tar',
    'link-size.tar',
    'zeros.tar.gz',
];
const CANARY = Buffer.from(TAR_CANARY);
type Item = { path: string; kind: string; sha256?: string };
type Extract = { files: { path: string; sha256: string }[]; left: { path: string }[] };
const cases = table.fixtures as unknown as Record<string, { list: Item[]; extract: Extract }>;

let page: Page;
let context: BrowserContext | undefined;
let profile: string | undefined;
let downloads: string | undefined;
let large: string | undefined;
let workspace: string;
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');
const items = (p: Page) => dialog(p).getByRole('list', { name: 'Items' });
const crumbs = (p: Page) => dialog(p).getByRole('navigation', { name: 'Folders in the archive' });
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-tar-')) return;
    rmSync(dir, { recursive: true, force: true });
}

async function open(p: Page, name: string) {
    await row(p, name).locator('button').first().dblclick(grip);
    await expect(dialog(p)).toContainText(name);
}
async function close(p: Page) {
    await p.keyboard.press('Escape');
    await expect(dialog(p)).toHaveCount(0);
}

async function select(p: Page, name: string) {
    await p.keyboard.press('Escape');
    await row(p, name).locator('button').first().click(grip);
}

async function openExtract(p: Page, name: string) {
    const clear = p.getByRole('button', { name: 'Clear finished' });
    if (await clear.isVisible()) await clear.click();
    await rightClick(row(p, name), { position: grip.position });
    await p.getByRole('menuitem', { name: 'Extract' }).click();
    await expect(dialog(p).getByRole('heading', { name: `Extract “${name}”` })).toBeVisible();
}

/* A folder downloaded as Drive zips it, read by Python: each file's path and SHA-256. */
async function downloaded(p: Page, folder: string) {
    await select(p, folder);
    const [file] = await Promise.all([
        p.waitForEvent('download'),
        p.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    const script = [
        'import hashlib, json, sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as z:',
        '    print(json.dumps({i.filename: hashlib.sha256(z.read(i)).hexdigest() for i in z.infolist() if not i.is_dir()}))',
    ].join('\n');
    const run = spawnSync('python3', ['-I', '-c', script, (await file.path())!], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
    if (run.status !== 0) throw new Error(run.stderr);
    return JSON.parse(run.stdout) as Record<string, string>;
}

/* Items in the account's Drive still there: reached from the top through folders not deleted for good. */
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
                where n.purged_at is null and n.removed_at is null
            )
            select count(*)::int as n from live`;
        return count.n as number;
    } finally {
        await database.close();
    }
}

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(300_000);
    profile = mkdtempSync(join(tmpdir(), 'hushos-tar-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-tar-downloads-'));
    large = mkdtempSync(join(tmpdir(), 'hushos-tar-large-'));
    const streamed = writeTarFixture('stream.tar.gz', large);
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
        .setInputFiles([...FILES.map((name) => join(TAR_DIR, name)), streamed]);
    for (const name of [...FILES, 'stream.tar.gz'])
        await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
    await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click();
    const id = await row(page, 'basic.tar.gz').getAttribute('data-node-id');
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
    removeMade(large);
});

test('a tar.gz opens as its list in a tools worker that names no source, and an entry previews and downloads byte for byte', async () => {
    // The engine is a tools worker served the policy that names no source. WebKit can start it from
    // its memory cache with no response to wait for, so wait for the worker and fetch its script.
    const started = page.waitForEvent('worker', (worker) =>
        /\/assets\/archive\.tool-worker-[\w-]+\.js$/.test(new URL(worker.url()).pathname),
    );
    await open(page, 'basic.tar.gz');
    const served = await page.request.get((await started).url());
    expect(served.headers()['content-security-policy']).toBe(
        "default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'; base-uri 'none'; form-action 'none'",
    );
    await expect(items(page).getByRole('button', { name: /^docs\b/ })).toBeVisible({
        timeout: 60_000,
    });
    // The Mac resource file beside readme.txt isn't shown, and the list says so.
    await items(page)
        .getByRole('button', { name: /^docs\b/ })
        .click();
    await expect(crumbs(page).locator('[aria-current=page]')).toHaveText('docs');
    await expect(dialog(page)).toContainText('1 Mac resource file isn’t shown.');
    await items(page)
        .getByRole('button', { name: /^readme\.txt\b/ })
        .click();
    await expect(dialog(page)).toContainText('Read me. This entry is in a tar.', {
        timeout: 30_000,
    });
    await crumbs(page).getByRole('button', { name: 'docs' }).click();
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        items(page).getByRole('button', { name: 'Download readme.txt' }).click(),
    ]);
    const want = cases['basic.tar.gz']!.list.find((item) => item.path === 'docs/readme.txt')!;
    expect(sha256(readFileSync((await download.path())!))).toBe(want.sha256);
    await close(page);
});

test('a tar.gz of three gzip members lists every entry', async () => {
    await open(page, 'multi.tar.gz');
    // The last entries are in the third member: a reader that stopped after the first never lists them.
    await expect(items(page).getByRole('button', { name: /^notes\.txt\b/ })).toBeVisible({
        timeout: 60_000,
    });
    await expect(items(page).getByRole('button', { name: /^inner\.tar\b/ })).toBeVisible();
    await items(page)
        .getByRole('button', { name: /^notes\.txt\b/ })
        .click();
    await expect(dialog(page)).toContainText('Dated by its header.', { timeout: 30_000 });
    await close(page);
});

test('a link with a size, a gzip past 200:1 and a sparse entry are refused with their words', async () => {
    await open(page, 'link-size.tar');
    await expect(dialog(page)).toContainText(
        'This archive is damaged, or isn’t an archive HushOS can read.',
        { timeout: 60_000 },
    );
    await close(page);
    await open(page, 'zeros.tar.gz');
    await expect(dialog(page)).toContainText(
        'This may be a zip bomb, so HushOS won’t open it.',
        { timeout: 60_000 },
    );
    await close(page);
    await open(page, 'sparse.tar');
    await items(page)
        .getByRole('button', { name: /^sparse\.bin\b/ })
        .click({ timeout: 60_000 });
    await expect(dialog(page)).toContainText(
        'HushOS can’t open this item. Download the archive to open it elsewhere.',
    );
    await close(page);
});

test('a tar.gz extracts into a new folder, byte for byte', async () => {
    await openExtract(page, 'basic.tar.gz');
    const form = dialog(page);
    await expect(form).toContainText('Into a new folder, “basic”', { timeout: 30_000 });
    await form.getByRole('button', { name: 'Extract', exact: true }).click();
    await expect(transfers(page)).toContainText('Extracted into “basic”', { timeout: 120_000 });
    const got = await downloaded(page, 'basic');
    expect(
        Object.entries(got)
            .map(([path, sha]) => `${path} ${sha}`)
            .sort(),
    ).toEqual(
        cases['basic.tar.gz']!.extract.files.map(
            (file) => `basic/${file.path} ${file.sha256}`,
        ).sort(),
    );
});

test('links, devices and paths outside the folder are left out and named', async () => {
    for (const name of ['links.tar', 'paths.tar']) {
        await openExtract(page, name);
        await expect(dialog(page)).toContainText(/items won’t be extracted/, { timeout: 30_000 });
        await dialog(page).getByRole('button', { name: 'Extract', exact: true }).click();
        const folder = name.replace(/\.tar$/, '');
        await expect(transfers(page)).toContainText(`Extracted into “${folder}”`, {
            timeout: 120_000,
        });
        await expect(transfers(page)).toContainText('Left out:');
        const got = await downloaded(page, folder);
        const want = cases[name]!.extract.files;
        expect(Object.keys(got).sort()).toEqual(
            want.map((file) => `${folder}/${file.path}`).sort(),
        );
        for (const file of want) expect(got[`${folder}/${file.path}`], file.path).toBe(file.sha256);
    }
    await page.reload();
    for (const escaped of ['evil.txt', 'escape.txt', 'pax-escape.txt', 'escape-long.txt', 'passwd'])
        await expect(row(page, escaped)).toHaveCount(0);
});

test('a sparse entry is refused before anything is made', async () => {
    const before = await liveNodes();
    await openExtract(page, 'sparse.tar');
    await expect(dialog(page).getByRole('alert')).toContainText(
        'HushOS can’t open this archive. Download it instead.',
        { timeout: 30_000 },
    );
    await expect(dialog(page).getByRole('button', { name: 'Extract' })).toHaveCount(0);
    await dialog(page).locator('form').getByRole('button', { name: 'Close' }).click();
    expect(await liveNodes()).toBe(before);
});

test('a 300 MiB file in a tar.gz streams into its upload, and downloads back byte for byte', async () => {
    test.setTimeout(600_000);
    await openExtract(page, 'stream.tar.gz');
    const form = dialog(page);
    await expect(form).toContainText('2 files, 1 folder', { timeout: 60_000 });
    await form.getByRole('button', { name: 'Extract', exact: true }).click();
    await expect(transfers(page)).toContainText('Extracted into “stream”', { timeout: 420_000 });
    const got = await downloaded(page, 'stream');
    const want = streamedTarFile();
    expect(got[`stream/${want.path}`]).toBe(want.sha256);
});

test('a cancel half-way leaves no folder', async () => {
    const before = await liveNodes();
    const held: Route[] = [];
    await page.route(
        (url) => /^https?:\/\/(127\.0\.0\.1|localhost):9000\//.test(url.href),
        (route) => (route.request().method() === 'PUT' ? void held.push(route) : route.continue()),
    );
    await openExtract(page, 'basic.tar.gz');
    await expect(dialog(page)).toContainText('Into a new folder, “basic (2)”', { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Extract', exact: true }).click();
    await expect.poll(() => held.length, { timeout: 60_000 }).toBeGreaterThan(0);
    await transfers(page).getByRole('button', { name: 'Cancel Extracting basic.tar.gz' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    for (const route of held) await route.continue().catch(() => {});
    await expect(transfers(page)).toContainText(/Cancelled\. Nothing was saved\./, {
        timeout: 60_000,
    });
    await expect.poll(liveNodes, { timeout: 60_000 }).toBe(before);
    await page.reload();
    await expect(row(page, 'basic.tar.gz')).toBeVisible({ timeout: 60_000 });
    await expect(row(page, 'basic (2)')).toHaveCount(0);
});

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    const needle = [...CANARY];
    const hits = await page.evaluate(async (bytes) => {
        const found: string[] = [];
        const holds = (data: ArrayBuffer | ArrayBufferView) => {
            const view =
                data instanceof ArrayBuffer
                    ? new Uint8Array(data)
                    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            outer: for (let i = 0; i + bytes.length <= view.length; i++) {
                for (let j = 0; j < bytes.length; j++) if (view[i + j] !== bytes[j]) continue outer;
                return true;
            }
            return false;
        };
        const text = String.fromCharCode(...bytes);
        const visit = async (value: unknown, where: string, depth = 0): Promise<void> => {
            if (depth > 8 || value === null || value === undefined) return;
            if (typeof value === 'string') {
                if (value.includes(text)) found.push(where);
            } else if (value instanceof Blob) {
                if (holds(await value.arrayBuffer())) found.push(where);
            } else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
                if (holds(value)) found.push(where);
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
                    found.push(`cache ${name} ${request.url}`);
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
                    found.push(`opfs ${path}/${name}`);
            }
        };
        const root = await navigator.storage.getDirectory().catch(() => null);
        if (root) await walk(root, '');
        return found;
    }, needle);
    expect(hits).toEqual([]);

    // Every object of the account's workspace, the archives and everything extracted: ciphertext only.
    const database = new SQL(e2eDatabase().url);
    let keys: string[];
    try {
        const objects = await database`
            select o.object_key from drive_nodes n
            join file_versions v on v.node_id = n.id
            join drive_objects o on o.id = v.object_id
            where n.workspace_id = ${workspace}`;
        keys = objects.map((object: { object_key: string }) => object.object_key);
        expect(keys.length).toBeGreaterThan(FILES.length + 20);
    } finally {
        await database.close();
    }
    const client = new S3Client({
        endpoint: process.env.STORAGE_ENDPOINT || 'http://127.0.0.1:9000',
        region: process.env.STORAGE_REGION || 'us-east-1',
        accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || 'hushos-drive',
        secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
        bucket: process.env.E2E_STORAGE_BUCKET ?? process.env.STORAGE_BUCKET,
    });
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

    const onDisk: string[] = [];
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
                else if (info.isFile() && readFileSync(path).includes(CANARY)) onDisk.push(path);
            } catch {
                // Gone meanwhile (the browser's own temporary files).
            }
        }
    };
    scanDisk(profile!);
    expect(onDisk).toEqual([]);
    // The scan finds what it looks for: planted once everything was scanned.
    const planted = join(profile!, 'canary-probe.bin');
    writeFileSync(planted, CANARY);
    scanDisk(profile!);
    expect(onDisk).toContain(planted);
});
