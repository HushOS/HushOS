import { createHmac } from 'node:crypto';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { mailSubjects, newPage, PASSWORD, registerAccount } from './helpers';

/*
 * Passkeys and security keys as the second step, and the default method, in the web app
 * (docs/two-step-design.md 3, 12), against a server that offers two-step sign-in. The key is
 * Chromium's virtual authenticator, driven over the DevTools protocol: the page runs the real
 * WebAuthn ceremony through the browser, and the server verifies what the browser hands back.
 * What is proved here and nowhere else: the browser's sheet is asked for only on a press; the
 * step opens on the account's usual way, with the rest behind Use another way; a key answers
 * the step for a change as well as a sign-in; and the WebAuthn library is not part of the
 * sign-in page's first load.
 */

test.beforeEach(({ browserName }) => {
    // The virtual authenticator is the DevTools protocol's, which only Chromium speaks.
    test.skip(browserName !== 'chromium', 'The virtual authenticator needs Chromium.');
});

/*
 * The WebAuthn library, told by what it carries and not by its file's name: a production build
 * names the chunk by a hash, the dev server by the package. These are its own words, in either.
 */
const LIBRARY = 'WebAuthn is not supported in this browser';
/* Every script the page fetches from here on; the answer is whether any of them is the library. */
function scriptsFetched(page: Page) {
    const bodies: Promise<string>[] = [];
    page.on('response', (response) => {
        const type = response.headers()['content-type'] ?? '';
        if (/javascript/.test(type)) bodies.push(response.text().catch(() => ''));
    });
    return {
        count: () => bodies.length,
        library: async () => (await Promise.all(bodies)).some((body) => body.includes(LIBRARY)),
    };
}
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const section = (p: Page) => p.getByRole('region', { name: 'Two-step sign-in' });
const stepHeading = (p: Page) => p.getByRole('heading', { name: 'Enter your app’s code' });
const inApp = (p: Page) => expect(p).toHaveURL(/\/app/, { timeout: 60_000 });
const keyRows = (p: Page) => section(p).locator('[data-two-step-key-row]');
/* What a change said, in its toast: the same words may also be a line of Recent activity. */
const toast = (p: Page, words: string) =>
    p.locator('[data-slot=toast]').getByText(words, { exact: true });

/*
 * A security key plugged into this page: a CTAP2 key over USB that holds no resident keys and
 * asks for no PIN, as the server asks of one. It is touched as soon as it is asked.
 */
async function plugIn(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
            protocol: 'ctap2',
            transport: 'usb',
            hasResidentKey: false,
            hasUserVerification: false,
            isUserVerified: false,
            automaticPresenceSimulation: true,
        },
    });
    return {
        credentials: async () =>
            (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials,
    };
}

async function account(browser: Browser) {
    const page = await newPage(browser);
    const person = await registerAccount(page);
    await page.goto('/app/settings/security', { waitUntil: 'networkidle' });
    await expect(section(page)).toBeVisible();
    return { page, ...person };
}

async function signOut(page: Page) {
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/, { timeout: 60_000 });
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await page.waitForLoadState('networkidle');
}

async function enterPassword(page: Page, email: string) {
    await page.getByRole('textbox', { name: /email/i }).fill(email);
    const field = page.locator('input[autocomplete=current-password]');
    await field.fill(PASSWORD);
    await field.press('Enter');
}

/* An action of a row, in the menu at its end. */
async function rowMenu(page: Page, row: string, action: string) {
    await section(page)
        .getByRole('button', { name: `More for ${row}`, exact: true })
        .click();
    await page.getByRole('menuitem', { name: action, exact: true }).click();
}
/* Everything on the account's log: See all, from the line under the section. */
async function seeAll(page: Page) {
    await page.getByRole('link', { name: 'See all recent activity' }).click();
    const log = page.getByRole('list', { name: 'Recent security activity' });
    await expect(log).toBeVisible({ timeout: 60_000 });
    return log;
}

async function another(scope: Page | Locator, way: string) {
    await scope.getByRole('button', { name: 'Use another way' }).click();
    await scope.getByRole('button', { name: way, exact: true }).click();
}

/* The ten codes on screen, then Done. */
async function saveCodes(page: Page) {
    await expect(dialog(page).getByRole('heading', { name: 'Save your backup codes' })).toBeVisible(
        { timeout: 60_000 },
    );
    const codes = await dialog(page)
        .getByRole('list', { name: 'Backup codes' })
        .locator('li')
        .allInnerTexts();
    await dialog(page).getByRole('button', { name: 'Done' }).click();
    await expect(dialog(page)).toHaveCount(0);
    return codes;
}

