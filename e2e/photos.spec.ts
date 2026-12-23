import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { newContext, registerAccount } from './helpers';
import { photoTaken } from './photo-files';

/*
 * Photos (docs/photos-design.md 4.1, 4.4): pictures by the month their camera says, whatever folder they are
 * in, and no other file; the viewer goes through them in that order and back to the one that was open; the
 * date's handle goes to a month with the keyboard alone. Dragging selects, and the page scrolls along. What is
 * drawn before the drive is open never outlives it: a photo moved to the Trash in another tab goes from the
 * page. The small pictures are kept sealed on the device, so a second visit asks the store for none, and a
 * sign-out leaves none.
 */

test.describe.configure({ mode: 'serial' });

const MONTHS = ['June 2024', 'March 2024', 'August 2021', 'December 2012'];
/* Newest first, as the page has them: two photos of each month, the later one first. */
const TAKEN = [
    ['tram.jpg', '2024:06:14 18:30:00'],
    ['belem.jpg', '2024:06:02 09:00:00'],
    ['coast.jpg', '2024:03:20 12:00:00'],
    ['nata.jpg', '2024:03:01 00:10:00'],
    ['harbour.jpg', '2021:08:31 23:50:00'],
    ['fado.jpg', '2021:08:09 21:00:00'],
    ['bridge.jpg', '2012:12:25 10:00:00'],
    ['cloister.jpg', '2012:12:24 10:00:00'],
] as const;
const STORE = 'hushos-photo-thumbnails';
const SCREEN = { width: 700, height: 420 };

let context: BrowserContext;
let page: Page;
/* Parts of files fetched from the store. */
let fetched = 0;
const tiles = (at: Page) => at.getByRole('region', { name: 'Photos' }).locator('[data-photo]');
/* Each has its picture once it's on the screen; only what is near it is asked for. */
async function pictures() {
    for (let photo = 0; photo < TAKEN.length; photo++) {
        const tile = tiles(page).nth(photo);
        await tile.scrollIntoViewIfNeeded();
        await expect(tile.locator('img')).toBeVisible({ timeout: 60_000 });
    }
    await tiles(page).first().scrollIntoViewIfNeeded();
}
const row = (name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });

