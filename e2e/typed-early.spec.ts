import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Browser, type Page } from '@playwright/test';
import {
    hydrated,
    isHydrated,
    newPage,
    PASSWORD,
    registerAccount,
    signupCode,
    verificationLink,
} from './helpers';

/*
 * The forms the server draws can be filled in before the page's script is there. Whatever is in
 * the boxes when it comes is the form's: one Enter then goes on with it. An Enter pressed before
 * that sends nothing, then or later. (That the browser sends nothing itself is in csp.spec.ts.)
 */

/*
 * The browser as `page` left it, its cookies with it, and none of the scripts it has loaded: on a
 * reload WebKit takes those from its memory, past `page.route`, and nothing would be held.
 */
async function secondVisit(browser: Browser, page: Page) {
    const storageState = await page.context().storageState();
    await page.context().close();
    return newPage(browser, { storageState });
}

/* The page's script, on its way until it is let go. */
async function holdScript(page: Page) {
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    await page.route('**/*', async (route) => {
        if (route.request().resourceType() === 'script') await held;
        await route.fallback();
    });
    return letGo;
}

/*
 * Fills the boxes in with the script held, presses Enter in the last, then lets the script go:
 * each box still says what was typed, and nothing went to the server by itself.
 */
async function typedEarly(page: Page, open: () => Promise<unknown>, boxes: [string, string][]) {
    const letGo = await holdScript(page);
    await open();
    for (const [name, text] of boxes) await page.locator(`input[name=${name}]`).fill(text);
    const last = page.locator(`input[name=${boxes.at(-1)![0]}]`);
    const sent: string[] = [];
    page.on('request', (request) => {
        if (request.method() === 'POST') sent.push(new URL(request.url()).pathname);
    });
    expect(await isHydrated(last), 'the script is held before the Enter').toBe(false);
    await last.press('Enter');
    expect(await isHydrated(last), 'and still held after it').toBe(false);
    letGo();
    await hydrated(last);
    await page.waitForLoadState('networkidle');
    for (const [name, text] of boxes)
        await expect(page.locator(`input[name=${name}]`)).toHaveValue(text);
    expect(sent).toEqual([]);
    return last;
}

test('sign-in: the email and password typed before the script came sign in with one Enter', async ({
    browser,
}) => {
    test.setTimeout(240_000);
    const first = await newPage(browser);
    const { email } = await registerAccount(first);
    await first.context().close();
    const page = await newPage(browser);
    const last = await typedEarly(page, () => page.goto('/login', { waitUntil: 'commit' }), [
        ['email', email],
        ['password', PASSWORD],
    ]);
    await last.press('Enter');
    await expect(page).toHaveURL(/\/app\/?$/, { timeout: 60_000 });
    await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible({
        timeout: 60_000,
    });
    await page.context().close();
});

/*
 * HushOS over a slow connection: `path`'s page comes without its last lines, the tag of its main
 * script with them, until it is let go. A server of its own, because `page.route` answers whole.
 */
async function slowPage(hushos: string, path: string) {
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const serve = async (url: string, response: ServerResponse) => {
        const answer = await fetch(new URL(url, hushos));
        const body = Buffer.from(await answer.arrayBuffer());
        response.statusCode = answer.status;
        // The body is no longer compressed, and Node says its length.
        for (const [name, value] of answer.headers)
            if (!/^(content-encoding|content-length|transfer-encoding|connection)$/.test(name))
                response.setHeader(name, value);
        if (url !== path) return response.end(body);
        const end = body.indexOf('<script type="module"');
        if (end < 0) throw new Error('The page has no main script.');
        response.write(body.subarray(0, end));
        await held;
        response.end(body.subarray(end));
    };
    const server = createServer((request, response) => void serve(request.url!, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://localhost:${port}${path}`, letGo, close: () => server.close() };
}

test('sign-in: an Enter while the page is still arriving leaves it alive, with what was typed', async ({
    browser,
    baseURL,
}) => {
    const slow = await slowPage(baseURL!, '/login');
    const page = await newPage(browser);
    await page.goto(slow.url, { waitUntil: 'commit' });
    await page.locator('input[name=email]').fill('early@hushos.local');
    const password = page.locator('input[name=password]');
    await password.fill(PASSWORD);
    await password.press('Enter', { noWaitAfter: true });
    // Chromium gives the rest of the page up when a submission starts, if only to be blocked.
    expect(await page.evaluate(() => document.readyState)).toBe('loading');
    slow.letGo();
    await hydrated(password);
    await expect(page.locator('input[name=email]')).toHaveValue('early@hushos.local');
    await expect(password).toHaveValue(PASSWORD);
    await page.context().close();
    slow.close();
});

test('sign-up: the email, then the name and password, typed before the script came', async ({
    browser,
}) => {
    test.setTimeout(240_000);
    const page = await newPage(browser);
    const email = `e2e-early-${Date.now()}@hushos.local`;
    const last = await typedEarly(page, () => page.goto('/register', { waitUntil: 'commit' }), [
        ['email', email],
    ]);
    await last.press('Enter');
    await expect(page.getByRole('heading', { name: 'Enter the code' })).toBeVisible();
    await page.getByLabel('Code from the email').fill(await signupCode(email));
    await expect(page).toHaveURL(/\/register\/complete/, { timeout: 60_000 });
    await hydrated(page.locator('input[name=name]'));
    // Opened again, the page comes from the server with its form.
    const again = await secondVisit(browser, page);
    const password = await typedEarly(
        again,
        () => again.goto('/register/complete', { waitUntil: 'commit' }),
        [
            ['name', 'Early Typer'],
            ['password', PASSWORD],
        ],
    );
    await password.press('Enter');
    await expect(again).toHaveURL(/\/setup\/recovery-key/, { timeout: 120_000 });
    await again.context().close();
});

test('reset: the email typed, and the recovery kit chosen, before the script came', async ({
    browser,
}, info) => {
    test.setTimeout(240_000);
    const first = await newPage(browser);
    const { email } = await registerAccount(first);
    await first.goto('/app/recovery-key', { waitUntil: 'networkidle' });
    const [download] = await Promise.all([
        first.waitForEvent('download'),
        first.getByRole('button', { name: 'Download kit' }).click(),
    ]);
    const kit = info.outputPath('hushos-recovery-kit.txt');
    await download.saveAs(kit);
    await first.context().close();

    const page = await newPage(browser);
    const last = await typedEarly(page, () => page.goto('/recover', { waitUntil: 'commit' }), [
        ['email', email],
    ]);
    await last.press('Enter');
    await expect(page.getByText('Check your inbox')).toBeVisible({ timeout: 60_000 });
    const link = new URL(await verificationLink(email, '/recover/complete'));
    await page.goto(link.pathname + link.search + link.hash);
    await expect(page.getByRole('heading', { name: 'Use your recovery kit' })).toBeVisible({
        timeout: 60_000,
    });
    const again = await secondVisit(browser, page);
    const letGo = await holdScript(again);
    await again.goto('/recover/complete', { waitUntil: 'commit' });
    const file = again.locator('input[type=file]');
    await file.setInputFiles(kit);
    expect(await isHydrated(file), 'the script is held while the kit is chosen').toBe(false);
    letGo();
    await expect(again.getByText('24 of 24 words read')).toBeVisible({ timeout: 60_000 });
    await again.context().close();
});
