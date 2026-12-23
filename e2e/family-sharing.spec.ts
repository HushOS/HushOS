import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { SQL } from 'bun';
import Vips from 'wasm-vips';
import {
    e2eDatabase,
    familyItem,
    grip,
    newContext,
    registerAccount,
    PASSWORD,
    rotationsDone,
    verificationLink,
    waitForRotation,
} from './helpers';

/*
 * Sharing from family folders (docs/family-sharing-design.md), driven as the
 * three people in it: Maya makes a family and lets Sam in; sharing starts
 * Off, so Sam has no Share; Maya turns it to Everyone; Sam shares a file in
 * the family's folder with Ana, who is in no family, and Ana opens it. Maya
 * removes Sam: the key change carries Sam's share (decision 3), sealed again
 * under Maya's keys, and Ana still opens it, now under the new key. Maya
 * turns sharing Off: the share ends at once, and Ana's list no longer has it.
 */

/* A phone's photo with where it was taken, and a camera name that must never reach an outsider. */
const PHOTO = readFileSync(join(__dirname, 'fixtures/images/convert/quadrants.jpg'));
const CAMERA = Buffer.from('HushCanaryCam');
const CLEANED = 'quadrants (cleaned).jpg';

const familiesOn = process.env.GROUPS_ENABLED !== 'false';

type Person = { page: Page; email: string; name: string };

async function person(browser: Browser, name: string): Promise<Person> {
    const page = await (await newContext(browser)).newPage();
    const { email } = await registerAccount(page, name);
    return { page, email, name };
}

const fileRow = (page: Page, name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });
const dialog = (page: Page) => page.locator('[data-slot=dialog-content]');

async function openFamilyFolder(who: Person, folder: string) {
    await who.page.goto('/app/drive');
    await familyItem(who.page).click();
    const row = who.page.locator(`[data-area="${folder}"]`);
    await expect(row).toHaveAttribute('data-area-write', 'writable', { timeout: 90_000 });
    await row.getByRole('link').click();
    await expect(
        who.page
            .getByRole('navigation', { name: 'Folder path' })
            .getByRole('heading', { level: 1 }),
    ).toHaveText(folder, { timeout: 60_000 });
}

/* The share's row on the server: its key epoch, who sealed it, who made it, and whether it ended. */
async function shareRow(db: SQL, granteeEmail: string) {
    const rows = await db`
        select s.key_epoch, s.granter_user_id, s.shared_by, s.revoked_at, s.record is not null as recorded
        from drive_shares s join users u on u.id = s.grantee_user_id
        where u.email = ${granteeEmail}
        order by s.created_at desc limit 1`;
    return rows[0] as {
        key_epoch: number;
        granter_user_id: string;
        shared_by: string;
        revoked_at: Date | null;
        recorded: boolean;
    };
}
/* The shared file's node, by its grantee's share: its key epoch and folder. */
async function nodeOf(db: SQL, granteeEmail: string) {
    const rows = await db`
        select n.key_epoch, n.workspace_id from drive_shares s
        join users u on u.id = s.grantee_user_id join drive_nodes n on n.id = s.node_id
        where u.email = ${granteeEmail} order by s.created_at desc limit 1`;
    return rows[0] as { key_epoch: number; workspace_id: string };
}
/* The ready versions of a file by whose folder listed it here: its row's own id. */
async function readyVersions(db: SQL, page: Page, name: string) {
    const id = await fileRow(page, name).getAttribute('data-node-id');
    const rows = await db`
        select count(*)::int as n from file_versions where node_id = ${id} and status = 'ready'`;
    return (rows[0] as { n: number }).n;
}
const rekeysDue = async (db: SQL, workspaceId: string) =>
    Number(
        (
            (
                await db`select count(*)::int as n from family_rekeys_due where workspace_id = ${workspaceId}`
            )[0] as { n: number }
        ).n,
    );