test.beforeAll(async ({ browser, request }) => {
    test.setTimeout(180_000);
    const answer = await request.get('/api/drive/capabilities', {
        headers: { 'HushOS-Client': 'web/1' },
    });
    test.skip(((await answer.json()) as { photos?: boolean }).photos !== true, 'Photos is off');
    // Four months of two photos, three to a row, are more than two screens here: the handle is there.
    context = await newContext(browser, { viewport: SCREEN });
    context.on('request', (asked) => {
        if (/\/ws\/[\w-]+\/[\w-]+\?/.test(asked.url()) && asked.method() === 'GET') fetched++;
    });
    page = await context.newPage();
    await registerAccount(page);
    // The last in the order goes up first: what the page shows is no order of arrival.
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles([
            { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a photo') },
            ...[...TAKEN].reverse().map(([name, taken]) => ({
                name,
                mimeType: 'image/jpeg',
                buffer: photoTaken(name, taken),
            })),
        ]);
    for (const [name] of TAKEN) await expect(row(name)).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Clear finished' }).click({ timeout: 60_000 });
});

test.afterAll(async () => {
    await context?.close();
});

test('shows pictures by the month the camera says, and no other file', async () => {
    await page.goto('/app/photos');
    await expect(tiles(page)).toHaveCount(TAKEN.length, { timeout: 60_000 });
    await expect(page.getByRole('region', { name: 'Photos' }).getByRole('heading')).toHaveText(
        MONTHS,
    );
    await expect(tiles(page).first()).toHaveAccessibleName(/14 June 2024|June 14, 2024/);
    await expect(tiles(page).last()).toHaveAccessibleName(/24 December 2012|December 24, 2012/);
    await pictures();
    expect(fetched).toBeGreaterThan(0);
});

test('the viewer goes through them in that order, and closes on the photo it was opened from', async () => {
    const second = tiles(page).nth(1);
    await second.click();
    const viewer = page.getByRole('dialog');
    await expect(viewer.getByText('belem.jpg')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(viewer.getByText('coast.jpg')).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(viewer.getByText('belem.jpg')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(second).toBeFocused();
});

test('photos are selected by dragging, past the edge of the screen and back, and go to the Trash together', async () => {
    const all = tiles(page);
    // Its check is there once the mouse is over it.
    await all.first().hover();
    const check = (await all.first().locator('xpath=..').getByRole('checkbox').boundingBox())!;
    const from = { x: check.x + check.width / 2, y: check.y + check.height / 2 };
    const said = page.getByText(/^\d selected$/).filter({ visible: true });
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    // Held at the foot of the screen, the page goes on to its last photo by itself; at the top, back again.
    await page.mouse.move(SCREEN.width - 20, SCREEN.height - 2, { steps: 5 });
    await expect(said.first()).toHaveText(`${TAKEN.length} selected`, { timeout: 20_000 });
    await expect(all.last()).toBeInViewport();
    await page.mouse.move(from.x, 2, { steps: 5 });
    await expect(said.first()).toHaveText('1 selected', { timeout: 20_000 });
    await page.mouse.up();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await page.keyboard.press('Shift+ArrowRight');
    await expect(all.nth(1)).toBeFocused();
    await expect(all.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Delete');
    const toast = page.getByText('2 items moved to Trash');
    await expect(toast).toBeVisible();
    await expect(all).toHaveCount(TAKEN.length - 2);
    await expect(all.first()).toBeFocused();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(all).toHaveCount(TAKEN.length, { timeout: 60_000 });
    await page.keyboard.press('Escape');
    await expect(all.first()).not.toHaveAttribute('aria-pressed');
});

test('the date goes to a month with the keyboard alone, and shows only while it’s used', async () => {
    const date = page.getByRole('slider', { name: 'Date' });
    await date.focus();
    await page.keyboard.press('End');
    await expect(date).toHaveAttribute('aria-valuetext', MONTHS.at(-1)!);
    await expect(page.getByRole('heading', { name: MONTHS.at(-1) })).toBeInViewport();
    await expect(tiles(page).first()).not.toBeInViewport();
    await page.keyboard.press('Home');
    await expect(date).toHaveAttribute('aria-valuetext', MONTHS[0]!);
    await expect(tiles(page).first()).toBeInViewport();
    const shown = () =>
        date.evaluate((input) => Number(getComputedStyle(input.parentElement!).opacity));
    await expect.poll(shown).toBe(1);
    await date.blur();
    await expect.poll(shown, { timeout: 10_000 }).toBe(0);
    // Unseen, it takes no click from what is under it, also where a mouse at the edge shows it.
    await page.setViewportSize({ width: 800, height: 420 });
    await expect(date).toBeAttached();
    expect(
        await date.evaluate((input) => {
            const handle = input.parentElement!;
            return [handle, ...handle.querySelectorAll('span')].some((part) => {
                const { left, top, width, height } = part.getBoundingClientRect();
                return handle.contains(
                    document.elementFromPoint(left + width / 2, top + height / 2),
                );
            });
        }),
    ).toBe(false);
    await page.setViewportSize(SCREEN);
});

test('a second visit takes the small pictures from this device', async () => {
    // Kept behind the page's back: wait until each is.
    await expect
        .poll(() =>
            page.evaluate(async (name) => {
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const opening = indexedDB.open(name);
                    opening.addEventListener('success', () => resolve(opening.result));
                    opening.addEventListener('error', () => reject(opening.error));
                });
                const store = 'thumbnails';
                const count = await new Promise<number>((resolve) => {
                    const counting = db.transaction(store).objectStore(store).count();
                    counting.addEventListener('success', () => resolve(counting.result));
                });
                db.close();
                return count;
            }, STORE),
        )
        .toBeGreaterThanOrEqual(TAKEN.length);
    fetched = 0;
    await page.reload();
    await expect(tiles(page)).toHaveCount(TAKEN.length, { timeout: 60_000 });
    await pictures();
    expect(fetched).toBe(0);
});

test('a photo moved to the Trash in another tab goes, and an address that opens it opens nothing', async () => {
    const id = await tiles(page).nth(2).getAttribute('data-photo');
    const other = await context.newPage();
    await other.goto('/app/drive');
    const coast = other
        .locator('[data-node-id]')
        .filter({ has: other.getByText('coast.jpg', { exact: true }) });
    await coast.click({ position: { x: 16, y: 12 } });
    await other.keyboard.press('Delete');
    await expect(coast).toHaveCount(0);
    await other.close();
    await expect(tiles(page)).toHaveCount(TAKEN.length - 1, { timeout: 90_000 });
    await expect(page.locator(`[data-photo="${id}"]`)).toHaveCount(0);
    await page.goto(`/app/photos?preview=${id}`);
    await expect(tiles(page)).toHaveCount(TAKEN.length - 1, { timeout: 60_000 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('a video says how long it is', async () => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/app/drive');
    const clip = readFileSync(join(import.meta.dirname, 'fixtures', 'media', 'clip.webm'));
    await page
        .locator('input[type=file]')
        .first()
        .setInputFiles({ name: 'clip.webm', mimeType: 'video/webm', buffer: clip });
    await expect(row('clip.webm')).toBeVisible({ timeout: 60_000 });
    await page.goto('/app/photos');
    const video = tiles(page).and(page.getByRole('button', { name: /^Video/ }));
    await expect(video).toHaveAccessibleName(/, 0:01$/, { timeout: 60_000 });
});

test('nothing of it is left after a sign-out', async () => {
    // The menu is in the sidebar, which a narrow page folds away.
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/login/, { timeout: 60_000 });
    await expect
        .poll(() =>
            page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name)),
        )
        .not.toContain(STORE);
});
