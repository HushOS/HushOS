import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import table from './fixtures/archives/tar/tar.json';
import { TAR_CANARY, TAR_DIR } from './fixtures/archives/make-tar';
import { grip, newPersistentContext, registerAccount, rightClick, sha256 } from './helpers';
import { noPlaintext, workspaceOf } from './plaintext';

/*
 * tar and tar.gz (docs/file-tools-design.md, section 7 (g)), against e2e/fixtures/archives/tar and
 * its tar.json: a tar.gz opens as its list in a tools worker that names no source, a folder
 * inside opens, a text entry previews and an entry downloads byte for byte; one of three gzip
 * members lists completely; a link with a size and a gzip past 200:1 are refused with their
 * words; a sparse entry is listed as one HushOS can't open. Extract recreates a tar.gz's tree byte
 * for byte, and leaves out and names paths outside the folder; links, devices and sparse entries are
 * lib/extract/tar.test.ts's, and a large file streamed into its upload and a cancelled run are
 * extract.spec.ts's, as they come after the reader. Then the plaintext checks: the fixtures' canary is in no stored
 * object, IndexedDB, Cache Storage, the private file system or the browser's profile on disk.
 */

test.describe.configure({ mode: 'serial' });

const FILES = [
    'basic.tar.gz',
    'multi.tar.gz',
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

test.beforeAll(async ({ playwright, browserName, launchOptions }) => {
    test.setTimeout(300_000);
    profile = mkdtempSync(join(tmpdir(), 'hushos-tar-profile-'));
    downloads = mkdtempSync(join(tmpdir(), 'hushos-tar-downloads-'));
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
        .setInputFiles(FILES.map((name) => join(TAR_DIR, name)));
    for (const name of FILES) await expect(row(page, name)).toBeVisible({ timeout: 120_000 });
    await expect(transfers(page)).toContainText(/uploaded/, { timeout: 120_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click();
    workspace = await workspaceOf(page, 'basic.tar.gz');
});

test.afterAll(async () => {
    await context?.close();
    removeMade(profile);
    removeMade(downloads);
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
    await expect(dialog(page)).toContainText('This may be a zip bomb, so HushOS won’t open it.', {
        timeout: 60_000,
    });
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

test('paths outside the folder are left out and named', async () => {
    await openExtract(page, 'paths.tar');
    await expect(dialog(page)).toContainText(/items won’t be extracted/, { timeout: 30_000 });
    await dialog(page).getByRole('button', { name: 'Extract', exact: true }).click();
    await expect(transfers(page)).toContainText('Extracted into “paths”', { timeout: 120_000 });
    await expect(transfers(page)).toContainText('Left out:');
    const got = await downloaded(page, 'paths');
    const want = cases['paths.tar']!.extract.files;
    expect(Object.keys(got).sort()).toEqual(want.map((file) => `paths/${file.path}`).sort());
    for (const file of want) expect(got[`paths/${file.path}`], file.path).toBe(file.sha256);
    await page.reload();
    await expect(row(page, 'paths.tar')).toBeVisible({ timeout: 60_000 });
    for (const escaped of ['evil.txt', 'escape.txt', 'pax-escape.txt', 'escape-long.txt', 'passwd'])
        await expect(row(page, escaped)).toHaveCount(0);
});

test('no plaintext reaches storage: not the store, IndexedDB, Cache Storage, the private file system or the profile', async () => {
    await noPlaintext({
        page,
        workspace,
        profile: profile!,
        canaries: [CANARY],
        objects:
            FILES.length +
            cases['basic.tar.gz']!.extract.files.length +
            cases['paths.tar']!.extract.files.length,
    });
});
