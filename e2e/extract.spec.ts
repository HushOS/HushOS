import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { S3Client, SQL } from 'bun';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import table from './fixtures/archives/extract.json';
import {
    CANARY as CANARY_TEXT,
    FIXTURE_DIR,
    streamedFile,
    writeFixture,
} from './fixtures/archives/make';
import {
    e2eDatabase,
    grip,
    holdFirstLanded,
    newPersistentContext,
    registerAccount,
} from './helpers';

/*
 * Extract (docs/file-tools-design.md, section 7 (d)), against e2e/fixtures/archives and their
 * extract.json: the tree recreated byte for byte (read back through a download of the new folder,
 * by SHA-256); paths and links cleaned as section 3 says, and named in the run's summary; a bomb, a
 * declared ratio and a run that doesn't fit refused before anything is made; damage found while
 * inflating, and a cancel half-way, leaving nothing in Drive, but a folder another tab saved into,
 * which a cancel leaves in the Trash; the password asked for; a file past
 * what is held whole (300 MiB) streamed into its upload and read back byte for byte. Then the
 * plaintext checks, after a cancelled run too: the fixtures' canary is in no stored object,
 * IndexedDB, Cache Storage, the private file system or the browser's profile on disk.
 */

test.describe.configure({ mode: 'serial' });

const FILES = [
    'extract-tree.zip',
    'extract-paths.zip',
    'extract-links.zip',
    'extract-late-crc.zip',
    'extract-dotfiles.zip',
    'aes.zip',
    'overlap.zip',
    'ratio.zip',
    'declares-1k.zip',
    'methods.zip',
];
const CANARY = Buffer.from(CANARY_TEXT);
type Expected = {
    folders: string[];
    files: { path: string; size: number; sha256: string }[];
    left: [string, string][];
};
const expected = (name: string) => (table.fixtures as unknown as Record<string, Expected>)[name]!;

let page: Page;
let context: BrowserContext | undefined;
let profile: string | undefined;
let downloads: string | undefined;
let large: string | undefined;
let workspace: string;
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const transfers = (p: Page) => p.locator('section[aria-label=Transfers]');
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });

function removeMade(dir: string | undefined) {
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith('hushos-extract-')) return;
    rmSync(dir, { recursive: true, force: true });
}

async function select(p: Page, name: string) {
    await p.keyboard.press('Escape');
    await row(p, name).locator('button').first().click(grip);
}

/* Extract from the row's own menu, the transfers panel's finished rows cleared first. */
async function openExtract(p: Page, name: string) {
    const clear = p.getByRole('button', { name: 'Clear finished' });
    if (await clear.isVisible()) await clear.click();
    await row(p, name).click({ button: 'right', position: grip.position });
    await p.getByRole('menuitem', { name: 'Extract' }).click();
    await expect(dialog(p).getByRole('heading', { name: `Extract “${name}”` })).toBeVisible();
}

