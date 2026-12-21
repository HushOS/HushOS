import { expect, test, type Browser, type Page } from '@playwright/test';
import { SQL } from 'bun';
import {
    e2eDatabase,
    familyItem,
    grip,
    newContext,
    registerAccount,
    rotationsDone,
    verificationLink,
    waitForRotation,
} from './helpers';

/*
 * A family folder's list of shares, written while the manager's device is away
 * (docs/family-sharing-design.md, "A list written out of turn"): Maya shares a file of the
 * family's with Ana, then closes her browser. Sam shares two of the family's files with Lee, each
 * a version of the list Maya's device never saw, and leaves the family. When Maya's device opens
 * the family again it marks him left, and the key change that follows finishes: before, her
 * device refused a list last written by someone gone after versions it never saw, and the key
 * change stopped there for good, Sam keeping the folder's keys. Ana's share is carried; what Sam
 * shared while Maya's device was away ends.
 */

const familiesOn = process.env.GROUPS_ENABLED !== 'false';

type Person = { page: Page; email: string; name: string };

async function person(browser: Browser, name: string): Promise<Person> {
    const page = await (await newContext(browser)).newPage();
    const { email } = await registerAccount(page, name);
    return { page, email, name };
}

const fileRow = (page: Page, name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });
const sheetOf = (page: Page) => page.locator('[data-slot=dialog-content]');

async function openFamilyFolder(who: Person) {
    await who.page.goto('/app/drive');
    await familyItem(who.page).click();
    const row = who.page.locator('[data-area="Family"]');
    await expect(row).toHaveAttribute('data-area-write', 'writable', { timeout: 90_000 });
    await row.getByRole('link').click();
    await expect(
        who.page
            .getByRole('navigation', { name: 'Folder path' })
            .getByRole('heading', { level: 1 }),
    ).toHaveText('Family', { timeout: 60_000 });
}

/* Shares `file` of the family's folder with `to` from the share sheet, listed on the folder's list. */
async function share(who: Person, file: string, to: Person) {
    await openFamilyFolder(who);
    await fileRow(who.page, file).locator('button').first().click(grip);
    await who.page.getByRole('button', { name: 'Share', exact: true }).click({ timeout: 60_000 });
    const sheet = sheetOf(who.page);
    await sheet.getByRole('combobox', { name: 'Add people' }).fill(to.email);
    await who.page
        .getByRole('option', { name: new RegExp(to.email.replace(/[.]/g, '\\.')) })
        .click();
    // Someone new is added and shared with in one step; a contact already known is chosen, then
    // shared with.
    const shared = sheet.locator(`[data-share="${to.email}"]`);
    const go = sheet.getByRole('button', { name: 'Share', exact: true });
    await expect(shared.or(go)).toBeVisible({ timeout: 90_000 });
    if (await go.isVisible()) await go.click();
    await expect(shared).toBeVisible({ timeout: 90_000 });
    // Listed: a share the list didn't take says so.
    await expect(who.page.getByText(/list of shares didn’t update/)).toHaveCount(0);
    await who.page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
}

/* The latest share to `email` on the server: its key epoch, and whether it ended. */
async function shareTo(db: SQL, email: string) {
    const rows = await db`
        select s.key_epoch, s.revoked_at from drive_shares s
        join users u on u.id = s.grantee_user_id
        where u.email = ${email} order by s.created_at desc limit 1`;
    return rows[0] as { key_epoch: number; revoked_at: Date | null };
}