/* RFC 6238, as an authenticator app computes it from the key the page shows. */
function totp(base32: string, step = Math.floor(Date.now() / 30_000)) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const character of base32.replace(/\s/g, '').toUpperCase())
        bits += alphabet.indexOf(character).toString(2).padStart(5, '0');
    const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const mac = createHmac('sha1', key).update(counter).digest();
    const offset = mac[mac.length - 1]! & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('a security key turns the step on, signs in by itself, and is the step for removing itself', async ({
    browser,
}) => {
    test.setTimeout(420_000);
    const { page, email } = await account(browser);
    const key = await plugIn(page);
    // What the last test looks for on the sign-in page, seen here where it is used, so that
    // test cannot pass by looking for the wrong thing.
    const fetched = scriptsFetched(page);

    // Adding: the password, then the key, asked only on the press of Add.
    await section(page).getByRole('button', { name: 'Turn on two-step sign-in' }).click();
    await dialog(page).getByRole('button', { name: 'Passkey', exact: true }).click();
    // The only browser on the account: there is no other device to offer to sign out.
    await expect(dialog(page).getByRole('heading', { name: 'Add a passkey' })).toBeVisible();
    await expect(dialog(page).getByRole('checkbox')).toHaveCount(0);
    await dialog(page).getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await expect(dialog(page).getByRole('heading', { name: 'Add your passkey' })).toBeVisible({
        timeout: 60_000,
    });
    // The options are here and the key is plugged in, but nothing has asked it yet.
    expect(await key.credentials()).toHaveLength(0);
    await dialog(page).getByLabel('Name').fill('Desk key');
    await dialog(page).getByRole('button', { name: 'Add and turn on' }).click();
    const codes = await saveCodes(page);
    expect(codes).toHaveLength(10);
    expect(await key.credentials()).toHaveLength(1);
    expect(await fetched.library()).toBe(true);

    // The list: the key by its name, not synced, and the step on by it alone.
    await expect(section(page).locator('[data-two-step=on]')).toBeVisible();
    await expect(keyRows(page)).toHaveCount(1);
    await expect(keyRows(page).first()).toContainText('Desk key');
    await expect(keyRows(page).first()).not.toContainText('Saved in a password manager');
    await expect(section(page).getByText('10 left')).toBeVisible();
    await expect
        .poll(async () => (await mailSubjects(email)).join('\n'), { timeout: 30_000 })
        .toContain('Two-step sign-in is on');

    // Signing in: the step opens on the key and asks it by itself, with no press. The key
    // answers, and the app opens.
    await signOut(page);
    const before = (await key.credentials())[0]!.signCount;
    await enterPassword(page, email);
    await inApp(page);
    expect((await key.credentials())[0]!.signCount).toBeGreaterThan(before);

    // The log says how, by the kind of method and never the key's name.
    await page.goto('/app/settings/security', { waitUntil: 'networkidle' });
    const activity = await seeAll(page);
    await expect(activity).toContainText(
        'Signed in with your password and a passkey or security key',
    );
    await expect(activity).not.toContainText('Desk key');

    // Renaming needs no password: it is a label.
    await page.goto('/app/settings/security', { waitUntil: 'networkidle' });
    await rowMenu(page, 'Desk key', 'Rename');
    await dialog(page).getByLabel('Name').fill('Blue key');
    await dialog(page).getByRole('button', { name: 'Save name' }).click();
    await expect(keyRows(page).first()).toContainText('Blue key', { timeout: 60_000 });

    // The only method: its menu turns the step off, and the key itself answers the step for it.
    await rowMenu(page, 'Blue key', 'Turn off');
    const off = dialog(page);
    await expect(off.getByRole('heading', { name: 'Turn off two-step sign-in?' })).toBeVisible();
    await off.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await expect(off.getByText('Passkey or security key', { exact: true })).toBeVisible({
        timeout: 60_000,
    });
    await off.getByRole('button', { name: 'Turn off' }).click();
    await expect(section(page).locator('[data-two-step=off]')).toBeVisible({ timeout: 60_000 });
    await expect(keyRows(page)).toHaveCount(0);
    await expect
        .poll(async () => (await mailSubjects(email)).join('\n'), { timeout: 30_000 })
        .toContain('Two-step sign-in is off');
    await page.context().close();
});

