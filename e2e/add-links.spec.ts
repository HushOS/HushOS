import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { grip, newContext, newFolder, registerAccount, sampleFiles, sha256 } from './helpers';

/*
 * A link that lets people add files (docs/editable-links-design.md). The owner makes one for a folder,
 * with a title and a password; somebody without an account opens it, sees nothing of the folder and
 * sends a file while the owner is away; the owner's device adds it as it is opened again, byte for byte
 * and named after who sent it. Turned off, the link takes nothing more.
 */

test.describe.configure({ mode: 'serial' });

let owner: Page;
let sender: Page;
let samples: ReturnType<typeof sampleFiles>;
let url: string;

const PASSWORD = 'open sesame';
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');

async function openSharing() {
    await owner.goto('/app/drive');
    await row(owner, 'Midsummer').locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Share', exact: true }).click();
}

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    samples = sampleFiles();
    owner = await (await newContext(browser)).newPage();
    await registerAccount(owner);
    await newFolder(owner);
    await owner.getByPlaceholder('Reports/2026').fill('Midsummer');
    await owner.keyboard.press('Enter');
    await row(owner, 'Midsummer').getByRole('link', { name: 'Midsummer' }).click();
    await expect(owner).toHaveURL(/\/app\/drive\/f\//);
    await owner.locator('input[type=file]').first().setInputFiles(samples.files.markdown);
    await expect(row(owner, 'notes.md')).toBeVisible({ timeout: 90_000 });
});
test.afterAll(async () => {
    await owner.context().close();
    await sender?.context().close();
});

test('the owner makes a link with a title and a password', async () => {
    await openSharing();
    const sheet = dialog(owner).first();
    await sheet.getByRole('button', { name: 'New link' }).click();
    await sheet.getByRole('radio', { name: 'Can add files' }).click();
    await sheet.getByLabel('Title (optional)').fill('Photos from Friday');
    await sheet.getByLabel('Password (optional)').fill(PASSWORD);
    await sheet.getByRole('button', { name: 'Make link' }).click();
    const link = sheet.locator('[data-link]');
    await expect(link).toContainText('Photos from Friday', { timeout: 60_000 });
    url = (await link.locator('button[data-url]').getAttribute('data-url'))!;
    expect(url).toMatch(/\/add\/[A-Za-z0-9_-]{43}#[A-Za-z0-9_-]{43}$/);
});

test('someone without an account sends a file and sees nothing of the folder', async ({
    browser,
}) => {
    test.setTimeout(180_000);
    // Nobody's device is there to take the file in: it waits.
    await owner.goto('about:blank');
    sender = await (await newContext(browser)).newPage();
    await sender.goto(url);
    await expect(sender.getByRole('heading', { name: 'This link has a password' })).toBeVisible({
        timeout: 60_000,
    });
    await sender.getByLabel('Password', { exact: true }).fill('wrong password');
    await sender.getByRole('button', { name: 'Open' }).click();
    await expect(sender.getByText('That password didn’t work.')).toBeVisible({ timeout: 60_000 });
    await sender.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await sender.getByRole('button', { name: 'Open' }).click();
    await expect(sender.getByRole('heading', { name: 'Photos from Friday' })).toBeVisible({
        timeout: 60_000,
    });
    await expect(sender.locator('body')).not.toContainText('Midsummer');
    await expect(sender.locator('body')).not.toContainText('notes.md');

    await sender.getByLabel('Your name (optional)').fill('Maya');
    await sender.locator('input[type=file]').setInputFiles(samples.files.binary);
    await expect(sender.getByRole('heading', { name: 'Sent', exact: true })).toBeVisible({
        timeout: 90_000,
    });
});

test('the owner’s device adds the file, byte for byte, with the name its sender typed', async () => {
    test.setTimeout(240_000);
    await owner.goto('/app/drive');
    await row(owner, 'Midsummer').getByRole('link', { name: 'Midsummer' }).click();
    const file = row(owner, 'payload.bin');
    // Looked for as the tab is shown, and once a minute.
    await expect(file).toBeVisible({ timeout: 120_000 });
    await expect(file).toContainText('Maya, by link');
    await file.locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Download', exact: true }).first().click();
    // A computer may run a .bin, and nobody vouches for who sent it: asked once, before it is saved.
    const [download] = await Promise.all([
        owner.waitForEvent('download'),
        owner.getByRole('alertdialog').getByRole('button', { name: 'Download' }).click(),
    ]);
    expect(sha256(readFileSync((await download.path())!))).toBe(
        sha256(readFileSync(samples.files.binary)),
    );
});

test('turned off, the link takes nothing more, on a page open before too', async ({ browser }) => {
    test.setTimeout(180_000);
    await openSharing();
    const sheet = dialog(owner).first();
    const link = sheet.locator('[data-link]');
    await link.getByRole('button', { name: 'More for this link' }).click();
    await owner.getByRole('menuitem', { name: 'Turn off link' }).click();
    await dialog(owner).getByRole('button', { name: 'Turn off link' }).click();
    // Off, and nothing to copy: its row stays only for what it brought, which can still be undone.
    await expect(link).toContainText('Link ended', { timeout: 60_000 });
    await expect(link).toContainText('brought 1 file');
    await expect(link.getByRole('button', { name: 'Undo its changes' })).toBeVisible();
    await expect(link.locator('button[data-url]')).toHaveCount(0);

    await sender.locator('input[type=file]').setInputFiles(samples.files.text);
    await expect(sender.getByText('This link no longer works')).toBeVisible({ timeout: 60_000 });
    const late = await (await newContext(browser)).newPage();
    await late.goto(url);
    await expect(late.getByRole('heading', { name: 'This link no longer works' })).toBeVisible({
        timeout: 60_000,
    });
    await late.context().close();
});
