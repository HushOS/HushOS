import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { SQL } from 'bun';
import {
    e2eDatabase,
    familyIdFromSidebar,
    familyItem,
    grip,
    newContext,
    newFolder,
    registerAccount,
    sampleFiles,
    sha256,
    verificationLink,
} from './helpers';

/*
 * A link that lets people add files to a family's folder (docs/editable-links-design.md 19): what comes
 * through it is the family's to take in, whoever made it. Maya's and Sam's family; Sam makes the link. With
 * only Maya there, her device has the file. With both there at once, each file is there once. With Sam
 * removed while files wait, Maya has them all the same, and the link goes on at the new address she chose.
 *
 * Needs a server with DRIVE_ADD_LINKS_ENABLED and GROUPS_ENABLED.
 */

type Person = { page: Page; email: string };
type Samples = ReturnType<typeof sampleFiles>['files'];

const fileRow = (page: Page, name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });
const dialog = (page: Page) => page.locator('[data-slot=dialog-content]');

async function person(browser: Browser, name: string): Promise<Person> {
    const page = await (await newContext(browser)).newPage();
    const { email } = await registerAccount(page, name);
    return { page, email };
}
async function openFamilyFolder({ page }: Person) {
    await page.goto('/app/drive');
    await familyItem(page).click();
    const row = page.locator('[data-area="Family"]');
    await expect(row).toHaveAttribute('data-area-write', 'writable', { timeout: 90_000 });
    await row.getByRole('link').click();
    await expect(
        page.getByRole('navigation', { name: 'Folder path' }).getByRole('heading', { level: 1 }),
    ).toHaveText('Family', { timeout: 60_000 });
}
const FOLDER = 'From school';
/* The folder in there that the link is on. */
async function openLinkFolder(who: Person) {
    await openFamilyFolder(who);
    await fileRow(who.page, FOLDER).getByRole('link').first().click({ timeout: 60_000 });
    await expect(
        who.page
            .getByRole('navigation', { name: 'Folder path' })
            .getByRole('heading', { level: 1 }),
    ).toHaveText(FOLDER, { timeout: 60_000 });
}
const away = ({ page }: Person) => page.goto('about:blank');