test('the step opens on the default, the rest wait behind Use another way, and Ask first moves it', async ({
    browser,
}) => {
    test.setTimeout(480_000);
    const { page, email } = await account(browser);
    const key = await plugIn(page);

    // The app first: it is the default.
    await section(page).getByRole('button', { name: 'Turn on two-step sign-in' }).click();
    await dialog(page).getByRole('button', { name: 'Authenticator app' }).click();
    await dialog(page).getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog(page).getByRole('button', { name: 'Continue' }).click();
    await expect(
        dialog(page).getByRole('img', { name: 'A code for your authenticator app' }),
    ).toBeVisible({ timeout: 60_000 });
    const secret = await dialog(page).locator('[data-two-step-key]').innerText();
    // This step's code: still inside the server's window if the clock turns before it looks.
    await dialog(page).getByLabel('Code from your authenticator app').fill(totp(secret));
    await dialog(page).getByRole('button', { name: 'Turn on' }).click();
    const codes = await saveCodes(page);

    // Then a key, with a backup code as the step for adding it.
    await section(page).getByRole('button', { name: 'Add passkey or security key' }).click();
    const add = dialog(page);
    await add.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await expect(add.getByLabel('Code from your authenticator app')).toBeVisible({
        timeout: 60_000,
    });
    await another(add, 'Backup code');
    await add.getByRole('textbox', { name: 'Backup code' }).fill(codes[0]!);
    await add.getByRole('button', { name: 'Continue' }).click();
    await expect(add.getByRole('heading', { name: 'Add your passkey' })).toBeVisible({
        timeout: 60_000,
    });
    // A second method turns nothing on: no devices are offered for removal.
    await expect(add.getByRole('checkbox')).toHaveCount(0);
    await add.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(keyRows(page)).toHaveCount(1, { timeout: 60_000 });
    await expect(keyRows(page).first()).toContainText('Security key');
    await expect
        .poll(async () => (await mailSubjects(email)).join('\n'), { timeout: 30_000 })
        .toContain('A passkey or security key was added');

    // The app is still asked first, and says so; the key's menu offers to be.
    const appRow = section(page).locator('[data-two-step-app]');
    const keysRow = section(page).locator('[data-two-step-keys]');
    await expect(appRow.getByText('Asked first', { exact: true })).toBeVisible();
    await expect(keysRow.getByText('Asked first', { exact: true })).toHaveCount(0);
    // One key is its kind's row, and another is added from its menu.
    await expect(keyRows(page)).toHaveCount(1);
    await section(page).getByRole('button', { name: 'More for Security key' }).click();
    await expect(page.getByRole('menuitem')).toHaveText([
        'Rename',
        'Ask first',
        'Add another',
        'Remove',
    ]);
    await page.keyboard.press('Escape');
    await expect(page.locator('[role=menu]')).toHaveCount(0);

    // So a sign-in opens on the code, and the key is one of the other ways.
    await signOut(page);
    await enterPassword(page, email);
    await expect(stepHeading(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByLabel('Code from your authenticator app')).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Use your passkey' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Passkey', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Use another way' }).click();
    const ways = page.getByRole('list', { name: 'Other ways' }).getByRole('button');
    await expect(ways).toHaveCount(3);
    await expect(ways.nth(0)).toHaveAccessibleName('Passkey');
    await expect(ways.nth(1)).toHaveAccessibleName('Backup code');
    await expect(ways.nth(2)).toHaveAccessibleName('Recovery phrase');
    // Chosen from the list the key waits for a press.
    await ways.nth(0).click();
    await expect(page.getByRole('heading', { name: 'Use your passkey' })).toBeVisible();
    await page.getByRole('button', { name: 'Continue' }).click();
    await inApp(page);

    // Ask first: no password, and the next sign-in opens on the key.
    await page.goto('/app/settings/security', { waitUntil: 'networkidle' });
    await rowMenu(page, 'Security key', 'Ask first');
    await expect(toast(page, 'Passkey is now asked first')).toBeVisible({
        timeout: 60_000,
    });
    await expect(
        section(page).locator('[data-two-step-keys]').getByText('Asked first', { exact: true }),
    ).toBeVisible();
    await section(page).getByRole('button', { name: 'More for authenticator app' }).click();
    await expect(page.getByRole('menuitem', { name: 'Ask first' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[role=menu]')).toHaveCount(0);
    await expect(await seeAll(page)).toContainText('Default changed to passkey or security key');

    // Opened on the key again, which answers by itself.
    await signOut(page);
    const again = (await key.credentials())[0]!.signCount;
    await enterPassword(page, email);
    await inApp(page);
    expect((await key.credentials())[0]!.signCount).toBeGreaterThan(again);

    // Removing the key (not the last method) is Remove, and the app is the default again.
    await page.goto('/app/settings/security', { waitUntil: 'networkidle' });
    await rowMenu(page, 'Security key', 'Remove');
    const remove = dialog(page);
    await expect(
        remove.getByRole('heading', { name: 'Remove this passkey or security key?' }),
    ).toBeVisible();
    await remove.getByLabel('Password', { exact: true }).fill(PASSWORD);
    // The step for it opens on the default too: the key that is about to go.
    await expect(remove.getByText('Passkey or security key', { exact: true })).toBeVisible({
        timeout: 60_000,
    });
    await remove.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(toast(page, 'Passkey or security key removed')).toBeVisible({
        timeout: 60_000,
    });
    await expect(keyRows(page)).toHaveCount(0);
    await expect(section(page).locator('[data-two-step=on]')).toBeVisible();
    await expect(await seeAll(page)).toContainText('Default changed to authenticator app');
    await page.context().close();
});

test('the WebAuthn library is not part of the sign-in page’s first load', async ({ browser }) => {
    test.setTimeout(180_000);
    const page = await newPage(browser);
    const fetched = scriptsFetched(page);
    await page.goto('/login', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    expect(fetched.count()).toBeGreaterThan(3);
    expect(await fetched.library()).toBe(false);
    await page.context().close();
});
