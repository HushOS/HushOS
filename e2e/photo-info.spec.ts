import { join } from 'node:path';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { appModule, grip, newContext, registerAccount, rightClick } from './helpers';

/*
 * Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): a folded section
 * that fetches nothing until it is opened and then shows what the photo says of itself, a place it
 * can't read said so rather than left out; Open in Maps is a plain link whose address is the point and
 * nothing else, and no map host hears anything before it is pressed; the viewer opens the same Info
 * from its menu; a photo saved without its details has none.
 */

test.describe.configure({ mode: 'serial' });

const IMAGES = join(__dirname, 'fixtures/images');
const FILES = ['edit/details/camera.jpg', 'edit/location/xmp-gps.jpg', 'edit/location/plain.webp'];
const MAP =
    'https://www.openstreetmap.org/?mlat=51.507361&mlon=-0.127500#map=16/51.507361/-0.127500';

let context: BrowserContext;
let page: Page;
/* Every address the page asked for. */
const asked: string[] = [];
const row = (name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });
const panel = () => page.locator('[data-details]');
const section = (within: Locator) => within.locator('[data-info="photo"]');
const summary = (within: Locator) => section(within).locator('summary');
const rows = (within: Locator) =>
    section(within)
        .locator('dl')
        .evaluate((list) =>
            Object.fromEntries(
                [...list.querySelectorAll('dt')].map((term) => [
                    term.textContent,
                    term.nextElementSibling?.textContent,
                ]),
            ),
        );
const hosts = () => [...new Set(asked.map((address) => new URL(address).host))].sort();
let known: string[] = [];
/* Parts of files fetched from the store. */
const fetched = () => asked.filter((address) => /\/ws\/[\w-]+\/[\w-]+\?/.test(address)).length;

test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    context = await newContext(browser, { permissions: ['clipboard-read', 'clipboard-write'] });
    page = await context.newPage();
    context.on('request', (request) => asked.push(request.url()));
    await registerAccount(page);
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles(FILES.map((file) => join(IMAGES, file)));
    for (const name of ['camera.jpg', 'xmp-gps.jpg', 'plain.webp'])
        await expect(row(name)).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click({ timeout: 60_000 });
});

test.afterAll(async () => {
    await context?.close();
});

async function openInfo(name: string) {
    await page.keyboard.press('Escape');
    await rightClick(row(name), grip);
    await page.getByRole('menuitem', { name: /^Info/ }).click();
    await expect(panel().getByRole('heading', { name, exact: true })).toBeVisible();
}

test('nothing is fetched for it until it is opened, then it says what the photo says', async () => {
    await openInfo('camera.jpg');
    await expect(summary(panel())).toHaveText('Photo details');
    // Info's own look at the picture (and the thumbnails) have arrived: from here only the section
    // asks for anything, and it doesn't until it is opened.
    await expect(panel().locator('img')).toBeVisible();
    let before = -1;
    await expect(async () => {
        before = fetched();
        await page.waitForTimeout(2_000);
        expect(fetched()).toBe(before);
    }).toPass({ timeout: 60_000 });
    expect(
        asked.filter((address) => appModule('photo-details').test(new URL(address).pathname)),
    ).toEqual([]);

    known = hosts();
    await summary(panel()).click();
    await expect(section(panel())).toContainText('Camera');
    expect(fetched()).toBeGreaterThan(before);
    expect(await rows(panel())).toEqual({
        Taken: expect.stringMatching(/^30 Nov 2026, (16:20|4:20\sPM) \(UTC\+01:00\)$/),
        Camera: 'HushCanaryCam HushCanaryModel',
        Lens: 'Back camera 6.765mm f/1.78',
        Exposure: '1/250 s · f/1.8 · ISO 64 · 6.8 mm',
        Dimensions: '192 × 128',
        Software: '17.5.1',
        Author: 'Jamie',
        Copyright: 'Jamie Doe, Harbour Weekly',
        Caption: 'Two boats at the harbour',
        Location: '51.507361, -0.127500',
    });
});

