import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
    hydrated,
    landedOnHome,
    mailSubjects,
    newContext,
    newPage,
    openPhrase,
    PASSWORD,
    registerAccount,
    signupCode,
    verificationLink,
} from './helpers';

/*
 * Creating an account on the web, in one tab and across two (docs/opaque-auth-design.md, "The
 * sign-up code"): the code from the email, its link opened in another browser, a tab with a twin,
 * a reload half way, and the ways of keeping the recovery kit. The code's own rules are tested
 * beside them, in packages/auth/src/signup-code.test.ts.
 */
const someone = () => `signup-${Date.now()}-${randomBytes(3).toString('hex')}@hushos.local`;
const codeField = (page: Page) => page.getByLabel('Code from the email');
const digit = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const at = (page: Page, step: number) =>
    expect(page.getByText(`Step ${step} of 4`)).toBeAttached({ timeout: 60_000 });

/* From the first page to the one that asks for the code. */
async function askFor(page: Page, email: string) {
    await page.goto('/register', { waitUntil: 'networkidle' });
    const field = page.getByRole('textbox', { name: /^email/i });
    await hydrated(field);
    await at(page, 1);
    await field.fill(email);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Enter the code' })).toBeVisible({
        timeout: 60_000,
    });
    await at(page, 2);
    await expect(page.getByText(email)).toBeVisible();
}

/* The name and password step, and on to the kit. */
async function finishDetails(page: Page, email: string, name = 'Maya Lindqvist') {
    await expect(page.getByRole('heading', { name: 'Your name and password' })).toBeVisible({
        timeout: 60_000,
    });
    await at(page, 3);
    await expect(page.getByText(email)).toBeVisible();
    await hydrated(page.getByRole('textbox', { name: 'Name' }));
    await page.getByRole('textbox', { name: 'Name' }).fill(name);
    await page.locator('input[autocomplete=new-password]').fill(PASSWORD);
    await page.locator('input[autocomplete=new-password]').press('Enter');
    await expect(page.getByRole('list', { name: 'Recovery phrase' })).toBeVisible({
        timeout: 120_000,
    });
    await at(page, 4);
}

test('one tab from the email to the first file: code, one password, download, in', async ({
    browser,
}) => {
    test.setTimeout(300_000);
    const page = await newPage(browser);
    const email = someone();
    await askFor(page, email);
    const code = await signupCode(email);

    // A wrong code says so under the field, empties it and keeps the cursor there.
    await codeField(page).fill(digit(code));
    await expect(page.getByRole('alert')).toContainText('That isn’t the code');
    await expect(codeField(page)).toHaveValue('');
    await expect(codeField(page)).toBeFocused();

    // Too few, sent with Enter, is not a try.
    await page.keyboard.type('12');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toContainText('Enter the six digits');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');

    // A reload half way keeps the address and this tab's half of the code.
    await page.reload({ waitUntil: 'networkidle' });
    await hydrated(codeField(page));
    // Pasted as people copy it; the sixth digit sends it.
    await codeField(page).fill(` ${code.slice(0, 3)} ${code.slice(3)} `);
    await finishDetails(page, email);

    // One blue button: Download, until the kit is kept; then Continue, and no word check.
    const next = page.getByRole('button', { name: 'Continue', exact: true });
    await expect(next).toBeDisabled();
    const words = await page.getByRole('list', { name: 'Recovery phrase' }).allInnerTexts();
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download kit' }).click(),
    ]);
    const kit = readFileSync((await download.path())!, 'utf8');
    for (const word of words.join(' ').match(/[a-z]+/g)!) expect(kit).toContain(word);
    // Still here: nothing moves until the person says so.
    await expect(page.getByRole('list', { name: 'Recovery phrase' })).toBeVisible();
    await next.click();
    await landedOnHome(page);
    // Kept as saved: the phrase's own page no longer asks whether it is.
    await openPhrase(page);
    await expect(page.getByRole('button', { name: 'I’ve saved it' })).toHaveCount(0);
    // The words were shown at once only because they had just been made. The same address, opened
    // by whoever sits at this browser, asks for the password; a wrong one and Cancel show nothing.
    await page.goto('/setup/recovery-key?reason=signup', { waitUntil: 'networkidle' });
    const dialog = page.getByRole('dialog', { name: 'Show recovery phrase' });
    await dialog.getByLabel('Password', { exact: true }).fill('not the password');
    await dialog.getByRole('button', { name: 'Show phrase', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('That password isn’t right');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Show recovery phrase' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Recovery phrase' })).toHaveCount(0);
    // The link in the email went with the code.
    const other = await newPage(browser);
    const link = new URL(await verificationLink(email, '/register/complete'));
    await other.goto(link.pathname + link.hash, { waitUntil: 'networkidle' });
    await expect(other.getByRole('heading', { name: 'This link has expired' })).toBeVisible();
    await other.context().close();
    await page.context().close();
});