/* The same account on a fresh browser: nothing cached from before. */
async function freshDevice(who: Person): Promise<Person> {
    const page = await (await newContext(who.page.context().browser()!)).newPage();
    await page.goto('/login', { waitUntil: 'networkidle' });
    await page.getByRole('textbox', { name: /email/i }).fill(who.email);
    const field = page.locator('input[autocomplete=current-password]');
    await field.fill(PASSWORD);
    await field.press('Enter');
    await page.waitForURL(/\/app/, { timeout: 60_000 });
    return { ...who, page };
}
const userIdOf = async (db: SQL, email: string) =>
    ((await db`select id from users where email = ${email}`)[0] as { id: string }).id;

async function opensShared(ana: Person, name: string, text: string) {
    await ana.page.goto('/app/shared');
    const item = ana.page.locator(`[data-shared="${name}"]`);
    await expect(item).toBeVisible({ timeout: 90_000 });
    // Opened at once: the share's sealer is pinned first-seen as it is listed (a file opens to a preview).
    await item.getByRole('button', { name: `More for ${name}` }).click();
    await ana.page.getByRole('menuitem', { name: 'Preview' }).click();
    await expect(dialog(ana.page)).toContainText(text, { timeout: 60_000 });
    await ana.page.keyboard.press('Escape');
}

/* What an outsider gets from Shared with me: the item's own Download. */
async function downloadsShared(who: Person, name: string) {
    await who.page.goto('/app/shared');
    const item = who.page.locator(`[data-shared="${name}"]`);
    await expect(item).toBeVisible({ timeout: 90_000 });
    await item.getByRole('button', { name: `More for ${name}` }).click();
    const [file] = await Promise.all([
        who.page.waitForEvent('download'),
        who.page.getByRole('menuitem', { name: 'Download' }).click(),
    ]);
    return readFileSync((await file.path())!);
}
/* The photo itself, with nothing of where or with what it was taken. */
async function expectCleaned(bytes: Buffer) {
    const vips = await Vips();
    const has = (image: Buffer, field: string) =>
        vips.Image.newFromBuffer(image).getTypeof(field) !== 0;
    // The original really carries what is gone.
    expect(has(PHOTO, 'exif-ifd3-GPSLatitude')).toBe(true);
    expect(PHOTO.includes(CAMERA)).toBe(true);
    for (const field of ['exif-data', 'xmp-data', 'iptc-data', 'exif-ifd3-GPSLatitude'])
        expect(has(bytes, field), field).toBe(false);
    expect(bytes.includes(CAMERA)).toBe(false);
}

const SHARING = { 'No one': 'off', Managers: 'managers', Everyone: 'everyone' } as const;
async function setSharing(maya: Person, label: keyof typeof SHARING, narrows: boolean) {
    await maya.page.goto('/app/family/sharing');
    await maya.page.getByRole('combobox', { name: 'Who can share outside the family' }).click();
    await maya.page.getByRole('option', { name: label }).click();
    if (narrows) {
        const ask = maya.page.getByRole('alertdialog', { name: 'Change who can share?' });
        await expect(
            ask.getByText('Shares and links this setting no longer allows end now.'),
        ).toBeVisible();
        await ask.getByRole('button', { name: 'Change' }).click();
    }
    await expect(maya.page.locator('[data-family-sharing]')).toHaveAttribute(
        'data-family-sharing',
        SHARING[label],
        { timeout: 90_000 },
    );
}

/* The family folders' trees kept in this browser (lib/groups/store.ts AREA_MIRROR_PREFIX). */
const familyMirrors = (page: Page) =>
    page.evaluate(async () =>
        (await indexedDB.databases())
            .map(({ name }) => name)
            .filter((name) => name?.startsWith('hushos-drive-mirror:')),
    );