test('Open in Maps is a plain link to the point, and no map hears of it before it is pressed', async () => {
    const link = section(panel()).getByRole('link', { name: 'Open in Maps' });
    await expect(link).toHaveAttribute('href', MAP);
    await section(panel()).getByRole('button', { name: 'Copy location' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('51.507361, -0.127500');
    await link.hover();
    await expect(page.getByText('Open in Maps (openstreetmap.org)')).toBeVisible();
    // The app and the store, as before the section was opened, and nobody else.
    expect(hosts()).toEqual(known);

    let headers: Record<string, string> = {};
    await context.route('https://www.openstreetmap.org/**', async (route) => {
        headers = await route.request().allHeaders();
        await route.fulfill({ contentType: 'text/html', body: '<p>map</p>' });
    });
    const [map] = await Promise.all([context.waitForEvent('page'), link.click()]);
    await expect(map.getByText('map')).toBeVisible();
    expect(map.url()).toBe(MAP);
    expect(headers.referer).toBeUndefined();
    expect(await map.evaluate(() => window.opener === null && document.referrer === '')).toBe(true);
    await map.close();
    await context.unroute('https://www.openstreetmap.org/**');
});

test('another item starts closed; a place that can’t be read is said, and one with nothing says so', async () => {
    await row('xmp-gps.jpg').locator('button').first().click(grip);
    await openInfo('xmp-gps.jpg');
    await expect(section(panel())).not.toHaveAttribute('open');
    await summary(panel()).click();
    await expect(section(panel())).toContainText('Location');
    expect(await rows(panel())).toEqual({
        Dimensions: '96 × 64',
        Location: 'This photo may hold a location HushOS can’t read',
    });
    await expect(section(panel()).getByRole('link')).toHaveCount(0);

    await openInfo('plain.webp');
    await summary(panel()).click();
    await expect(section(panel())).toContainText('No other photo details.');
    expect(await rows(panel())).toEqual({ Dimensions: '96 × 64' });
});

test('a read that fails says why, and Try again reads it', async () => {
    await openInfo('camera.jpg');
    await page.route('**/api/drive/versions/*/url*', (route) => route.abort());
    await summary(panel()).click();
    const again = section(panel()).getByRole('button', { name: 'Try again' });
    await expect(again).toBeVisible({ timeout: 60_000 });
    await page.unroute('**/api/drive/versions/*/url*');
    await again.click();
    await expect(section(panel())).toContainText('HushCanaryCam', { timeout: 60_000 });
});

test('the viewer’s menu opens the same Info over it, and a photo saved without its details has none', async () => {
    await page.keyboard.press('Escape');
    await rightClick(row('camera.jpg'), grip);
    await page.getByRole('menuitem', { name: /^Preview/ }).click();
    const viewer = page.getByRole('dialog', { name: 'camera.jpg' });
    await viewer.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Info/ }).click();
    const info = page.getByRole('dialog').filter({ has: page.locator('[data-info="photo"]') });
    await summary(info).click();
    await expect(section(info)).toContainText('HushCanaryCam');
    await info.getByRole('button', { name: 'Done' }).click();

    await viewer.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.locator('[data-image-stage]')).toBeVisible({ timeout: 60_000 });
    await viewer.getByRole('button', { name: 'More', exact: true }).click();
    await page
        .getByRole('menuitemcheckbox', { name: 'Remove location and camera details' })
        .click();
    await page.keyboard.press('Escape');
    await viewer.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(viewer.locator('header')).toContainText('Saved', { timeout: 60_000 });
    await viewer.getByRole('button', { name: 'Close preview' }).click();
    await page.getByRole('button', { name: 'Clear finished' }).click();
    await openInfo('camera.jpg');
    await summary(panel()).click();
    await expect(section(panel())).toContainText('No other photo details.', { timeout: 60_000 });
    expect(await rows(panel())).toEqual({ Dimensions: '192 × 128' });
});