/* A folder downloaded as Drive zips it, read by Python: each file's path and SHA-256, and the folders. */
async function downloaded(p: Page, folder: string) {
    await select(p, folder);
    const [file] = await Promise.all([
        p.waitForEvent('download'),
        p.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    const path = (await file.path())!;
    const script = [
        'import hashlib, json, sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as z:',
        '    files = {}',
        '    dirs = []',
        '    for i in z.infolist():',
        '        if i.is_dir(): dirs.append(i.filename.rstrip("/")); continue',
        '        files[i.filename] = hashlib.sha256(z.read(i)).hexdigest()',
        '    print(json.dumps({"files": files, "dirs": dirs}))',
    ].join('\n');
    const run = spawnSync('python3', ['-I', '-c', script, path], { encoding: 'utf8' });
    if (run.status !== 0) throw new Error(run.stderr);
    return JSON.parse(run.stdout) as { files: Record<string, string>; dirs: string[] };
}

/*
 * Items in the account's Drive that are still there: reached from its top through folders not
 * deleted for good (trashed ones count). What a deleted folder held goes with it, however soon the
 * server gets round to marking each item.
 */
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

/* The folder a file is in. */
async function folderOf(id: string) {
    const database = new SQL(e2eDatabase().url);
    try {
        const [node] = await database`select parent_id from drive_nodes where id = ${id}`;
        return node.parent_id as string;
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

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(300_000);
    profile = mkdtempSync(join(tmpdir(), 'hushos-extract-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-extract-downloads-'));
    large = mkdtempSync(join(tmpdir(), 'hushos-extract-large-'));
    const roomy = writeFixture('extract-roomy.zip', large);
    const streamed = writeFixture('extract-stream.zip', large);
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
        .setInputFiles([...FILES.map((name) => join(FIXTURE_DIR, name)), roomy, streamed]);
    for (const name of [...FILES, 'extract-roomy.zip', 'extract-stream.zip'])
        await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
    await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click();
    const id = await row(page, 'extract-tree.zip').getAttribute('data-node-id');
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

test('the tree is recreated in a new folder, byte for byte, in a tools worker that names no source', async () => {
    // The engine is a tools worker, served the policy that names no source. Its first load is the
    // dialog's look; WebKit serves the run's second load from memory, with no response to wait for.
    const script = page.waitForResponse((response) =>
        /\/assets\/extract\.tool-worker-[\w-]+\.js$/.test(new URL(response.url()).pathname),
    );
    await openExtract(page, 'extract-tree.zip');
    const form = dialog(page);
    expect((await script).headers()['content-security-policy']).toBe(
        "default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src 'none'; base-uri 'none'; form-action 'none'",
    );
    await expect(form).toContainText('Into a new folder, “extract-tree”', { timeout: 30_000 });
    await expect(form).toContainText('14 files, 8 folders');
    await form.getByRole('button', { name: 'Extract', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(transfers(page)).toContainText('Extracting extract-tree.zip');
    await expect(transfers(page)).toContainText('Extracted into “extract-tree”', {
        timeout: 120_000,
    });
    // One row for the run: none of its fourteen uploads as rows of their own.
    await expect(transfers(page).locator('li')).toHaveCount(1);
    const got = await downloaded(page, 'extract-tree');
    const want = expected('extract-tree.zip');
    expect(
        Object.entries(got.files)
            .map(([path, sha256]) => `${path} ${sha256}`)
            .sort(),
    ).toEqual(want.files.map((file) => `extract-tree/${file.path} ${file.sha256}`).sort());
    // The empty folders came too (a download leaves them out): looked at in the folder itself.
    const into = async (name: string) => {
        await row(page, name).getByRole('link', { name, exact: true }).click();
        await expect(page.getByRole('heading', { level: 1 })).toContainText(name);
    };
    await into('extract-tree');
    for (const name of ['Photos', 'Ελληνικά', '日本', 'notes', 'dosdir', 'later', 'notes (2)'])
        await expect(row(page, name)).toBeVisible();
    await into('日本');
    await expect(row(page, '空')).toBeVisible();
    await into('空');
    await expect(page.locator('[data-node-id]')).toHaveCount(0);
    await page.goto('/app/drive');
    await expect(row(page, 'extract-tree.zip')).toBeVisible({ timeout: 30_000 });
});

test('a file past what is held whole streams into its upload, and downloads back byte for byte', async () => {
    // 300 MiB inflated, sealed and sent a piece at a time, then 300 MiB read back.
    test.setTimeout(600_000);
    await openExtract(page, 'extract-stream.zip');
    const form = dialog(page);
    await expect(form).toContainText('2 files, 1 folder', { timeout: 30_000 });
    await form.getByRole('button', { name: 'Extract', exact: true }).click();
    await expect(transfers(page)).toContainText('Extracted into “extract-stream”', {
        timeout: 420_000,
    });
    const got = await downloaded(page, 'extract-stream');
    const want = streamedFile();
    expect(got.files[`extract-stream/${want.path}`]).toBe(want.sha256);
    expect(Object.keys(got.files).sort()).toEqual([
        `extract-stream/${want.path}`,
        'extract-stream/small.txt',
    ]);
});

test('paths and links are cleaned as section 3 says, and what was left out is named', async () => {
    for (const name of ['extract-paths.zip', 'extract-links.zip']) {
        await openExtract(page, name);
        await expect(dialog(page)).toContainText(/items won’t be extracted/, { timeout: 30_000 });
        await dialog(page).getByRole('button', { name: 'Extract', exact: true }).click();
        const folder = name.replace(/\.zip$/, '');
        await expect(transfers(page)).toContainText(`Extracted into “${folder}”`, {
            timeout: 120_000,
        });
        await expect(transfers(page)).toContainText('Left out:');
        const got = await downloaded(page, folder);
        expect(Object.keys(got.files).sort()).toEqual(
            expected(name)
                .files.map((file) => `${folder}/${file.path}`)
                .sort(),
        );
        for (const file of expected(name).files)
            expect(got.files[`${folder}/${file.path}`], file.path).toBe(file.sha256);
    }
    // Leading dots are kept (owner, 2026-11-29): Drive takes `.gitignore` and `.git/` as they are.
    await openExtract(page, 'extract-dotfiles.zip');
    await dialog(page)
        .getByRole('button', { name: 'Extract', exact: true })
        .click({ timeout: 30_000 });
    await expect(transfers(page)).toContainText('Extracted into “extract-dotfiles”', {
        timeout: 120_000,
    });
    const dots = await downloaded(page, 'extract-dotfiles');
    for (const file of expected('extract-dotfiles.zip').files)
        expect(dots.files[`extract-dotfiles/${file.path}`], file.path).toBe(file.sha256);
    // Nothing escaped the new folders: the top holds only the fixtures and what was extracted.
    await page.reload();
    for (const escaped of ['evil.txt', 'escape.txt', 'passwd', 'win.ini', 'link'])
        await expect(row(page, escaped)).toHaveCount(0);
});

test('a bomb, a declared ratio and a compression it can’t read are refused before anything is made', async () => {
    const before = await liveNodes();
    for (const [name, words] of [
        [
            'overlap.zip',
            'This archive’s items overlap each other, which is how some zip bombs work.',
        ],
        ['ratio.zip', 'expands far more than ordinary files do'],
        ['methods.zip', 'uses a kind of compression HushOS can’t open'],
    ] as const) {
        await openExtract(page, name);
        await expect(dialog(page).getByRole('alert')).toContainText(words, { timeout: 30_000 });
        await expect(dialog(page).getByRole('button', { name: 'Extract' })).toHaveCount(0);
        await dialog(page).locator('form').getByRole('button', { name: 'Close' }).click();
    }
    expect(await liveNodes()).toBe(before);
});

test('a run that doesn’t fit is refused before anything is created', async () => {
    const before = await liveNodes();
    await openExtract(page, 'extract-roomy.zip');
    // 2.2 GB declared within every cap: the dialog offers it, past the large-file card.
    await expect(dialog(page)).toContainText('This archive expands to 2.2 GB', { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await expect(transfers(page)).toContainText(
        'There isn’t enough room for this. Nothing was saved.',
        {
            timeout: 60_000,
        },
    );
    expect(await liveNodes()).toBe(before);
    await expect(row(page, 'extract-roomy')).toHaveCount(0);
    // The storage-full dialog says so too.
    await page.keyboard.press('Escape');
});

test('damage found while inflating removes everything the run made', async () => {
    const before = await liveNodes();
    for (const name of ['extract-late-crc.zip', 'declares-1k.zip']) {
        await openExtract(page, name);
        await dialog(page).getByRole('button', { name: 'Extract', exact: true }).click({
            timeout: 30_000,
        });
        await expect(transfers(page)).toContainText(
            'This archive is damaged, or isn’t something HushOS can read.',
            { timeout: 120_000 },
        );
        await expect.poll(liveNodes, { timeout: 60_000 }).toBe(before);
    }
    await page.reload();
    await expect(row(page, 'extract-late-crc')).toHaveCount(0);
    await expect(row(page, 'declares-1k')).toHaveCount(0);
});

test('the password is asked for, a wrong one is said, and the right one extracts', async () => {
    await openExtract(page, 'aes.zip');
    const form = dialog(page);
    const password = form.getByLabel('Password', { exact: true });
    await expect(password).toBeVisible({ timeout: 30_000 });
    await password.fill('not the password');
    await form.getByRole('button', { name: 'Open' }).click();
    await expect(form).toContainText('That password doesn’t open this archive.', {
        timeout: 30_000,
    });
    await password.fill(table.password);
    await form.getByRole('button', { name: 'Open' }).click();
    await form.getByRole('button', { name: 'Extract', exact: true }).click({ timeout: 30_000 });
    await expect(transfers(page)).toContainText('Extracted into “aes”', { timeout: 120_000 });
    const got = await downloaded(page, 'aes');
    for (const file of expected('aes.zip').files)
        expect(got.files[`aes/${file.path}`], file.path).toBe(file.sha256);
});

test('a cancel half-way leaves no folder', async () => {
    const before = await liveNodes();
    const held: Route[] = [];
    await page.route(
        (url) => /^https?:\/\/(127\.0\.0\.1|localhost):9000\//.test(url.href),
        (route) => (route.request().method() === 'PUT' ? void held.push(route) : route.continue()),
    );
    await openExtract(page, 'extract-tree.zip');
    await expect(dialog(page)).toContainText('Into a new folder, “extract-tree (2)”', {
        timeout: 30_000,
    });
    await dialog(page).getByRole('button', { name: 'Extract', exact: true }).click();
    // Its folders made, its first files on their way.
    await expect.poll(() => held.length, { timeout: 60_000 }).toBeGreaterThan(0);
    await transfers(page)
        .getByRole('button', { name: 'Cancel Extracting extract-tree.zip' })
        .click();
    await expect(page.getByRole('alertdialog')).toContainText('Stop extracting?');
    await expect(page.getByRole('alertdialog')).toContainText(
        'What was extracted so far is deleted.',
    );
    await page.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    for (const route of held) await route.continue().catch(() => {});
    await expect(transfers(page)).toContainText(/Cancelled\. Nothing was saved\./, {
        timeout: 60_000,
    });
    await expect.poll(liveNodes, { timeout: 60_000 }).toBe(before);
    const database = new SQL(e2eDatabase().url);
    try {
        const open = await database`
            select count(*)::int as n from drive_uploads
            where workspace_id = ${workspace} and status in ('open', 'completing')`;
        expect(open[0].n).toBe(0);
    } finally {
        await database.close();
    }
    await page.reload();
    await expect(row(page, 'extract-tree.zip')).toBeVisible({ timeout: 60_000 });
    await expect(row(page, 'extract-tree (2)')).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('a cancel leaves in the Trash, not deleted, a folder in which another tab saved over a file', async () => {
    const held: Route[] = [];
    let stored = 0;
    // Two files land; the store answers the rest only once the run is cancelled.
    await page.route(
        (url) => /^https?:\/\/(127\.0\.0\.1|localhost):9000\//.test(url.href),
        (route) =>
            route.request().method() === 'PUT' && ++stored > 2
                ? void held.push(route)
                : route.continue(),
    );
    await openExtract(page, 'extract-tree.zip');
    const named = dialog(page).getByText(/Into a new folder, “extract-tree/);
    await expect(named).toBeVisible({ timeout: 30_000 });
    const folder = /“(.+)”/.exec((await named.textContent())!)![1]!;
    // The files upload side by side, so which of them lands first is anyone's guess: ask the server.
    const [landed] = await Promise.all([
        page.waitForResponse(
            (response) =>
                /\/api\/drive\/uploads\/[^/]+\/complete$/.test(new URL(response.url()).pathname) &&
                response.ok(),
            { timeout: 60_000 },
        ),
        dialog(page).getByRole('button', { name: 'Extract', exact: true }).click(),
    ]);
    const file = ((await landed.json()) as { node: { id: string } }).node.id;
    await expect.poll(() => held.length, { timeout: 60_000 }).toBeGreaterThan(0);

    const other = await context!.newPage();
    await other.goto(`/app/drive/f/${await folderOf(file)}`);
    const saved = other.locator(`[data-node-id="${file}"]`);
    await expect(saved).toBeVisible({ timeout: 60_000 });
    const more = await saved.locator('[aria-label^="More for "]').getAttribute('aria-label');
    const name = more!.slice('More for '.length);
    await other
        .locator('input[type=file]')
        .first()
        .setInputFiles([{ name, mimeType: 'text/plain', buffer: Buffer.from('written since\n') }]);
    await expect(dialog(other)).toContainText(`“${name}” is already here`);
    await dialog(other).getByRole('button', { name: 'Continue' }).click();
    const versions = async () => {
        const database = new SQL(e2eDatabase().url);
        try {
            return (
                await database`
                    select v.id = n.current_version_id as current
                    from drive_nodes n join file_versions v on v.node_id = n.id
                    where n.id = ${file} and n.purged_at is null and v.status = 'ready'
                    order by v.created_at`
            ).map((version: { current: boolean }) => version.current);
        } finally {
            await database.close();
        }
    };
    await expect.poll(versions, { timeout: 60_000 }).toEqual([false, true]);

    await transfers(page)
        .getByRole('button', { name: 'Cancel Extracting extract-tree.zip' })
        .click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
    await expect(transfers(page)).toContainText(
        'Cancelled. What was made is in the Trash, not deleted, since it may have changed.',
        { timeout: 60_000 },
    );
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    for (const route of held) await route.continue().catch(() => {});
    expect(await versions()).toEqual([false, true]);

    // Put back, with what was written since in it.
    await other.goto('/app/trash');
    await row(other, folder)
        .getByRole('button', { name: `Restore “${folder}”` })
        .click();
    await expect(row(other, folder)).toHaveCount(0, { timeout: 60_000 });
    await other.goto('/app/drive');
    await expect(row(other, folder)).toBeVisible({ timeout: 60_000 });
    const got = await downloaded(other, folder);
    const since = createHash('sha256').update('written since\n').digest('hex');
    const changed = Object.keys(got.files).filter((path) => got.files[path] === since);
    expect(changed.map((path) => basename(path))).toEqual([name]);
    await other.close();
});

test('a cancel once the first file landed leaves nothing, not in the Trash either', async () => {
    const run = await holdFirstLanded(page);
    await openExtract(page, 'extract-tree.zip');
    await dialog(page).getByRole('button', { name: 'Extract', exact: true }).click();
    await run.cancel('Extracting extract-tree.zip');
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

    // Every object of the account's workspace (the archives and everything extracted): ciphertext only.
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
    // Last: the scanners find what they look for, planted once everything was scanned.
    await page.evaluate(async (bytes) => {
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('hushos-canary-probe');
            request.onupgradeneeded = () => request.result.createObjectStore('probe');
            request.onsuccess = () => {
                const tx = request.result.transaction('probe', 'readwrite');
                tx.objectStore('probe').put({ bytes: new Uint8Array(bytes) }, 'one');
                tx.oncomplete = () => (request.result.close(), resolve());
                tx.onerror = () => reject(tx.error);
            };
            request.onerror = () => reject(request.error);
        });
    }, needle);
    expect(await scan()).toContain('idb hushos-canary-probe/probe');
    await page.evaluate(
        () =>
            new Promise((resolve) => {
                const request = indexedDB.deleteDatabase('hushos-canary-probe');
                request.onsuccess = request.onerror = request.onblocked = resolve;
            }),
    );
    const planted = join(profile!, 'canary-probe.bin');
    writeFileSync(planted, CANARY);
    scanDisk(profile!);
    expect(hits).toContain(planted);
});
