import { expect, test, type Page } from '@playwright/test';
import { familyItem, newFolder, newPage, registerAccount } from './helpers';

/*
 * A folder opens without a flash: from the click on, every animation frame has a path line at one
 * height, and rows are opaque from the first frame they are in. The page samples itself, so one
 * frame of anything else fails. In My files, in a family folder, and going back.
 */

type Frame = { url: string; top: number | null; rows: number; opacity: number };

const row = (page: Page, name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });

/* What every frame shows while `act` opens the folder holding `inside`, from its first frame there. */
async function opening(page: Page, act: () => Promise<unknown>, inside: string) {
    await page.evaluate(() => {
        const w = window as unknown as { __frames: unknown[]; __sampling: boolean };
        w.__frames = [];
        w.__sampling = true;
        const opacity = (element: Element) => {
            let value = 1;
            for (let at: Element | null = element; at; at = at.parentElement)
                value *= Number(getComputedStyle(at).opacity);
            return value;
        };
        const sample = () => {
            if (!w.__sampling) return;
            const path = document.querySelector('nav[aria-label="Folder path"]');
            const rows = [...document.querySelectorAll('[data-node-id]')];
            w.__frames.push({
                url: location.pathname,
                top: path && Math.round(path.getBoundingClientRect().top),
                rows: rows.length,
                opacity: Math.min(1, ...rows.map(opacity)),
            });
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    });
    const from = new URL(page.url()).pathname;
    await act();
    await expect(row(page, inside)).toBeVisible();
    // What would fade in, or come and go, has a second to show itself, and ten frames on a slow machine.
    await page.waitForTimeout(1_000);
    await page.waitForFunction((from) => {
        const { __frames } = window as unknown as { __frames: Frame[] };
        return __frames.filter((frame) => frame.url !== from).length >= 10;
    }, from);
    const frames = await page.evaluate(() => {
        const w = window as unknown as { __frames: Frame[]; __sampling: boolean };
        w.__sampling = false;
        return w.__frames;
    });
    return frames.filter((frame) => frame.url !== from);
}

function steady(frames: Frame[]) {
    expect(
        frames.filter((frame) => frame.top === null),
        'frames without the path line',
    ).toEqual([]);
    expect(
        [...new Set(frames.map((frame) => frame.top))],
        'where the path line stood',
    ).toHaveLength(1);
    expect(
        frames.filter((frame) => frame.opacity < 1),
        'frames with rows faded out',
    ).toEqual([]);
}

async function makeAndOpen(page: Page, path: string) {
    await newFolder(page);
    await page.getByPlaceholder('Reports/2026').fill(path);
    await page.keyboard.press('Enter');
    await expect(row(page, path.split('/')[0]!)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-pending-row]')).toHaveCount(0);
}
const open = (page: Page, name: string) =>
    row(page, name).getByRole('link', { name, exact: true }).click();

test('a folder in My files, and back', async ({ browser }) => {
    test.setTimeout(240_000);
    const page = await newPage(browser);
    await registerAccount(page, 'Maya Berg');
    await makeAndOpen(page, 'Trips/Coast/Boats');
    steady(await opening(page, () => open(page, 'Trips'), 'Coast'));
    steady(await opening(page, () => open(page, 'Coast'), 'Boats'));
    steady(await opening(page, () => page.goBack(), 'Coast'));
});

test('a folder in a family’s folder, and back', async ({ browser }) => {
    test.skip(process.env.GROUPS_ENABLED === 'false', 'Families are off (GROUPS_ENABLED).');
    test.setTimeout(240_000);
    const page = await newPage(browser);
    await registerAccount(page, 'Maya Berg');
    await page.goto('/app/family');
    await page.locator('[data-no-family]').getByRole('button', { name: 'Create a family' }).click();
    const create = page.getByRole('dialog', { name: 'Create a family' });
    await create.getByLabel('Name').fill('Berg family');
    await create.getByRole('button', { name: 'Create family' }).click();
    await expect(
        page.getByRole('heading', { level: 1, name: 'Berg family', exact: true }),
    ).toBeVisible({ timeout: 90_000 });
    await familyItem(page).click();
    const area = page.locator('[data-area="Family"]');
    await expect(area).toHaveAttribute('data-area-write', 'writable', { timeout: 90_000 });
    await area.getByRole('link').click();
    await makeAndOpen(page, 'Summer/Lake/Boats');
    steady(await opening(page, () => open(page, 'Summer'), 'Lake'));
    steady(await opening(page, () => open(page, 'Lake'), 'Boats'));
    steady(await opening(page, () => page.goBack(), 'Lake'));
});