test('the link opened in another browser goes on there, and never moves the tab that asked', async ({
    browser,
}) => {
    test.setTimeout(300_000);
    const asking = await newPage(browser);
    const email = someone();
    await askFor(asking, email);
    const link = new URL(await verificationLink(email, '/register/complete'));
    const other = await newPage(browser);
    await other.goto(link.pathname + link.hash, { waitUntil: 'networkidle' });
    expect(new URL(other.url()).hash).toBe('');
    await finishDetails(other, email);
    // Someone who typed another person's address sees nothing of their opening the link, not
    // on the page, not after a reload, and not by going to the next step's address.
    await expect(asking.getByRole('heading', { name: 'Enter the code' })).toBeVisible();
    await asking.reload({ waitUntil: 'networkidle' });
    await expect(asking.getByRole('heading', { name: 'Enter the code' })).toBeVisible();
    await asking.goto('/register/complete', { waitUntil: 'networkidle' });
    await expect(
        asking.getByRole('heading', { name: 'Open the link from your email' }),
    ).toBeVisible();

    // Printing keeps the page where it is, and Continue then goes in with no word check.
    await other.evaluate(() => {
        window.print = () => void (document.title = 'printed');
    });
    await other.getByRole('button', { name: 'Print', exact: true }).click();
    await expect.poll(() => other.title()).toBe('printed');
    await expect(other.getByRole('list', { name: 'Recovery phrase' })).toBeVisible();
    await other.getByRole('button', { name: 'Continue', exact: true }).click();
    await landedOnHome(other);
    await asking.context().close();
    await other.context().close();
});

test('a tab and its duplicate share one code: the first goes on, the second follows', async ({
    browser,
}) => {
    test.setTimeout(300_000);
    const context: BrowserContext = await newContext(browser);
    const page = await context.newPage();
    const email = someone();
    await askFor(page, email);
    // As Duplicate tab does: a page opened from this one starts with a copy of its sessionStorage.
    const [twin] = await Promise.all([
        context.waitForEvent('page'),
        page.evaluate(() => void window.open('/register/check-email')),
    ]);
    await twin.waitForLoadState('networkidle');
    await expect(twin.getByRole('heading', { name: 'Enter the code' })).toBeVisible();
    await hydrated(codeField(twin));
    const code = await signupCode(email);
    await codeField(page).fill(code);
    await expect(page.getByRole('heading', { name: 'Your name and password' })).toBeVisible({
        timeout: 60_000,
    });
    // Its code is used, by this browser: it goes on with the address already verified.
    await codeField(twin).fill(code);
    await finishDetails(twin, email);
    await context.close();
});

