import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
    expect,
    test,
    type Browser,
    type BrowserContextOptions,
    type BrowserType,
    type Locator,
    type Page,
    type Request,
    type Response,
    type Worker,
} from '@playwright/test';
import { SQL } from 'bun';
import { strToU8, zipSync } from 'fflate';
import * as XLSX from 'xlsx';

/*
 * What every Drive test needs: an account created through the real sign-up
 * flow (the verification link comes out of Mailpit), and files on disk with
 * known bytes to upload and compare against after a download.
 */

export const MAILPIT_URL = process.env.E2E_MAILPIT_URL ?? 'http://localhost:8025';
export const PASSWORD = 'correct-horse-battery-staple-9';

/*
 * The database of the server under test, for the few steps that reach it directly (operator
 * roles, backdating). Against a server of its own (E2E_BASE_URL) it is E2E_DATABASE_URL, and
 * required: Bun loads the root .env into every script, and that names the developer's own
 * database, never the other server's. Otherwise the suite started (or reuses) the dev server
 * on the root .env, as CI does, so it is that file's, as Bun loaded it.
 */
export function e2eDatabase() {
    const url = process.env.E2E_BASE_URL
        ? process.env.E2E_DATABASE_URL
        : (process.env.E2E_DATABASE_URL ?? process.env.DATABASE_URL);
    if (!url)
        throw new Error(
            process.env.E2E_BASE_URL
                ? `E2E_BASE_URL is set, so set E2E_DATABASE_URL to that server's database too (the root .env names your own).`
                : 'No DATABASE_URL: run the suite from the repository root, where Bun loads .env.',
        );
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Unexpected database name in ${name}.`);
    return {
        url,
        migrationUrl: process.env.E2E_BASE_URL
            ? (process.env.E2E_MIGRATION_DATABASE_URL ?? url)
            : (process.env.E2E_MIGRATION_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL ?? url),
        name,
    };
}

/* Grants or takes back the operator role, as `bun run admin:grant` does, in the server's own database. */
export function operatorRole(action: 'grant' | 'revoke', email: string) {
    const database = e2eDatabase();
    execFileSync('bun', ['run', `admin:${action}`, email], {
        stdio: 'pipe',
        env: {
            ...process.env,
            DATABASE_URL: database.url,
            MIGRATION_DATABASE_URL: database.migrationUrl,
        },
    });
}

/*
 * Where to click a row to select it: the padding before its thumbnail. The name
 * is a link that opens the file, the thumbnail's corner badge adds to the
 * selection, and the row's button is only as wide as its content.
 */
export const grip = { position: { x: 16, y: 12 } } as const;

/*
 * The words the open viewer's code is coloured on, in order, from its first run of
 * lines. Colour is painted over the text as ranges in CSS custom highlights, not
 * built into it as elements, so this reads the ranges rather than the markup.
 */
export function paintedWords(page: Page) {
    return page.evaluate(() => {
        const run = document.querySelector('[data-slot=dialog-content] .rt-source [data-run="0"]');
        const text = run?.firstChild;
        if (!(text instanceof Text)) return [];
        const ranges: AbstractRange[] = [];
        for (const highlight of CSS.highlights.values())
            for (const range of highlight) if (range.startContainer === text) ranges.push(range);
        return ranges
            .sort((a, b) => a.startOffset - b.startOffset)
            .map((range) => text.data.slice(range.startOffset, range.endOffset));
    });
}

/*
 * The modifier the app's own shortcuts answer to. The app reads the platform from
 * the browser, and the WebKit project presents itself as Safari on a Mac even on
 * Linux, where Playwright's `ControlOrMeta` would press Control; so ask the page.
 */
export async function shortcutModifier(page: Page) {
    const mac = await page.evaluate(() => /mac/i.test(navigator.platform + navigator.userAgent));
    return mac ? 'Meta' : 'Control';
}

/*
 * Sign-up sends at most twenty verification emails an hour per client address,
 * and a full run registers more accounts than that. The dev server trusts
 * `x-forwarded-for` (TRUSTED_PROXY_HEADER, set by playwright.config.ts and the
 * example .env), so every context gets an address of its own: unique per worker
 * and per context, so parallel workers never share a bucket either.
 */
let contexts = 0;
function clientAddress() {
    const n = ++contexts;
    return `10.${test.info().workerIndex % 256}.${(n >> 8) & 255}.${n & 255}`;
}

/*
 * Key rotations this page has finished. They run quietly after a share or a link
 * is stopped, so the page counts them on <html> instead of saying so.
 */
export async function rotationsDone(page: Page) {
    return Number((await page.locator('html').getAttribute('data-key-rotations')) ?? 0);
}

/* Waits for the page to finish one more key rotation than it had `before`. */
export async function waitForRotation(page: Page, before: number, timeout = 120_000) {
    await expect.poll(() => rotationsDone(page), { timeout }).toBeGreaterThan(before);
}

/*
 * The sidebar's family item, named after the family (with "N waiting for you" while anyone
 * waits on this person): it opens the family's folders, /app/family/folders.
 */
export function familyItem(page: Page) {
    return page.locator('[data-family-item]').getByRole('link');
}

/* The family's id, from its item in the sidebar (the item's link is /app/family/folders, no id in it). */
export async function familyIdFromSidebar(page: Page) {
    const id = await page.locator('[data-family-item]').getAttribute('data-family-id');
    if (!id) throw new Error('No family in the sidebar.');
    return id;
}

/*
 * Opens a folder from the list and waits until it is the one on screen. The URL changes
 * before the folder draws, and until then the page, file inputs included, still belongs
 * to the folder left behind: a file picked at that moment lands there.
 */
export async function openFolder(page: Page, name: string) {
    await page
        .locator('[data-node-id]')
        .filter({ has: page.getByText(name, { exact: true }) })
        .getByRole('link', { name })
        .click();
    await expect(page).toHaveURL(/\/app\/drive\/f\//);
    await expect(
        page.getByRole('navigation', { name: 'Folder path' }).getByRole('heading', { level: 1 }),
    ).toHaveText(name);
}

/*
 * Drags `source` onto `target` in Drive the way a person does: it lets go only once the card
 * beside the pointer says what the drop will do (`says`: "Move to “photos”", "Copy to “photos”",
 * or "Drop on a folder" to check a place that takes nothing), then waits for the drag to end.
 * The target is named, so a card naming a row passed on the way cannot let go early. Not
 * Playwright's dragTo, which lets go within milliseconds of arriving: WebKit hands a drag the
 * dragleave that a cancelled drag never sent, pragmatic-drag-and-drop's Safari counter takes
 * it for the pointer leaving the window and forgets the target, and only the next dragover
 * finds it again. A held pointer gets one; a drop that comes first lands on nothing.
 */
export async function dragOnto(page: Page, source: Locator, target: Locator, says: string) {
    await source.hover();
    await page.mouse.down();
    const box = (await target.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y, { steps: 4 });
    const card = page.locator('[data-drag-card]');
    // Each small move over the target is a dragover, which finds the target again if a
    // stray dragleave dropped it.
    let nudge = 0;
    await expect(async () => {
        nudge = 1 - nudge;
        await page.mouse.move(x + nudge, y);
        await expect(card.getByText(says)).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
    await page.mouse.up();
    await expect(card).toHaveCount(0);
}

/*
 * What someone with edit access can send who writes their own request: `name`, in the folder `page` is
 * at, moved into `into` beside it, with noise for its key. The server can't tell.
 */
export async function moveWithNoise(page: Page, name: string, into: string) {
    const idOf = async (each: string) =>
        (await page
            .locator('[data-node-id]')
            .filter({ has: page.getByText(each, { exact: true }) })
            .getAttribute('data-node-id'))!;
    const [item, folder] = [await idOf(name), await idOf(into)];
    type Listing = {
        folder: { workspaceId: string };
        children: { id: string; keyEpoch: number }[];
    };
    let listing: Listing | undefined;
    const listed = page.waitForResponse(async (response) => {
        if (!response.ok() || !response.url().includes('/children')) return false;
        // One the page asked for before the reload goes with it, and has no body any more.
        const body = (await response.json().catch(() => null)) as Listing | null;
        if (!body?.children.some((child) => child.id === item)) return false;
        listing = body;
        return true;
    });
    await page.reload();
    await listed;
    const epochOf = (id: string) => listing!.children.find((child) => child.id === id)!.keyEpoch;
    const moved = await page.request.post(`/api/drive/nodes/${item}/parent`, {
        headers: { origin: new URL(page.url()).origin, 'hushos-client': 'web/1' },
        data: {
            workspaceId: listing!.folder.workspaceId,
            parentId: folder,
            parentKeyEpoch: epochOf(folder),
            keyEpoch: epochOf(item),
            keyEnvelope: randomBytes(72).toString('base64url'),
        },
    });
    expect(moved.status(), await moved.text()).toBe(200);
    return { workspaceId: listing!.folder.workspaceId };
}

/* Opens the New folder dialog from the folder's Add menu, or from an empty folder's own button, which stands in for it. */
export async function newFolder(page: Page) {
    const add = page.getByRole('button', { name: 'Add', exact: true });
    const first = page.getByRole('button', { name: 'New folder', exact: true });
    await expect(add.or(first).first()).toBeVisible({ timeout: 60_000 });
    if (await first.isVisible()) {
        await first.click();
        return;
    }
    await add.click();
    await page.getByRole('menuitem', { name: /new folder/i }).click();
    // Gone, not only hidden behind the dialog (by role it is, at once): a folder can be made before the menu has
    // faded, and the next press on Add would find this one's items, with its own menu still to open.
    await expect(page.locator('[role=menu]')).toHaveCount(0);
}

/* In Contacts: adds someone by email, at once and without words (docs/optional-verification.md 6.2). */
export async function addContact(page: Page, email: string) {
    await page.getByRole('button', { name: 'Add someone' }).click();
    const sheet = page.locator('[data-slot=dialog-content]');
    await sheet.getByLabel('Email').fill(email);
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(sheet).toHaveCount(0, { timeout: 60_000 });
    await expect(page.locator(`[data-contact="${email}"]`)).toBeVisible({ timeout: 60_000 });
}

/* Check it's them, from a contact's row: their twelve words, then They match. */
export async function checkContact(page: Page, email: string, name: string) {
    await page
        .locator(`[data-contact="${email}"]`)
        .getByRole('button', { name: /^More for/ })
        .click();
    await page.getByRole('menuitem', { name: /^Check it’s |^Check again$/ }).click();
    const sheet = page
        .locator('[data-slot=dialog-content]')
        .filter({ hasText: `Check it’s ${name}` });
    await expect(sheet.locator('[data-fingerprint-words]')).toBeVisible({ timeout: 60_000 });
    await sheet.getByRole('button', { name: 'They match' }).click();
    await expect(sheet).toHaveCount(0, { timeout: 60_000 });
    await expect(page.locator(`[data-contact="${email}"]`)).toHaveAttribute(
        'data-standing',
        'verified',
        { timeout: 60_000 },
    );
}

/* In the share dialog: picks a contact from Add people, sets what they can do, and shares. */
export async function shareWith(page: Page, name: string | RegExp, role?: 'Can edit') {
    const sheet = page.locator('[data-slot=dialog-content]');
    await sheet.getByRole('combobox', { name: 'Add people' }).click();
    await page.getByRole('option', { name }).click();
    if (role) {
        await sheet
            .getByRole('combobox', { name: /can do$/ })
            .first()
            .click();
        await page.getByRole('option', { name: role }).click();
    }
    await sheet.getByRole('button', { name: 'Share', exact: true }).click();
}

/* In the share dialog: makes a new link, with a password when given, and returns its address. */
export async function newLink(page: Page, password?: string) {
    const sheet = page.locator('[data-slot=dialog-content]').first();
    const before = await sheet.locator('[data-link]').count();
    await sheet.getByRole('button', { name: 'New link' }).click();
    const card = sheet.locator('[data-link]').nth(before);
    const copy = card.locator('button[data-url]');
    // With links for adding files on, a folder's asks first which kind: one to view, unless told otherwise.
    const make = sheet.getByRole('button', { name: 'Make link' });
    await expect(copy.or(make)).toBeVisible({ timeout: 60_000 });
    if (await make.isVisible()) await make.click();
    await expect(copy).toBeVisible({ timeout: 60_000 });
    const url = (await copy.getAttribute('data-url'))!;
    if (password) {
        await card.getByRole('button', { name: 'More for this link' }).click();
        await page.getByRole('menuitem', { name: 'Password and end date' }).click();
        const options = page
            .locator('[data-slot=dialog-content]')
            .filter({ hasText: 'Password and end date' });
        await options.getByLabel('Password', { exact: true }).fill(password);
        await options.getByRole('button', { name: 'Save' }).click();
        await expect(page.getByText('Link updated')).toBeVisible();
    }
    return url;
}

export function newContext(browser: Browser, options: BrowserContextOptions = {}) {
    return browser.newContext({
        ...options,
        extraHTTPHeaders: { ...options.extraHTTPHeaders, 'x-forwarded-for': clientAddress() },
    });
}

/*
 * A context on a profile directory of its own (`dir`), which a test can read on disk afterwards:
 * where the browser pages a large Blob out to, for one. The same client address rule as newContext.
 */
export function newPersistentContext(
    type: BrowserType,
    dir: string,
    options: Parameters<BrowserType['launchPersistentContext']>[1] = {},
) {
    return type.launchPersistentContext(dir, {
        ...options,
        extraHTTPHeaders: { ...options.extraHTTPHeaders, 'x-forwarded-for': clientAddress() },
    });
}

export async function newPage(browser: Browser, options: BrowserContextOptions = {}) {
    return (await newContext(browser, options)).newPage();
}

/*
 * Every message Mailpit holds for `email`, newest first, as sent: Mailpit has
 * already undone the transfer encoding of the body and the encoded subject.
 */
async function mailTo(email: string) {
    const query = encodeURIComponent(`to:"${email}"`);
    const found = (await (await fetch(`${MAILPIT_URL}/api/v1/search?query=${query}`)).json()) as {
        messages: { ID: string; Subject: string }[];
    };
    return Promise.all(
        (found.messages ?? []).map(async ({ ID, Subject }) => {
            const message = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${ID}`)).json()) as {
                Text: string;
                HTML: string;
            };
            return { subject: Subject, body: `${message.Text}\n${message.HTML}` };
        }),
    );
}