test.describe.serial('what a link brings to a family’s folder', () => {
    test.skip(
        process.env.DRIVE_ADD_LINKS_ENABLED !== 'true' || process.env.GROUPS_ENABLED === 'false',
        'This server has no links for adding files, or no families.',
    );
    const family = 'Holm family';
    /* Opened by the run: where these are skipped there may be no database named. */
    let db: SQL;
    let maya: Person;
    let sam: Person;
    let samples: Samples;
    let url: string;
    /* The files of the family's folders, by object: a second one made of the same would be one more. */
    let groupId: string;
    const files = async () =>
        Number(
            (
                await db`select count(*)::int as n from drive_nodes n
                    join workspaces w on w.id = n.workspace_id
                    where w.group_id = ${groupId} and n.kind = 'file'`
            )[0]!.n,
        );
    const sentFiles = async () =>
        Number(
            (
                await db`select count(*)::int as n from drive_sent_files s
                    join workspaces w on w.id = s.workspace_id where w.group_id = ${groupId}`
            )[0]!.n,
        );
    /* Read back and let go of, so that nothing is left to take in twice. */
    const nothingWaits = () => expect.poll(sentFiles, { timeout: 120_000 }).toBe(0);

    async function send(browser: Browser, ...paths: string[]) {
        const page = await (await newContext(browser)).newPage();
        await page.goto(url);
        await page.getByLabel('Your name (optional)').fill('Erik', { timeout: 60_000 });
        await page.locator('input[type=file]').setInputFiles(paths);
        await expect(page.getByRole('heading', { name: 'Sent', exact: true })).toBeVisible({
            timeout: 120_000,
        });
        await page.context().close();
    }

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(360_000);
        db = new SQL(e2eDatabase().url);
        samples = sampleFiles().files;
        [maya, sam] = await Promise.all([
            person(browser, 'Maya Holm'),
            person(browser, 'Sam Holm'),
        ]);
        await maya.page.goto('/app/family');
        await maya.page
            .locator('[data-no-family]')
            .getByRole('button', { name: 'Create a family' })
            .click();
        const create = maya.page.getByRole('dialog', { name: 'Create a family' });
        await create.getByLabel('Name').fill(family);
        await create.getByRole('button', { name: 'Create family' }).click();
        await expect(
            maya.page.getByRole('heading', { level: 1, name: family, exact: true }),
        ).toBeVisible({ timeout: 90_000 });
        await maya.page.getByRole('button', { name: 'Invite someone' }).click();
        const invite = maya.page.getByRole('dialog', { name: 'Invite someone' });
        await invite.getByLabel('Email').fill(sam.email);
        await invite.getByRole('button', { name: 'Send invitation' }).click();
        const link = new URL(await verificationLink(sam.email, '/join'));
        await sam.page.goto(link.pathname + link.hash);
        await sam.page
            .getByRole('button', { name: 'Join', exact: true })
            .click({ timeout: 60_000 });
        const row = maya.page.locator(`[data-pending="${sam.email}"]`);
        await row.getByRole('button', { name: 'Let them in' }).click({ timeout: 60_000 });
        await maya.page
            .getByRole('alertdialog', { name: 'Let Sam in?' })
            .getByRole('button', { name: 'Let them in' })
            .click({ timeout: 30_000 });
        await expect(
            sam.page.getByRole('heading', { level: 1, name: family, exact: true }),
        ).toBeVisible({ timeout: 120_000 });
        await maya.page.goto('/app/family/sharing');
        await maya.page.getByRole('combobox', { name: 'Who can share outside the family' }).click();
        await maya.page.getByRole('option', { name: 'Everyone' }).click();
        await expect(maya.page.locator('[data-family-sharing]')).toHaveAttribute(
            'data-family-sharing',
            'everyone',
            { timeout: 90_000 },
        );
        groupId = await familyIdFromSidebar(maya.page);
    });
    test.afterAll(async () => {
        await db?.close();
        for (const who of [maya, sam]) await who?.page.context().close();
    });

    test('a member makes the link, and with them away another member’s device has the file', async ({
        browser,
    }) => {
        test.setTimeout(300_000);
        await sam.page.goto('/app/family/sharing');
        await expect(sam.page.locator('[data-family-sharing]')).toHaveAttribute(
            'data-family-sharing',
            'everyone',
            { timeout: 90_000 },
        );
        await openFamilyFolder(sam);
        // The family's own folder is shared with nobody else: one in it can be.
        await newFolder(sam.page);
        const create = sam.page.getByRole('dialog', { name: 'New folder' });
        await create.getByPlaceholder('Reports/2026').fill(FOLDER);
        await sam.page.keyboard.press('Enter');
        await expect(create).toHaveCount(0);
        const folder = fileRow(sam.page, FOLDER);
        await expect(folder).toBeVisible({ timeout: 60_000 });
        await folder.locator('button').first().click(grip);
        await sam.page
            .getByRole('button', { name: 'Share', exact: true })
            .click({ timeout: 60_000 });
        const sheet = dialog(sam.page).first();
        await sheet.getByRole('button', { name: 'New link' }).click({ timeout: 60_000 });
        await sheet.getByRole('radio', { name: 'Can add files' }).click();
        await sheet.getByRole('button', { name: 'Make link' }).click();
        const made = sheet.locator('[data-link] button[data-url]');
        await expect(made).toBeVisible({ timeout: 60_000 });
        url = (await made.getAttribute('data-url'))!;
        await Promise.all([away(sam), away(maya)]);
        await send(browser, samples.binary);
        expect(await sentFiles()).toBe(1);

        await openLinkFolder(maya);
        const file = fileRow(maya.page, 'payload.bin');
        await expect(file).toBeVisible({ timeout: 120_000 });
        await expect(file).toContainText('Erik, by link');
        await nothingWaits();
        await file.locator('button').first().click(grip);
        await maya.page.getByRole('button', { name: 'Download', exact: true }).first().click();
        const [download] = await Promise.all([
            maya.page.waitForEvent('download'),
            maya.page.getByRole('alertdialog').getByRole('button', { name: 'Download' }).click(),
        ]);
        expect(sha256(readFileSync((await download.path())!))).toBe(
            sha256(readFileSync(samples.binary)),
        );
    });

    test('a manager hands out the address of a link somebody else made', async ({
        browserName,
    }) => {
        // The test reads the clipboard back; WebKit under Playwright cannot grant that.
        test.skip(browserName === 'webkit', 'WebKit cannot grant clipboard permissions');
        const { page } = maya;
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        await openFamilyFolder(maya);
        await fileRow(page, FOLDER).locator('button').first().click(grip);
        await page.getByRole('button', { name: 'Share', exact: true }).click();
        const link = dialog(page).locator('[data-link]');
        await expect(link).toContainText('Made by Sam Holm', { timeout: 60_000 });
        await link.getByRole('button', { name: 'Copy link' }).click();
        await expect(page.getByText('Link copied')).toBeVisible({ timeout: 30_000 });
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
    });

    test('with two devices there at once, each file is there once', async ({ browser }) => {
        test.setTimeout(300_000);
        await Promise.all([away(sam), away(maya)]);
        await send(browser, samples.markdown, samples.text, samples.csv);
        await Promise.all([openLinkFolder(sam), openLinkFolder(maya)]);
        for (const { page } of [sam, maya])
            for (const path of [samples.markdown, samples.text, samples.csv])
                await expect(fileRow(page, path.split('/').pop()!)).toHaveCount(1, {
                    timeout: 120_000,
                });
        await nothingWaits();
        expect(await files()).toBe(4);
    });

    test('a member removed with a file waiting leaves it to the others, and the link goes on at a new address', async ({
        browser,
    }) => {
        test.setTimeout(300_000);
        await Promise.all([away(sam), away(maya)]);
        await send(browser, samples.image);
        // Maya's device gets no answer to what waits until Sam is out.
        const waiting = '**/api/drive/add-links/waiting?**';
        await maya.page.route(waiting, (route) => route.abort());
        await maya.page.goto('/app/family');
        await maya.page.getByRole('button', { name: 'More for Sam Holm' }).click();
        await maya.page.getByRole('menuitem', { name: 'Remove from family' }).click();
        const ask = maya.page.getByRole('alertdialog', { name: `Remove Sam from ${family}?` });
        await ask
            .getByRole('group', { name: FOLDER })
            .getByRole('button', { name: 'New address' })
            .click({ timeout: 60_000 });
        await ask.getByRole('button', { name: 'Remove from family' }).click();
        const removal = maya.page.getByRole('dialog', { name: 'Remove Sam' });
        await expect(removal.locator('[data-outcome="removed"]')).toBeVisible({ timeout: 180_000 });
        const made = await removal.locator('[data-link] button[data-url]').getAttribute('data-url');
        expect(await sentFiles()).toBe(1);
        const sender = await (await newContext(browser)).newPage();
        await sender.goto(url);
        await expect(sender.getByText('This link no longer works')).toBeVisible({
            timeout: 60_000,
        });
        await sender.context().close();
        url = made!;

        await maya.page.unroute(waiting);
        await openLinkFolder(maya);
        await expect(fileRow(maya.page, samples.image.split('/').pop()!)).toBeVisible({
            timeout: 120_000,
        });
        await nothingWaits();
        expect(await files()).toBe(5);
        await send(browser, samples.markdown);
        await nothingWaits();
        expect(await files()).toBe(6);
    });
});
