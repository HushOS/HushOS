import { readFileSync } from 'node:fs';
import { expect, test, type Page, type Route } from '@playwright/test';
import {
    grip,
    newContext,
    newFolder,
    newLink,
    newPage,
    registerAccount,
    sampleFiles,
    sha256,
} from './helpers';

/*
 * One upload, two tabs. A copy saved from a link keeps its sealed bytes on the device, so any tab
 * could send it: the tab sending it holds a Web Lock on it, and the other waits for that tab to
 * close before it finishes the same upload.
 */

const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
/* What a page sends of an upload: its begins, and the requests to the store. */
function sendsOf(p: Page) {
    const sends = { begins: 0, parts: 0 };
    p.on('request', (request) => {
        const url = new URL(request.url());
        if (request.method() === 'POST' && url.pathname === '/api/drive/uploads') sends.begins++;
        if (request.method() === 'PUT' && url.port === '9000') sends.parts++;
    });
    return sends;
}
/* How many uploads a tab of this browser holds, and how many another waits for. */
const uploadLocks = (p: Page) =>
    p.evaluate(async () => {
        const { held = [], pending = [] } = await navigator.locks.query();
        const ours = (locks: LockInfo[]) =>
            locks.filter((lock) => lock.name?.startsWith('hushos-upload:')).length;
        return { held: ours(held), waiting: ours(pending) };
    });

test('a second tab leaves an upload to the tab sending it, and finishes it once that tab closes', async ({
    browser,
    browserName,
}) => {
    test.skip(browserName === 'webkit', 'Playwright’s WebKit keeps no copy’s bytes on the device');
    test.setTimeout(240_000);
    const samples = sampleFiles();
    const owner = await newPage(browser);
    await registerAccount(owner);
    await newFolder(owner);
    await owner.getByPlaceholder('Reports/2026').fill('Public');
    await owner.keyboard.press('Enter');
    await row(owner, 'Public').getByRole('link', { name: 'Public' }).click();
    await expect(owner).toHaveURL(/\/app\/drive\/f\//);
    await expect(
        owner.getByRole('navigation', { name: 'Folder path' }).getByRole('heading', { level: 1 }),
    ).toHaveText('Public');
    await owner.locator('input[type=file]').first().setInputFiles([samples.files.binary]);
    await expect(row(owner, 'payload.bin')).toBeVisible({ timeout: 90_000 });
    await owner.locator('[data-crumb-id]').first().click();
    await row(owner, 'Public').locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Share', exact: true }).click();
    const link = await newLink(owner);
    await owner.context().close();

    const context = await newContext(browser);
    const sending = await context.newPage();
    await registerAccount(sending);
    const first = sendsOf(sending);
    // The store answers no part until the sending tab is gone.
    let holding = true;
    const held: Route[] = [];
    await context.route(
        (url) => url.port === '9000',
        (route) =>
            holding && route.request().method() === 'PUT'
                ? void held.push(route)
                : route.continue(),
    );
    await sending.goto(link);
    await sending.getByRole('button', { name: 'Save a copy to My files' }).click();
    await expect.poll(() => held.length, { timeout: 60_000 }).toBe(1);

    const other = await context.newPage();
    const second = sendsOf(other);
    await other.goto('/app/drive');
    await expect(row(other, 'Public')).toBeVisible({ timeout: 60_000 });
    // It looked for unfinished uploads, found this one held, and waits for it.
    await expect
        .poll(() => uploadLocks(other), { timeout: 60_000 })
        .toEqual({ held: 1, waiting: 1 });
    expect(first).toEqual({ begins: 1, parts: 1 });
    expect(second).toEqual({ begins: 0, parts: 0 });

    await sending.close();
    // The same upload, from the bytes on the device: its part sent, nothing begun again.
    await expect.poll(() => second.parts, { timeout: 60_000 }).toBe(1);
    holding = false;
    await Promise.all(held.map((route) => route.continue().catch(() => {})));
    await expect
        .poll(() => uploadLocks(other), { timeout: 60_000 })
        .toEqual({ held: 0, waiting: 0 });
    expect(second).toEqual({ begins: 0, parts: 1 });

    await row(other, 'Public').getByRole('link', { name: 'Public' }).click();
    await expect(row(other, 'payload.bin')).toHaveCount(1, { timeout: 60_000 });
    await row(other, 'payload.bin').locator('button').first().click(grip);
    const [download] = await Promise.all([
        other.waitForEvent('download'),
        other.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    expect(sha256(readFileSync((await download.path())!))).toBe(samples.hashes.binary);
    await context.close();
});
