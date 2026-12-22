import { expect, test, type Page, type Route } from '@playwright/test';
import { familyItem, grip, newContext, newFolder, registerAccount } from './helpers';

/*
 * A family folder opens from this device's copy before the server is asked
 * (docs/family-fast-open-design.md): its rows show while the family's check is still out, nothing
 * on them acts until it answers, and the same rows then go on, nothing starting over. A check that
 * can't be asked leaves them, and says so; a person the server no longer lists sees none of it.
 */

const familiesOn = process.env.GROUPS_ENABLED !== 'false';
const FAMILY = 'Berg family';

const row = (page: Page, name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });
const marks = (page: Page, name: string) =>
    page.evaluate((mark) => performance.getEntriesByName(mark).length, name);
/* Everything the family's check asks of the server, and whether families are served at all. */
const CHECK = /\/api\/(groups|drive\/capabilities|drive\/spaces)(\/|\?|$)/;

test.describe.serial('a family folder opened again', () => {
    test.skip(!familiesOn, 'Families are off (GROUPS_ENABLED).');
    let page: Page;
    let folderUrl: string;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(300_000);
        page = await (await newContext(browser)).newPage();
        await registerAccount(page, 'Maya Berg');
        await page.goto('/app/family');
        await page
            .locator('[data-no-family]')
            .getByRole('button', { name: 'Create a family' })
            .click();
        const create = page.getByRole('dialog', { name: 'Create a family' });
        await create.getByLabel('Name').fill(FAMILY);
        await create.getByRole('button', { name: 'Create family' }).click();
        await expect(
            page.getByRole('heading', { level: 1, name: FAMILY, exact: true }),
        ).toBeVisible({ timeout: 90_000 });
        await familyItem(page).click();
        const area = page.locator('[data-area="Family"]');
        await expect(area).toHaveAttribute('data-area-write', 'writable', { timeout: 90_000 });
        await area.getByRole('link').click();
        await newFolder(page);
        await page.getByPlaceholder('Reports/2026').fill('Holidays');
        await page.keyboard.press('Enter');
        await expect(row(page, 'Holidays')).toBeVisible({ timeout: 60_000 });
        folderUrl = page.url();
        // An open that got through once: its pull ends under an accepted check, and the keys are kept.
        await page.reload();
        await expect.poll(() => marks(page, 'open:family-ready'), { timeout: 90_000 }).toBe(1);
        await expect(row(page, 'Holidays')).toBeVisible();
        await kept();
    });

    /* What the next launch draws from is on the disk: the folder's key, and its rows as a whole pull left them. */
    async function kept() {
        await expect
            .poll(
                () =>
                    page.evaluate(async () => {
                        const all = (name: string, store: string) =>
                            new Promise<Record<string, unknown>[]>((resolve, reject) => {
                                const open = indexedDB.open(name);
                                open.onerror = () => reject(open.error);
                                open.onsuccess = () => {
                                    const read = open.result
                                        .transaction(store)
                                        .objectStore(store)
                                        .getAll();
                                    read.onsuccess = () => {
                                        open.result.close();
                                        resolve(read.result);
                                    };
                                };
                            });
                        const names = (await indexedDB.databases()).map(({ name }) => name!);
                        const groups = names.find((name) => name === 'hushos-groups');
                        const mirror = names.find((name) =>
                            name.startsWith('hushos-drive-mirror:'),
                        );
                        if (!groups || !mirror) return `no database: ${names.join(' ')}`;
                        const states = await all(groups, 'states');
                        const cursors = await all(mirror, 'cursors');
                        return (
                            states.some((state) => (state.keys as unknown[])?.length) &&
                            cursors.some((cursor) => cursor.confirmed === true)
                        );
                    }),
                { timeout: 60_000 },
            )
            .toBe(true);
    }

    test('its rows show before the family’s check answers, act on nothing, and are the same rows after', async () => {
        const held: Route[] = [];
        let answer = false;
        await page.route(CHECK, (route) => {
            if (answer) return route.continue();
            held.push(route);
        });
        await page.reload();
        const folder = row(page, 'Holidays');
        await expect(folder).toBeVisible({ timeout: 60_000 });
        expect(held.length).toBeGreaterThan(0);
        expect(await marks(page, 'open:family-rows')).toBe(1);
        expect(await marks(page, 'open:family-ready')).toBe(0);
        await expect(familyItem(page)).toContainText(FAMILY);
        // For showing only: nothing in the list takes a click or a key.
        await expect(page.locator('[inert]').filter({ has: folder })).toHaveCount(1);
        await folder.evaluate((element) => ((element as { drawn?: true }).drawn = true));

        answer = true;
        for (const route of held) await route.continue();
        await expect.poll(() => marks(page, 'open:family-ready'), { timeout: 90_000 }).toBe(1);
        expect(await folder.evaluate((element) => (element as { drawn?: true }).drawn)).toBe(true);
        await expect(async () => {
            await folder.locator('button').first().click(grip);
            await expect(folder).toHaveAttribute('aria-selected', 'true', { timeout: 1_000 });
        }).toPass({ timeout: 30_000 });
        await page.unroute(CHECK);
    });

    test('opened from Home it is drawn by the app’s own check, and nothing acts until the page’s answers', async () => {
        await page.goto('/app');
        await expect(familyItem(page)).toBeVisible({ timeout: 60_000 });
        // The app-wide check, and the opening of the folders it found, are through.
        await page.waitForLoadState('networkidle');
        const held: Route[] = [];
        let answer = false;
        await page.route(/\/api\/groups\/[^/]+\/rosters/, (route) => {
            if (answer) return route.continue();
            held.push(route);
        });
        await familyItem(page).click();
        const area = page.locator('[data-area="Family"]');
        await expect(area).toBeVisible();
        await expect.poll(() => held.length).toBeGreaterThan(0);
        await expect(page.getByRole('button', { name: 'New family folder' })).toHaveCount(0);
        await expect(area.getByRole('button', { name: 'More for Family' })).toHaveCount(0);
        await area.getByRole('link').click();
        const folder = row(page, 'Holidays');
        await expect(folder).toBeVisible();
        const inert = page.locator('[inert]').filter({ has: folder });
        await expect(inert).toHaveCount(1);
        await page.keyboard.press('Shift+N');
        await expect(page.getByPlaceholder('Reports/2026')).toHaveCount(0);

        answer = true;
        for (const route of held) await route.continue();
        await expect(inert).toHaveCount(0, { timeout: 60_000 });
        await page.unrouteAll({ behavior: 'ignoreErrors' });
    });

    test('a check that can’t be asked leaves the rows, and says so until it answers', async () => {
        await page.route(CHECK, (route) => route.abort());
        await page.goto(folderUrl);
        await expect(row(page, 'Holidays')).toBeVisible({ timeout: 60_000 });
        const alert = page.getByText(`Couldn’t check ${FAMILY}`);
        await expect(alert).toBeVisible({ timeout: 60_000 });
        await expect(row(page, 'Holidays')).toBeVisible();
        await page.unroute(CHECK);
        await page.getByRole('button', { name: 'Try again' }).click();
        await expect(alert).toHaveCount(0, { timeout: 60_000 });
        await expect.poll(() => marks(page, 'open:family-ready'), { timeout: 90_000 }).toBe(1);
        await expect(row(page, 'Holidays')).toBeVisible();
    });

    test('a family the server lists no more takes its rows away', async () => {
        await page.route(/\/api\/groups(\?|$)/, async (route) => {
            await new Promise((resolve) => setTimeout(resolve, 1_500));
            // One asked for by the page before the reload is answered to nobody.
            await route.fulfill({ json: { groups: [] } }).catch(() => {});
        });
        await page.reload();
        await expect(row(page, 'Holidays')).toBeVisible({ timeout: 60_000 });
        await expect(page).toHaveURL(/\/app\/family$/, { timeout: 60_000 });
        await expect(row(page, 'Holidays')).toHaveCount(0);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
});