test.describe.serial('a family folder’s list of shares written while the manager is away', () => {
    let maya: Person;
    let sam: Person;
    let ana: Person;
    let lee: Person;
    let db: SQL;
    const family = 'Berg family';

    test.beforeAll(async ({ browser }) => {
        test.skip(!familiesOn, 'Families are off (GROUPS_ENABLED).');
        test.setTimeout(360_000);
        db = new SQL(e2eDatabase());
        [maya, sam, ana, lee] = await Promise.all([
            person(browser, 'Maya Berg'),
            person(browser, 'Sam Berg'),
            person(browser, 'Ana Ruiz'),
            person(browser, 'Lee Park'),
        ]);
        await maya.page.goto('/app/family');
        await maya.page
            .locator('[data-no-family]')
            .getByRole('button', { name: 'Create a family' })
            .click();
        const create = maya.page.getByRole('dialog', { name: 'Create a family' });
        await create.getByLabel('Name').fill(family);
        await create.getByRole('button', { name: 'Create family' }).click();
        await expect(maya.page.getByRole('heading', { level: 1, name: family })).toBeVisible({
            timeout: 90_000,
        });
        await maya.page.getByRole('button', { name: 'Invite someone' }).click();
        const invite = maya.page.getByRole('dialog', { name: 'Invite someone' });
        await invite.getByLabel('Email').fill(sam.email);
        await invite.getByRole('button', { name: 'Send invitation' }).click();
        const link = new URL(await verificationLink(sam.email, '/join'));
        await sam.page.goto(link.pathname + link.hash);
        await expect(sam.page.getByRole('heading', { name: `Join ${family}` })).toBeVisible({
            timeout: 60_000,
        });
        await sam.page.getByRole('button', { name: 'Join', exact: true }).click();
        const row = maya.page.locator(`[data-pending="${sam.email}"]`);
        await expect(row).toBeVisible({ timeout: 60_000 });
        await row.getByRole('button', { name: 'Let them in' }).click();
        const confirm = maya.page
            .getByRole('alertdialog', { name: 'Let Sam in?' })
            .getByRole('button', { name: 'Let them in' });
        await expect(confirm).toBeEnabled({ timeout: 30_000 });
        await confirm.click();
        await expect(sam.page.getByRole('heading', { level: 1, name: family })).toBeVisible({
            timeout: 120_000,
        });
        // Everyone may share.
        await maya.page.goto('/app/family');
        await maya.page.getByRole('combobox', { name: 'Who can share' }).click();
        await maya.page.getByRole('option', { name: 'Everyone' }).click();
        await expect(maya.page.locator('[data-family-sharing]')).toHaveAttribute(
            'data-family-sharing',
            'everyone',
            { timeout: 90_000 },
        );
    });
    test.afterAll(async () => {
        await db?.close();
    });

    test('the key change after Sam leaves finishes on Maya’s device, and carries Ana’s share', async () => {
        test.setTimeout(480_000);
        // Two of the family's files, and Maya's share of one with Ana: her device has seen the list.
        await openFamilyFolder(maya);
        await maya.page
            .locator('input[type=file]')
            .first()
            .setInputFiles([
                { name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('plan') },
                { name: 'trip.txt', mimeType: 'text/plain', buffer: Buffer.from('trip') },
            ]);
        await expect(fileRow(maya.page, 'trip.txt')).toBeVisible({ timeout: 60_000 });
        await share(maya, 'plan.txt', ana);
        const carried = await shareTo(db, ana.email);
        // Maya's browser is closed while Sam shares both, each a version of the list it never sees.
        await maya.page.goto('about:blank');
        await sam.page.goto('/app/family');
        await expect(sam.page.locator('[data-family-sharing]')).toHaveAttribute(
            'data-family-sharing',
            'everyone',
            { timeout: 90_000 },
        );
        await share(sam, 'plan.txt', lee);
        await share(sam, 'trip.txt', lee);
        // And he leaves.
        await sam.page.goto('/app/family');
        const toggle = sam.page.getByRole('button', { name: 'Technical details and leaving' });
        await expect(toggle).toBeVisible({ timeout: 60_000 });
        if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
        await sam.page.getByRole('button', { name: 'Leave family' }).click();
        await sam.page
            .getByRole('alertdialog', { name: `Leave ${family}?` })
            .getByRole('button', { name: 'Leave family' })
            .click();
        await expect(sam.page).toHaveURL(/\/app\/drive/, { timeout: 60_000 });

        // Maya's device marks him left, and the key change that follows finishes.
        const before = await rotationsDone(maya.page);
        await maya.page.goto('/app/family');
        await expect(maya.page.locator(`[data-member="${sam.email}"]`)).toHaveCount(0, {
            timeout: 90_000,
        });
        await waitForRotation(maya.page, before, 240_000);
        await expect(maya.page.locator('[data-key-change="stopped"]')).toHaveCount(0);
        await maya.page.screenshot({ path: test.info().outputPath('01-maya-finished.png') });
        // Ana's share is sealed again under the new key; Sam's to Lee, which Maya's device never
        // saw listed while he was in the family, end with the old one.
        await expect
            .poll(async () => (await shareTo(db, ana.email)).key_epoch, { timeout: 120_000 })
            .toBeGreaterThan(carried.key_epoch);
        expect((await shareTo(db, ana.email)).revoked_at).toBeNull();
        await expect
            .poll(async () => (await shareTo(db, lee.email)).revoked_at, { timeout: 120_000 })
            .not.toBeNull();
    });
});
