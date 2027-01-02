import { join } from 'node:path';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
    addContact,
    grip,
    newContext,
    newPage,
    PASSWORD,
    registerAccount,
    rightClick,
    scriptsDuring,
    shareWith,
} from './helpers';

/*
 * Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): a folded section
 * that fetches nothing until it is opened and then shows what the photo says of itself, a place it
 * can't read said so rather than left out; Open in Maps is a plain link whose address is the point and
 * nothing else, and no map host hears anything before it is pressed; the viewer opens the same Info
 * from its menu, a photo shared with someone too; an account locked while a photo is read shows nothing of
 * it; a photo saved without its details has none.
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
    context = await newContext(browser);
    page = await context.newPage();
    // The preload after an unlock (lib/viewers/preload.ts) never gets its turn: what Info needs is there without it.
    await page.addInitScript(() => {
        window.requestIdleCallback = () => 0;
    });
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
    // Its code came with Info's: opening the section asks for none, which would say that a photo was looked
    // into, though no viewer's was fetched yet.
    await expect(page.locator('html[data-viewers-preloaded]')).toHaveCount(0);
    known = hosts();
    const scripts = await scriptsDuring(page, async () => {
        await summary(panel()).click();
        await expect(section(panel())).toContainText('Camera');
    });
    expect([...scripts]).toEqual([]);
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

test('Open in Maps is a plain link to the point, and no map hears of it before it is pressed', async ({
    browserName,
}) => {
    const link = section(panel()).getByRole('link', { name: 'Open in Maps' });
    await expect(link).toHaveAttribute('href', MAP);
    // WebKit can't grant clipboard permissions: what was copied is read back where it can be.
    const reads = browserName !== 'webkit';
    if (reads) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await section(panel()).getByRole('button', { name: 'Copy location' }).click();
    if (reads)
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
            '51.507361, -0.127500',
        );
    // Said without the coordinates: the toast outlives the section, and a lock.
    const toast = page.locator('[data-slot=toast]').filter({ hasText: 'Location copied' });
    await expect(toast).toBeVisible();
    await expect(toast).not.toContainText('51.5');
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

test('an account locked while a photo is being read shows nothing of it, then or after the unlock', async () => {
    await openInfo('camera.jpg');
    const held = Promise.withResolvers<void>();
    const asking = page.waitForRequest('**/api/drive/versions/*/url*');
    await page.route('**/api/drive/versions/*/url*', async (route) => {
        await held.promise;
        await route.continue().catch(() => {});
    });
    const failures: string[] = [];
    page.on('pageerror', (error) => failures.push(error.message));
    await summary(panel()).click();
    await asking;
    await expect(section(panel())).toContainText('Reading photo details');
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Lock on this browser' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Lock', exact: true }).click();
    await expect(
        page.getByRole('heading', { level: 1, name: 'HushOS is locked here' }),
    ).toBeVisible();
    // The answer comes now: to nobody.
    held.resolve();
    await page.unroute('**/api/drive/versions/*/url*');
    const before = fetched();
    await page.waitForTimeout(1_000);
    expect(fetched()).toBe(before);
    expect(await page.locator('html').textContent()).not.toContain('HushCanaryCam');
    await page.locator('input[autocomplete=current-password]').fill(PASSWORD);
    await page.locator('input[autocomplete=current-password]').press('Enter');
    await expect(row('camera.jpg')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('HushCanaryCam')).toHaveCount(0);
    expect(failures).toEqual([]);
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

test('a photo opened from Shared with me has Info in its viewer too', async ({ browser }) => {
    test.setTimeout(180_000);
    const guest = await newPage(browser);
    const { email } = await registerAccount(guest);
    await page.goto('/app/contacts');
    await addContact(page, email);
    await page.goto('/app/drive');
    await rightClick(row('xmp-gps.jpg'), grip);
    await page.getByRole('menuitem', { name: 'Share', exact: true }).click();
    await shareWith(page, /E2E Tester/);
    // Their row in the dialog comes once the share is made; "Can view" alone is there before it.
    await expect(page.locator(`[data-slot=dialog-content] [data-share="${email}"]`)).toContainText(
        'Can view',
        { timeout: 60_000 },
    );
    await guest.goto('/app/shared');
    await guest
        .locator('[data-shared="xmp-gps.jpg"]')
        .getByRole('button', { name: 'xmp-gps.jpg', exact: true })
        .click({ timeout: 60_000 });
    const viewer = guest.getByRole('dialog', { name: 'xmp-gps.jpg' });
    await viewer.getByRole('button', { name: 'More', exact: true }).click();
    await guest.getByRole('menuitem', { name: /^Info/ }).click();
    const info = guest.getByRole('dialog').filter({ has: guest.locator('[data-info="photo"]') });
    await summary(info).click();
    await expect(section(info)).toContainText('This photo may hold a location', {
        timeout: 60_000,
    });
    await guest.context().close();
});