for (const how of ['code', 'link'] as const)
    test(`two tabs verify two addresses, the first by ${how}: it makes no account for the second one’s`, async ({
        browser,
    }) => {
        test.setTimeout(300_000);
        const context = await newContext(browser);
        const first = await context.newPage();
        const [mine, theirs] = [someone(), someone()];
        const verify = async (page: Page, email: string, by: 'code' | 'link') => {
            await askFor(page, email);
            if (by === 'code') await codeField(page).fill(await signupCode(email));
            else {
                const link = new URL(await verificationLink(email, '/register/complete'));
                await page.goto(link.pathname + link.hash, { waitUntil: 'networkidle' });
            }
            await expect(page.getByRole('heading', { name: 'Your name and password' })).toBeVisible(
                { timeout: 60_000 },
            );
            await expect(page.getByText(email)).toBeVisible();
            await hydrated(page.getByRole('textbox', { name: 'Name' }));
        };
        await verify(first, mine, how);
        // A reload before anything else happens keeps the page as it was.
        await first.reload({ waitUntil: 'networkidle' });
        await expect(first.getByText(mine)).toBeVisible();
        await hydrated(first.getByRole('textbox', { name: 'Name' }));
        const second = await context.newPage();
        await verify(second, theirs, 'code');
        // One cookie, two pages: the first still shows its own address, and may not go on with it.
        await first.getByRole('textbox', { name: 'Name' }).fill('Maya Lindqvist');
        await first.locator('input[autocomplete=new-password]').fill(PASSWORD);
        await first.locator('input[autocomplete=new-password]').press('Enter');
        const elsewhere = first.getByRole('heading', { name: 'Continued in another tab' });
        await expect(elsewhere).toBeVisible({ timeout: 60_000 });
        // Nor does a reload make it the other address's page.
        await first.reload({ waitUntil: 'networkidle' });
        await expect(elsewhere).toBeVisible();
        await expect(first.getByText(theirs)).toHaveCount(0);
        await finishDetails(second, theirs);
        await context.close();
    });

test('a new code replaces the old one, and the kept words are checked when no kit was saved', async ({
    browser,
    browserName,
}) => {
    test.setTimeout(300_000);
    const page = await newPage(browser);
    // WebKit under Playwright knows no clipboard permission, and copies without one.
    if (browserName === 'chromium')
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const email = someone();
    await askFor(page, email);
    const old = await signupCode(email);
    await page.getByRole('button', { name: 'Send a new code' }).click();
    await expect(page.getByText(`New code sent to ${email}.`)).toBeVisible();
    const fresh = await signupCode(email, [old]);
    await codeField(page).fill(old);
    await expect(page.getByRole('alert')).toContainText('Check the newest email');
    await codeField(page).fill(fresh);
    await finishDetails(page, email);

    const next = page.getByRole('button', { name: 'Continue', exact: true });
    const otherWay = async (name: string) => {
        await page.getByRole('button', { name: /^(Other ways|Copied)$/ }).click();
        await page.getByRole('menuitem', { name }).click();
        await expect(page.locator('[role=menu]')).toHaveCount(0);
    };
    await otherWay('Show QR code');
    await expect(page.getByRole('img', { name: 'Recovery phrase' })).toBeVisible();
    await otherWay('Hide QR code');
    await expect(page.getByRole('img', { name: 'Recovery phrase' })).toHaveCount(0);
    await otherWay('Copy words');
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
    await next.click();
    await expect(page.getByRole('heading', { name: 'Check three words' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Finish', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Show my words again' }).click();
    // A kit saved after all: the check is not asked for.
    await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download kit' }).click(),
    ]);
    await next.click();
    await landedOnHome(page);
    await page.context().close();
});

test('an address with an account sees the same page, and is told by email', async ({ browser }) => {
    test.setTimeout(300_000);
    const owner = await newPage(browser);
    const { email } = await registerAccount(owner);
    await owner.context().close();
    const page = await newPage(browser);
    await askFor(page, email);
    await codeField(page).fill('123456');
    await expect(page.getByRole('alert')).toContainText('That isn’t the code');
    await expect
        .poll(() => mailSubjects(email), { timeout: 30_000 })
        .toContain('You already have an account · HushOS');
    await page.context().close();
});