test.describe.serial('sharing from a family folder', () => {
    test.skip(!familiesOn, 'Families are off (GROUPS_ENABLED).');
    let maya: Person;
    let sam: Person;
    let ana: Person;
    let lee: Person;
    let db: SQL;
    const family = 'Holm family';
    const text = `family plan ${Date.now()}`;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(360_000);
        db = new SQL(e2eDatabase());
        [maya, sam, ana, lee] = await Promise.all([
            person(browser, 'Maya Holm'),
            person(browser, 'Sam Holm'),
            person(browser, 'Ana Ruiz'),
            person(browser, 'Lee Park'),
        ]);
        // Maya's family, and Sam let in.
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
        ).toBeVisible({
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
        // Since invitations (#540) a manager confirms first.
        const confirm = maya.page
            .getByRole('alertdialog', { name: 'Let Sam in?' })
            .getByRole('button', { name: 'Let them in' });
        await expect(confirm).toBeEnabled({ timeout: 30_000 });
        await confirm.click();
        await expect(
            sam.page.getByRole('heading', { level: 1, name: family, exact: true }),
        ).toBeVisible({
            timeout: 120_000,
        });
    });
    test.afterAll(async () => {
        await db?.close();
    });

    test('sharing starts with No one: no Share in the family’s folder, and the setting is the manager’s', async () => {
        await sam.page.goto('/app/family/sharing');
        await expect(sam.page.locator('[data-family-sharing]')).toHaveAttribute(
            'data-family-sharing',
            'off',
            { timeout: 60_000 },
        );
        await expect(sam.page.locator('[data-family-sharing]')).toHaveText(
            /^Who can share outside the family\s*No one$/,
        );
        await expect(
            sam.page.getByRole('combobox', { name: 'Who can share outside the family' }),
        ).toHaveCount(0);
        await openFamilyFolder(sam, 'Family');
        await sam.page
            .locator('input[type=file]')
            .first()
            .setInputFiles([
                { name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from(text) },
            ]);
        await expect(fileRow(sam.page, 'plan.txt')).toBeVisible({ timeout: 60_000 });
        await fileRow(sam.page, 'plan.txt').locator('button').first().click(grip);
        await expect(sam.page.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0);
    });

    test('Everyone: Sam shares the family’s file with Ana, and Ana opens it', async () => {
        await setSharing(maya, 'Everyone', false);
        // Sam's device takes the new member list at its next check of the family.
        await sam.page.goto('/app/family/sharing');
        await expect(sam.page.locator('[data-family-sharing]')).toHaveAttribute(
            'data-family-sharing',
            'everyone',
            { timeout: 90_000 },
        );
        await openFamilyFolder(sam, 'Family');
        await fileRow(sam.page, 'plan.txt').locator('button').first().click(grip);
        await sam.page
            .getByRole('button', { name: 'Share', exact: true })
            .click({ timeout: 60_000 });
        await expect(dialog(sam.page)).toContainText('Your family can see what you share.');
        // Ana is nobody Sam knows yet: choosing her email adds her and shares in one step.
        const sheet = dialog(sam.page);
        // The sheet never calls Sam the item's owner: it is the family's.
        await expect(sheet.locator('[data-family-row]')).toContainText(`Everyone in ${family}`);
        await expect(sheet.getByText('Owner', { exact: true })).toHaveCount(0);
        for (const who of [ana, lee]) {
            await sheet.getByRole('combobox', { name: 'Add people' }).fill(who.email);
            await sam.page
                .getByRole('option', { name: new RegExp(who.email.replace(/[.]/g, '\\.')) })
                .click();
            await expect(sheet.locator(`[data-share="${who.email}"]`)).toBeVisible({
                timeout: 90_000,
            });
        }
        await sam.page.screenshot({ path: test.info().outputPath('01-sam-shared.png') });
        const shared = await shareRow(db, ana.email);
        expect(shared.recorded).toBe(true);
        expect(shared.shared_by).toBe(await userIdOf(db, sam.email));
        await opensShared(ana, 'plan.txt', text);
        await ana.page.screenshot({ path: test.info().outputPath('02-ana-opens.png') });
        // Shared with, in the family folder's list, for a member who shared nothing.
        await openFamilyFolder(maya, 'Family');
        await expect(maya.page.getByRole('columnheader', { name: 'Shared with' })).toBeVisible({
            timeout: 60_000,
        });
        await expect(fileRow(maya.page, 'plan.txt')).toContainText('2 people', {
            timeout: 60_000,
        });
        await maya.page.screenshot({ path: test.info().outputPath('02b-maya-who-can-open.png') });
    });

    test('Maya ends Lee’s share: the file gets new keys, Lee loses it, and Ana’s share is carried', async () => {
        const plan = await nodeOf(db, ana.email);
        await maya.page.goto('/app/family/sharing');
        const row = maya.page
            .locator('[data-family-grant="share"]')
            .filter({ hasText: 'With Lee Park' });
        await expect(row).toBeVisible({ timeout: 60_000 });
        await row.getByRole('button', { name: 'End' }).click();
        await maya.page
            .getByRole('alertdialog', { name: 'End this share?' })
            .getByRole('button', { name: 'End' })
            .click();
        await expect(row).toHaveCount(0, { timeout: 120_000 });
        // New keys for the file, as Stop sharing gives in My files, and nothing left due.
        await expect
            .poll(async () => (await nodeOf(db, ana.email)).key_epoch, { timeout: 120_000 })
            .toBeGreaterThan(plan.key_epoch);
        await expect.poll(() => rekeysDue(db, plan.workspace_id), { timeout: 60_000 }).toBe(0);
        expect((await shareRow(db, lee.email)).revoked_at).not.toBeNull();
        const carried = await shareRow(db, ana.email);
        expect(carried.revoked_at).toBeNull();
        expect(carried.key_epoch).toBe((await nodeOf(db, ana.email)).key_epoch);
        await lee.page.goto('/app/shared');
        await expect(lee.page.locator('[data-shared="plan.txt"]')).toHaveCount(0, {
            timeout: 60_000,
        });
        await opensShared(await freshDevice(ana), 'plan.txt', text);
    });

    test('Sam shares a photo of the family’s with Lee without its location, and replacing it would name who has it', async () => {
        await openFamilyFolder(sam, 'Family');
        await sam.page
            .locator('input[type=file]')
            .first()
            .setInputFiles([{ name: 'quadrants.jpg', mimeType: 'image/jpeg', buffer: PHOTO }]);
        await expect(fileRow(sam.page, 'quadrants.jpg')).toBeVisible({ timeout: 60_000 });
        await fileRow(sam.page, 'quadrants.jpg').locator('button').first().click(grip);
        await sam.page
            .getByRole('button', { name: 'Share', exact: true })
            .click({ timeout: 60_000 });
        const sheet = dialog(sam.page);
        await sheet.getByRole('checkbox', { name: 'Remove location and camera details' }).click();
        await expect(sheet.getByRole('radio', { name: 'Save as a new file' })).toBeChecked();
        await sheet.getByRole('combobox', { name: 'Add people' }).fill(lee.email);
        await sam.page
            .getByRole('option', { name: new RegExp(lee.email.replace(/[.]/g, '\\.')) })
            .click();
        const press = sheet.getByRole('button', { name: 'Share', exact: true });
        await expect(press.or(sheet.locator(`[data-share="${lee.email}"]`))).toBeVisible({
            timeout: 120_000,
        });
        if (await press.isVisible()) await press.click();
        // The sheet goes on as the copy's, which is what was shared.
        await expect(sheet).toContainText(CLEANED, { timeout: 180_000 });
        await expect(sheet.locator(`[data-share="${lee.email}"]`)).toBeVisible({ timeout: 90_000 });
        await sam.page.screenshot({ path: test.info().outputPath('06-sam-shared-clean.png') });
        expect((await shareRow(db, lee.email)).recorded).toBe(true);
        await expectCleaned(await downloadsShared(lee, CLEANED));

        // Maya, who shared it with nobody, is told who a replacement could not take it back from.
        await openFamilyFolder(maya, 'Family');
        await fileRow(maya.page, CLEANED).locator('button').first().click(grip);
        await maya.page
            .getByRole('button', { name: 'Share', exact: true })
            .click({ timeout: 60_000 });
        const ask = dialog(maya.page);
        await ask.getByRole('checkbox', { name: 'Remove location and camera details' }).click();
        await ask.getByRole('radio', { name: 'Replace and delete the original' }).click();
        await ask.getByRole('button', { name: /New link/ }).click();
        await expect(ask).toContainText(
            `Everyone in ${family} and Lee Park could already have opened or kept it.`,
            { timeout: 60_000 },
        );
        await maya.page.screenshot({ path: test.info().outputPath('07-maya-replace.png') });
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await expect(ask).toContainText('Who can open this?');
        await maya.page.keyboard.press('Escape');
    });

    /* Sam's sheet for `name`, the option on and Lee added: pressed, the copy is made and then shared. */
    async function sharesClean(name: string) {
        await openFamilyFolder(sam, 'Family');
        if (!(await fileRow(sam.page, name).count()))
            await sam.page
                .locator('input[type=file]')
                .first()
                .setInputFiles([{ name, mimeType: 'image/jpeg', buffer: PHOTO }]);
        await expect(fileRow(sam.page, name)).toBeVisible({ timeout: 60_000 });
        await fileRow(sam.page, name).locator('button').first().click(grip);
        await sam.page
            .getByRole('button', { name: 'Share', exact: true })
            .click({ timeout: 60_000 });
        const sheet = dialog(sam.page);
        await sheet.getByRole('checkbox', { name: 'Remove location and camera details' }).click();
        await sheet.getByRole('combobox', { name: 'Add people' }).fill(lee.email);
        await sam.page
            .getByRole('option', { name: new RegExp(lee.email.replace(/[.]/g, '\\.')) })
            .click();
        await sheet.getByRole('button', { name: 'Share', exact: true }).click({ timeout: 120_000 });
        return sheet;
    }
    /* A request of Sam's held on its way, and let go of. */
    async function holds(match: RegExp, method: string) {
        let release!: () => void;
        const until = new Promise<void>((resolve) => (release = resolve));
        let reached!: () => void;
        const asked = new Promise<void>((resolve) => (reached = resolve));
        await sam.page.route(match, async (route) => {
            if (route.request().method() === method) {
                reached();
                await until;
            }
            await route.continue().catch(() => {});
        });
        return { asked, release };
    }

    test('Maya saves over a copy Sam’s share is refused for: her version and the copy stay, and Sam is told', async () => {
        const copy = 'harbour (cleaned).jpg';
        // The share request waits on its way: the copy is already in the family's folder.
        const share = await holds(/\/versions\/[^/]+\/shares$/, 'POST');
        const sheet = await sharesClean('harbour.jpg');
        await share.asked;
        await openFamilyFolder(maya, 'Family');
        await expect(fileRow(maya.page, copy)).toBeVisible({ timeout: 60_000 });
        await maya.page
            .locator('input[type=file]')
            .first()
            .setInputFiles([{ name: copy, mimeType: 'image/jpeg', buffer: PHOTO }]);
        await expect(dialog(maya.page)).toContainText(`“${copy}” is already here`);
        await dialog(maya.page).getByRole('button', { name: 'Continue' }).click();
        await expect.poll(() => readyVersions(db, maya.page, copy), { timeout: 60_000 }).toBe(2);
        share.release();
        await expect(sheet).toContainText(
            `“${copy}” was changed or shared meanwhile, so it was kept.`,
            { timeout: 60_000 },
        );
        await sam.page.screenshot({ path: test.info().outputPath('08-sam-kept.png') });
        await sam.page.unrouteAll({ behavior: 'ignoreErrors' });
        // Nothing of Maya's went with Sam's clean-up, and Lee got nothing.
        await openFamilyFolder(maya, 'Family');
        await expect(fileRow(maya.page, copy)).toBeVisible({ timeout: 60_000 });
        expect(await readyVersions(db, maya.page, copy)).toBe(2);
        await lee.page.goto('/app/shared');
        await expect(lee.page.locator(`[data-shared="${CLEANED}"]`)).toBeVisible({
            timeout: 60_000,
        });
        await expect(lee.page.locator(`[data-shared="${copy}"]`)).toHaveCount(0);
        await sam.page.keyboard.press('Escape');
    });

    /* The photo is Sam's alone; the copy is his too, until Maya saved over it in the test before. */
    test('in the family’s Trash Sam deletes for good only what is his alone; Maya, who manages it, all of it', async () => {
        const copy = 'harbour (cleaned).jpg';
        await openFamilyFolder(sam, 'Family');
        for (const name of ['harbour.jpg', copy]) {
            await sam.page.getByRole('button', { name: `More for ${name}` }).click();
            await sam.page.getByRole('menuitem', { name: /^Move to Trash/ }).click();
            await expect(fileRow(sam.page, name)).toHaveCount(0, { timeout: 60_000 });
        }
        const trashed = (who: Person, name: string) =>
            who.page.locator('[data-family-trash] [data-node-id]').filter({
                has: who.page.getByText(name, { exact: true }),
            });
        await sam.page.goto('/app/trash?view=family');
        await expect(trashed(sam, copy)).toBeVisible({ timeout: 90_000 });
        await expect(trashed(sam, copy).getByRole('button', { name: 'Restore' })).toBeVisible();
        await expect(
            sam.page.getByRole('button', { name: `Delete “${copy}” forever` }),
        ).toHaveCount(0);
        await expect(sam.page.getByRole('button', { name: 'Empty Trash' })).toHaveCount(0);
        await expect(sam.page.locator('[data-family-trash-stays]')).toContainText(
            'Only a family manager can delete what others added or changed.',
        );
        await sam.page.screenshot({ path: test.info().outputPath('09-sam-trash.png') });
        await sam.page.getByRole('button', { name: 'Delete “harbour.jpg” forever' }).click();
        await sam.page
            .getByRole('alertdialog')
            .getByRole('button', { name: 'Delete forever' })
            .click();
        await expect(trashed(sam, 'harbour.jpg')).toHaveCount(0, { timeout: 60_000 });
        await expect(trashed(sam, copy)).toBeVisible();

        await maya.page.goto('/app/trash?view=family');
        await expect(trashed(maya, copy)).toBeVisible({ timeout: 90_000 });
        await maya.page.getByRole('button', { name: 'Empty Trash' }).click();
        await maya.page
            .getByRole('alertdialog')
            .getByRole('button', { name: 'Empty Trash' })
            .click();
        await expect(maya.page.getByText('Trash is empty')).toBeVisible({ timeout: 60_000 });
    });

    test('Sam closes the sheet once the share is made: Lee keeps the file', async () => {
        const copy = 'pier (cleaned).jpg';
        // Shared, and the family's list of shares is being written as the sheet closes.
        const list = await holds(/\/documents\/family-shares/, 'PUT');
        await sharesClean('pier.jpg');
        await list.asked;
        await sam.page.keyboard.press('Escape');
        await expect(dialog(sam.page)).toHaveCount(0);
        list.release();
        await expect(fileRow(sam.page, copy)).toBeVisible({ timeout: 60_000 });
        await sam.page.waitForLoadState('networkidle');
        await sam.page.unrouteAll({ behavior: 'ignoreErrors' });
        await expectCleaned(await downloadsShared(lee, copy));
    });

    test('Maya removes Sam: the key change carries the share, and Ana still opens it under the new key', async () => {
        const before = await shareRow(db, ana.email);
        // Sam's browser holds the family's folders, and is away while he is removed.
        await sam.page.goto('/app/drive');
        await expect.poll(() => familyMirrors(sam.page), { timeout: 60_000 }).not.toEqual([]);
        await sam.page.goto('about:blank');
        // Another of his is open on what a file of the family's says of itself.
        const looking = (await freshDevice(sam)).page;
        await looking.goto('/app/search#q=plan.txt');
        await looking.getByRole('button', { name: 'More for plan.txt' }).click({ timeout: 90_000 });
        await looking.getByRole('menuitem', { name: /^Info/ }).click();
        await expect(dialog(looking)).toContainText('plan.txt');
        await maya.page.goto('/app/family');
        const rotated = await rotationsDone(maya.page);
        await maya.page.getByRole('button', { name: 'More for Sam Holm' }).click();
        await maya.page.getByRole('menuitem', { name: 'Remove from family' }).click();
        await maya.page
            .getByRole('alertdialog', { name: `Remove Sam from ${family}?` })
            .getByRole('button', { name: 'Remove from family' })
            .click();
        const sheet = maya.page.getByRole('dialog', { name: 'Remove Sam' });
        await expect(sheet.locator('[data-outcome="removed"]')).toBeVisible({ timeout: 180_000 });
        // It closes with the family's folder, and nothing of the file stays behind it.
        await expect(dialog(looking)).toHaveCount(0, { timeout: 120_000 });
        await expect(looking.getByText('plan.txt')).toHaveCount(0);
        await looking.context().close();
        await sheet.getByRole('button', { name: 'Done' }).click();
        await waitForRotation(maya.page, rotated, 180_000);
        // Sealed again under the new key, by Maya; still Sam's share.
        await expect
            .poll(async () => (await shareRow(db, ana.email)).key_epoch, { timeout: 120_000 })
            .toBeGreaterThan(before.key_epoch);
        const after = await shareRow(db, ana.email);
        expect(after.revoked_at).toBeNull();
        expect(after.granter_user_id).toBe(await userIdOf(db, maya.email));
        expect(after.shared_by).toBe(await userIdOf(db, sam.email));
        await maya.page.screenshot({ path: test.info().outputPath('03-maya-removed.png') });
        // The cleaned photo's share is on the family's list like any other: carried, and still clean.
        const photo = await shareRow(db, lee.email);
        expect(photo.revoked_at).toBeNull();
        expect(photo.granter_user_id).toBe(await userIdOf(db, maya.email));
        await expectCleaned(await downloadsShared(await freshDevice(lee), CLEANED));
        // A fresh device for Ana: nothing cached from before the key change.
        ana = await freshDevice(ana);
        await opensShared(ana, 'plan.txt', text);
        // Sealed by Maya now, but still Sam's share in the family, checked by his record: no warning.
        const item = ana.page.locator('[data-shared="plan.txt"]');
        await expect(item).toContainText(`From Sam in ${family}`);
        await expect(item.locator('[data-family-unverified]')).toHaveCount(0);
        await ana.page.screenshot({
            path: test.info().outputPath('04-ana-opens-after-removal.png'),
        });
        // Back in My files, where all Sam's browser hears is a list of families without this one: it
        // asks about it, and lets go of what it kept.
        await sam.page.goto('/app/drive');
        await expect.poll(() => familyMirrors(sam.page), { timeout: 60_000 }).toEqual([]);
        await expect(sam.page.getByRole('link', { name: family, exact: true })).toHaveCount(0);
    });

    test('Maya turns sharing Off: the share ends at once, Ana loses it, and the file gets new keys', async () => {
        const plan = await nodeOf(db, ana.email);
        await setSharing(maya, 'No one', true);
        expect((await shareRow(db, ana.email)).revoked_at).not.toBeNull();
        // Maya's device re-keys every item the setting ended a share on, in the background.
        await expect
            .poll(async () => (await nodeOf(db, ana.email)).key_epoch, { timeout: 180_000 })
            .toBeGreaterThan(plan.key_epoch);
        await expect.poll(() => rekeysDue(db, plan.workspace_id), { timeout: 60_000 }).toBe(0);
        await ana.page.goto('/app/shared');
        await expect(ana.page.locator('[data-shared="plan.txt"]')).toHaveCount(0, {
            timeout: 60_000,
        });
        await ana.page.screenshot({ path: test.info().outputPath('05-ana-lost-it.png') });
    });
});