/* Polls Mailpit for the newest verification link sent to `email`. */
export async function verificationLink(email: string, pathPrefix: string) {
    for (let attempt = 0; attempt < 60; attempt++) {
        for (const { body } of await mailTo(email)) {
            const match = body.match(new RegExp(`https?://[^\\s"'<>]*${pathPrefix}[^\\s"'<>]*`));
            if (match) return match[0].replace(/&amp;/g, '&');
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`No verification email for ${email} arrived in Mailpit.`);
}

/* Polls Mailpit for the six digits in the newest sign-up email sent to `email`; `after`, those before it. */
export async function signupCode(email: string, after: string[] = []) {
    for (let attempt = 0; attempt < 60; attempt++) {
        for (const { body } of await mailTo(email)) {
            const code = /^(\d{6})\s*$/m.exec(body)?.[1];
            if (code && !after.includes(code)) return code;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`No sign-up code for ${email} arrived in Mailpit.`);
}

/*
 * Waits until React has hydrated an element. Pages are server rendered, and text
 * typed into a field before then shows in the box but never reaches the form's
 * state, so the form submits it empty. A quiet network is not proof on a slow
 * runner: React marks the elements it owns with its props, and that is.
 */
export async function hydrated(element: Locator) {
    await expect.poll(() => isHydrated(element), { timeout: 60_000 }).toBe(true);
}

/* Whether React has hydrated an element by now: false while a test holds the page's script. */
export function isHydrated(element: Locator) {
    return element.evaluate((node) =>
        Object.keys(node).some((key) => key.startsWith('__reactProps$')),
    );
}

/*
 * Ticks a checkbox and waits until it shows ticked. On a page the dev server is
 * still compiling, a click can land before React listens and change nothing, so
 * it is clicked again while it stays clear; never a second time once it ticks.
 */
export async function check(box: Locator) {
    await expect(async () => {
        if ((await box.getAttribute('aria-checked')) !== 'true') await box.click();
        await expect(box).toBeChecked({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
}

/*
 * Waits until a sign-in or sign-up has landed on Home, not merely reached /app.
 * The router puts /app in the address bar before Home's code has loaded; a goto
 * then makes WebKit cancel those imports, TanStack Router reloads the page for
 * the "missing" module, and that reload to /app interrupts the goto. Home's
 * heading renders only once its code is in.
 */
export async function landedOnHome(page: Page) {
    await page.waitForURL(/\/app\/?$/, { timeout: 60_000 });
    await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible({
        timeout: 60_000,
    });
}

/*
 * Waits until a folder drawn from the device takes actions: a load draws its rows before the
 * server has confirmed them and their writers are checked, and until then they are inert
 * (`aria-busy`), so a click or a key meanwhile goes to nothing.
 */
export async function listSettled(page: Page) {
    await expect(page.locator('[aria-busy=true]')).toHaveCount(0, { timeout: 60_000 });
}

/* Registers a fresh account and leaves the page on the Drive root, unlocked. */
export async function registerAccount(
    page: Page,
    name = 'E2E Tester',
    email = `e2e-${Date.now()}-${randomBytes(3).toString('hex')}@hushos.local`,
    // `landsOn`: where the finished sign-up should arrive, when it is not Home.
    options: { viaCurrentPage?: boolean; landsOn?: RegExp } = {},
) {
    // A test that arrived at sign-up with a code in the URL stays on that page.
    if (!options.viaCurrentPage) await page.goto('/register', { waitUntil: 'networkidle' });
    // Scoped to the sign-up card: arriving from sign-in, the URL changes while that page,
    // with its own Email field, is still on screen, and a fill there is lost.
    const signUp = page.getByRole('region', { name: 'Create your account' });
    const emailField = signUp.getByRole('textbox', { name: /email/i });
    await hydrated(emailField);
    await emailField.fill(email);
    await expect(emailField).toHaveValue(email);
    await signUp.locator('form button[type=submit]').click();
    await page.waitForURL(/\/register\/check-email/);
    // The URL changes before the router's transition commits, so wait for the page's
    // own title, which only the finished transition draws.
    await expect(page.getByRole('heading', { name: 'Enter the code' })).toBeVisible();
    // The sixth digit sends it: nothing to press.
    await page.getByLabel('Code from the email').fill(await signupCode(email));
    await page.waitForURL(/\/register\/complete/, { timeout: 60_000 });
    await hydrated(page.locator('input[autocomplete=name]'));
    await page.locator('input[autocomplete=name]').fill(name);
    await expect(page.locator('input[autocomplete=name]')).toHaveValue(name);
    const password = page.locator('input[autocomplete=new-password]');
    await password.fill(PASSWORD);
    // Enter submits: the button animates on press, and WebKit on a slow runner
    // never reports it stable enough to click before the hook's budget is gone.
    await password.press('Enter');
    await page.waitForURL(/\/setup\/recovery-key/, { timeout: 120_000 });
    // The 24 words, for a test that later needs the recovery phrase itself.
    const phrase = (await saveKit(page)).join(' ');
    if (options.landsOn) {
        await page.waitForURL(options.landsOn, { timeout: 60_000 });
        return { email, phrase };
    }
    // A finished sign-up lands on Home, empty for a new account; the tests start in Files.
    await landedOnHome(page);
    await expect(page.getByText('Nothing here yet')).toBeVisible();
    await page.goto('/app/drive', { waitUntil: 'networkidle' });
    await expect(page.getByText('Nothing here yet')).toBeVisible({ timeout: 60_000 });
    return { email, phrase };
}

/* The recovery phrase's page, which asks for the account's password before it shows the words. */
export async function openPhrase(page: Page, password = PASSWORD) {
    await page.goto('/app/recovery-key', { waitUntil: 'networkidle' });
    const dialog = page.getByRole('dialog', { name: 'Show recovery phrase' });
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('list', { name: 'Recovery phrase' })).toHaveCount(0);
    await dialog.getByLabel('Password', { exact: true }).fill(password);
    await dialog.getByRole('button', { name: 'Show phrase', exact: true }).click();
    await expect(page.getByRole('list', { name: 'Recovery phrase' })).toBeVisible({
        timeout: 60_000,
    });
}

/*
 * On the recovery kit page: note the words, say they are written down, then pick
 * the three asked for back out of them, as a person with the words in hand would.
 * Returns the words.
 */
export async function saveKit(page: Page) {
    const list = page.getByRole('list', { name: 'Recovery phrase' });
    await expect(list).toBeVisible({ timeout: 60_000 });
    const words = (await list.getByRole('listitem').allInnerTexts()).map((item) =>
        item.trim().split(/\s+/).at(-1)!,
    );
    expect(words).toHaveLength(24);
    // Nothing to go on with until the words are kept somehow.
    const next = page.getByRole('button', { name: 'Continue', exact: true });
    await expect(next).toBeDisabled();
    await page.getByRole('button', { name: 'Other ways' }).click();
    await page.getByRole('menuitem', { name: 'I’ll write them down' }).click();
    await expect(page.locator('[role=menu]')).toHaveCount(0);
    await next.click();
    const questions = page.locator('fieldset', { hasText: /^Word \d+/ });
    await expect(questions).toHaveCount(3);
    for (const question of await questions.all()) {
        const position = Number(
            /Word (\d+)/.exec((await question.locator('legend').textContent())!)![1],
        );
        await question.getByRole('button', { name: words[position - 1], exact: true }).click();
    }
    // Exact: one of the words to pick can itself be “finish”.
    await page.getByRole('button', { name: 'Finish', exact: true }).click();
    return words;
}

/* Sample files with known content, written to a temporary directory. */
export function sampleFiles() {
    const dir = mkdtempSync(join(tmpdir(), 'hushos-e2e-'));
    const write = (name: string, bytes: Uint8Array | string) => {
        const path = join(dir, name);
        writeFileSync(path, bytes);
        return path;
    };
    const random = randomBytes(3 * 1024 * 1024 + 777);
    const files = {
        binary: write('payload.bin', random),
        markdown: write(
            'notes.md',
            '# Notes\n\nA [link](https://example.com) and `code`.\n\n```ts\nconst answer: number = 42;\n```\n\n<script>alert(1)</script>\n',
        ),
        code: write(
            'module.ts',
            'export function add(a: number, b: number): number {\n    return a + b;\n}\n',
        ),
        image: write('pixel.png', pngSquare(64, 0x3b, 0x6a, 0xcc)),
        text: write('README', 'plain text without an extension\nsecond line\n'),
        docx: write('memo.docx', minimalDocx('Quarterly memo', 'Revenue grew in every region.')),
        xlsx: write('figures.xlsx', minimalXlsx()),
        // A quoted field with a comma and an accented name, in UTF-8 without a byte-order mark.
        csv: write(
            'cities.csv',
            'city,country,population\n"Porto, Old Town",Portugal,231800\nS\u00e3o Paulo,Brazil,12325232\n',
        ),
        pptx: write('deck.pptx', minimalPptx()),
    };
    return { dir, files, hashes: { binary: sha256(random) } };
}

/* The smallest Word document mammoth accepts: a package with one heading and one paragraph. */
function minimalDocx(heading: string, paragraph: string) {
    const files: Record<string, Uint8Array> = {
        '[Content_Types].xml': strToU8(
            '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ),
        '_rels/.rels': strToU8(
            '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        ),
        'word/document.xml': strToU8(
            `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${heading}</w:t></w:r></w:p><w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p><w:p><w:r><w:t>&lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r></w:p></w:body></w:document>`,
        ),
    };
    return zipSync(files);
}

/* A workbook with two sheets, made by the same library the viewer reads it with. */
function minimalXlsx() {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
        book,
        XLSX.utils.aoa_to_sheet([
            ['Region', 'Revenue'],
            ['North', 1200],
            ['South', 3400],
        ]),
        'Figures',
    );
    XLSX.utils.book_append_sheet(
        book,
        XLSX.utils.aoa_to_sheet([['Note'], ['Second sheet']]),
        'Notes',
    );
    return new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}

function minimalPptx() {
    const slide = (title: string, body: string) =>
        `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    return zipSync({
        '[Content_Types].xml': strToU8(
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        ),
        'ppt/slides/slide1.xml': strToU8(slide('Welcome', 'The first slide')),
        'ppt/slides/slide2.xml': strToU8(slide('Plan', 'Ship it')),
    });
}

export function sha256(bytes: Uint8Array) {
    return createHash('sha256').update(bytes).digest('hex');
}

/* A solid-colour PNG, built by hand so the suite has no image dependency. */
function pngSquare(size: number, r: number, g: number, b: number) {
    const raw = Buffer.alloc((size * 3 + 1) * size);
    for (let y = 0; y < size; y++) {
        raw[y * (size * 3 + 1)] = 0;
        for (let x = 0; x < size; x++) {
            const offset = y * (size * 3 + 1) + 1 + x * 3;
            raw[offset] = r;
            raw[offset + 1] = g;
            raw[offset + 2] = b;
        }
    }
    const chunk = (type: string, data: Buffer) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(body) >>> 0);
        return Buffer.concat([length, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

function crc32(buffer: Buffer) {
    let crc = -1;
    for (const byte of buffer) {
        crc ^= byte;
        for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return ~crc;
}

/* The subjects of every message Mailpit holds for `email`, newest first. */
export async function mailSubjects(email: string) {
    return (await mailTo(email)).map((message) => message.subject.replace(/\s+/g, ' ').trim());
}

/*
 * In Shared with me: opens a share that waits for the person (from someone not in their
 * contacts, or whose signed succession this device has not followed), with its row's Open.
 * Listing alone pins nobody and follows nothing (docs/optional-verification.md 2.3, 6.4).
 */
export async function openWaiting(page: Page, text: string | RegExp) {
    const waiting = page.locator('[data-waiting="open"]').filter({ hasText: text }).first();
    await expect(waiting).toBeVisible({ timeout: 60_000 });
    await waiting.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(waiting).toHaveCount(0, { timeout: 60_000 });
}

/*
 * One of the app's modules as the browser fetches it: by its source path from the development
 * server (`/src/components/drive/viewers/pdf-viewer.tsx`), or as its chunk from a production build
 * (`/assets/pdf-viewer-<hash>.js`), which is what CI runs the suite against.
 */
export const appModule = (name: string) =>
    new RegExp(`/(${name}\\.tsx?|${name}-[\\w-]+\\.js)(\\?|$)`);

/*
 * A script's address without its query, from a request for one; null for anything else. WebKit
 * reports a module worker's own script as 'xhr', not 'script' (a CI trace showed the editor's
 * text-check worker fetched, 200, as xhr), so there an xhr for a script file counts as a script
 * too. Chromium reports it as 'script', and only that counts there.
 */
const scriptOf = (request: Request) => {
    const url = request.url().split('?')[0]!;
    const type = request.resourceType();
    if (type === 'script') return url;
    const webkit = test.info().project.use.browserName === 'webkit';
    return webkit && type === 'xhr' && /\.m?[jt]sx?$/.test(url) ? url : null;
};

/*
 * Every script `work` makes the page fetch (a worker's included), cached or not, and every worker
 * it starts: WebKit can start a worker from its memory cache with no request to see, but every
 * browser reports the worker itself (e2e/README.md, "Writing e2e for CI").
 */
export async function scriptsDuring(p: Page, work: () => Promise<unknown>) {
    const fetched = new Set<string>();
    const listen = (request: Request) => {
        const url = scriptOf(request);
        if (url) fetched.add(url);
    };
    const started = (worker: Worker) => {
        const url = worker.url();
        if (url.startsWith('http')) fetched.add(url.split('?')[0]!);
    };
    p.on('request', listen);
    p.on('worker', started);
    try {
        await work();
    } finally {
        p.off('request', listen);
        p.off('worker', started);
    }
    return fetched;
}

/*
 * A right-click as a person makes one: the release a moment after the press. Base UI closes a
 * context menu whose release the page handles more than 500 ms after its contextmenu event,
 * outside the menu: a press held and let go elsewhere. Playwright releases only once the page has
 * handled the press, and WebKit then runs Base UI's 500 ms timer before the release, so on a
 * runner that takes that long over the press (a CI trace showed WebKit busy 1.2 s) the menu
 * closes as it opens. A press the page saw as held is made again, up to three times; one it saw
 * as a click is never repeated, so a menu that fails to open on a click still fails the test.
 */
export async function rightClick(
    target: Locator,
    options: { position?: { x: number; y: number } } = {},
) {
    const page = target.page();
    const menuGone = () => expect(page.locator('[role=menu]')).toHaveCount(0, { timeout: 5_000 });
    for (let attempt = 1; ; attempt++) {
        await page.evaluate(() => {
            const press: { down?: number; up?: number } = {};
            (window as unknown as { e2ePress: typeof press }).e2ePress = press;
            const at = (key: 'down' | 'up') => () => (press[key] = performance.now());
            addEventListener('contextmenu', at('down'), { capture: true, once: true });
            addEventListener('mouseup', at('up'), { capture: true, once: true });
        });
        await target.click({ ...options, button: 'right' });
        const held = await page.evaluate(() => {
            const { down, up } = (window as unknown as { e2ePress: { down?: number; up?: number } })
                .e2ePress;
            return down === undefined || up === undefined ? 0 : up - down;
        });
        if (held < 500 || attempt === 3) return;
        // Still open: the release landed in it, and a hold changed nothing.
        if ((await page.locator('[role=menu][data-open]').count()) > 0) return;
        await menuGone();
    }
}

/*
 * A run cancelled once the server has its first file and the page doesn't know yet: nobody touched
 * what it made, so all of it is deleted forever, and nothing is left in the Trash. Held before the
 * run starts; `cancel` waits for the file, cancels and checks. A tool that changed what it made after
 * uploading it would fail this (packages/crypto/src/drive/made.ts).
 */
export async function holdFirstLanded(page: Page) {
    let land!: (made: { id: string; upload: string }) => void;
    const landed = new Promise<{ id: string; upload: string }>((resolve) => (land = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const complete = (url: URL) => /\/api\/drive\/uploads\/[^/]+\/complete$/.test(url.pathname);
    // The feed names the file before its own answer does, and is still bringing it in as the run is
    // cancelled: what it asks for from the completion on waits for the clean-up (`cancel`).
    const feed = (url: URL) => url.pathname.endsWith('/changes');
    const filing = (url: URL) => feed(url) && url.searchParams.has('limit');
    // The page's own poll, which hears of the file and asks for it.
    const polled: string[] = [];
    const poll = (response: Response) => {
        const url = new URL(response.url());
        if (feed(url) && !filing(url))
            void response.text().then(
                (page) => polled.push(page),
                () => {},
            );
    };
    page.on('response', poll);
    let bringIn!: () => void;
    const broughtIn = new Promise<void>((resolve) => (bringIn = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const earlier = new Set<Promise<unknown>>();
    await page.route(filing, async (route) => {
        if (first) {
            // Answered before the file is completed, so it can't name it.
            const answered = route
                .fetch()
                .then((response) => route.fulfill({ response }))
                .catch(() => {});
            earlier.add(answered);
            return answered;
        }
        held();
        await broughtIn;
        await route.continue().catch(() => {});
    });
    await page.route(complete, async (route) => {
        if (!first) return route.continue();
        first = false;
        await Promise.all(earlier);
        const response = await route.fetch();
        const answer = (await response.json()) as { node: { id: string } };
        const upload = new URL(route.request().url()).pathname.split('/').at(-2)!;
        land({ id: answer.node.id, upload });
        await released;
        await route.fulfill({ response }).catch(() => {});
    });
    return {
        async cancel(name: string) {
            const transfers = page.locator('section[aria-label=Transfers]');
            const { id, upload } = await landed;
            await expect
                .poll(() => polled.some((changes) => changes.includes(id)), { timeout: 30_000 })
                .toBe(true);
            await holding;
            page.off('response', poll);
            // That this upload is finished is told twice: to the queue as it cancels, then to the
            // clean-up, which goes on to the Trash at once. Another output's answers don't count.
            let told = 0;
            const cleaning = page.waitForResponse(
                (response) =>
                    new URL(response.url()).pathname.endsWith(`/uploads/${upload}/abort`) &&
                    response.status() === 409 &&
                    ++told === 2,
            );
            await transfers.getByRole('button', { name: `Cancel ${name}` }).click();
            await page.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
            await expect(page.getByRole('alertdialog')).toHaveCount(0);
            await cleaning;
            bringIn();
            await expect(transfers).toContainText(/Cancelled\. Nothing was saved\./, {
                timeout: 120_000,
            });
            release();
            await page.unrouteAll({ behavior: 'ignoreErrors' });
            const database = new SQL(e2eDatabase().url);
            try {
                // Itself, or the folder the run made around it, which takes it along.
                const [file] = await database`
                    with recursive up as (
                        select id, parent_id, purged_at from drive_nodes where id = ${id}
                        union all
                        select n.id, n.parent_id, n.purged_at
                        from drive_nodes n join up on n.id = up.parent_id
                    )
                    select bool_or(purged_at is not null) as gone from up`;
                expect(file.gone).toBe(true);
            } finally {
                await database.close();
            }
        },
    };
}
