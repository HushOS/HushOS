import { expect, test, type Page } from '@playwright/test';
import { newContext, registerAccount } from './helpers';

/*
 * An invite between people: the inviter's page shows a link, someone who
 * signs up through it sees the inviter's name, and once their account is set
 * up both sides hold the extra storage. Whatever the instance's base
 * allowance is, each side ends one bonus above it, and the inviter's page
 * counts the person who joined.
 */

test.describe.configure({ mode: 'serial' });

let inviter: Page;
let code: string;
let baseGB: number;

const storageMeter = (p: Page) =>
    p.locator('aside, [data-slot=sidebar]').getByText(/of \d+(\.\d+)? GB used/);

async function quotaOf(p: Page) {
    const text = await storageMeter(p).first().textContent();
    return Number(/of ([\d.]+) GB used/.exec(text ?? '')?.[1]);
}

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    inviter = await (await newContext(browser)).newPage();
    await registerAccount(inviter, 'Ines Inviter');
    await expect(storageMeter(inviter).first()).toBeVisible({ timeout: 60_000 });
    baseGB = await quotaOf(inviter);
});
test.afterAll(async () => {
    await inviter.context().close();
});

test('the invite page shows a link and a code to copy, and nobody has joined yet', async ({
    browserName,
}) => {
    await inviter.goto('/app/referrals', { waitUntil: 'networkidle' });
    const signup = inviter.locator('[data-earned=signup]');
    await expect(signup).toContainText('for each of you');
    const link = await inviter.locator('[data-invite=link] .font-mono').innerText();
    expect(link).toMatch(/\/r\/[a-z2-9]{8}$/);
    code = /\/r\/([a-z2-9]{8})$/.exec(link.trim())![1]!;
    // The code people type is the one in the link.
    await expect(inviter.locator('[data-invite=code] .font-mono')).toHaveText(code);
    await expect(signup).toContainText('Up to');
    await expect(signup).toContainText('0 of 5 seats taken');
    await expect(signup).not.toContainText('joined');

    // Each button copies its own value, whole: the link opens by itself wherever it is pasted.
    const reads = browserName !== 'webkit';
    if (reads) await inviter.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const copied = () => inviter.evaluate(() => navigator.clipboard.readText());
    await inviter.getByRole('button', { name: 'Copy link' }).click();
    await expect(inviter.getByRole('button', { name: 'Copied' })).toBeVisible();
    if (reads) expect(await copied()).toBe(`${new URL(inviter.url()).origin}/r/${code}`);
    await inviter.getByRole('button', { name: 'Copy invite code' }).click();
    if (reads) await expect.poll(copied).toBe(code);
});

test('someone who joins through the link gives both sides the bonus', async ({ browser }) => {
    test.setTimeout(300_000);
    const joiner = await (await newContext(browser)).newPage();
    await joiner.goto(`/r/${code}`, { waitUntil: 'networkidle' });
    await expect(
        joiner.getByRole('heading', { name: 'Ines Inviter invited you to HushOS.' }),
    ).toBeVisible();
    // The control is a real link styled as a button; its href carries the code.
    const href = await joiner
        .getByRole('link', { name: /Create your account/ })
        .getAttribute('href');
    expect(href).toBe(`/register?ref=${code}`);
    await joiner.goto(href!, { waitUntil: 'networkidle' });
    // Whose invite it is and what it gives, never the code in a field.
    await expect(joiner.locator('[data-invite=friend]')).toHaveText(
        'Ines Inviter invited you · 1 GB more for you both',
    );
    await expect(joiner.getByLabel('Invite code', { exact: true })).toHaveCount(0);
    // The sign-up flow from here is the ordinary one; the code rides along.
    await registerAccount(joiner, 'Jo Joiner', undefined, { viaCurrentPage: true });
    await expect(storageMeter(joiner).first()).toBeVisible({ timeout: 60_000 });
    expect(await quotaOf(joiner)).toBe(baseGB + 1);
    await joiner.context().close();

    await inviter.goto('/app/referrals', { waitUntil: 'networkidle' });
    const signup = inviter.locator('[data-earned=signup]');
    await expect(signup).toContainText('1 joined');
    await expect(signup).toContainText(/1 of \d+ GB/);
    // They take their seat the first time the inviter sees it, and are simply there after that.
    await expect(signup.locator('[data-seat=new]')).toHaveCount(1);
    await inviter.reload({ waitUntil: 'networkidle' });
    await expect(signup.locator('[data-seat=taken]')).toHaveCount(1);
    await expect(signup.locator('[data-seat=new]')).toHaveCount(0);
    await inviter.goto('/app/drive', { waitUntil: 'networkidle' });
    await expect(storageMeter(inviter).first()).toBeVisible({ timeout: 60_000 });
    expect(await quotaOf(inviter)).toBe(baseGB + 1);
});

test('someone who types the code at sign-up gets the bonus the same way', async ({ browser }) => {
    test.setTimeout(300_000);
    const typer = await (await newContext(browser)).newPage();
    await typer.goto('/register', { waitUntil: 'networkidle' });
    // The code waits behind "Add an invite code", so it never reads as a password or as the
    // code from the email.
    await expect(typer.getByLabel('Invite code', { exact: true })).toBeHidden();
    await typer.getByRole('button', { name: 'Add an invite code' }).click();
    await expect(typer.getByLabel('Invite code', { exact: true })).toBeFocused();
    // A code nobody issued is refused before any email goes out.
    await typer.getByLabel('Invite code', { exact: true }).fill('nobody-has-this');
    await typer.getByRole('textbox', { name: /^email/i }).fill('typo@hushos.local');
    await typer.locator('form button[type=submit]').click();
    await expect(typer.getByText('We don’t know that code.')).toBeVisible();
    // The whole link does as well as the code in it, and says whose it is before Continue.
    await typer
        .getByLabel('Invite code', { exact: true })
        .fill(`${new URL(typer.url()).origin}/r/${code.toUpperCase()}`);
    await typer.getByLabel('Invite code', { exact: true }).blur();
    await expect(typer.locator('[data-invite=friend]')).toContainText('Ines Inviter invited you');
    await registerAccount(typer, 'Ty Typer', undefined, { viaCurrentPage: true });
    await expect(storageMeter(typer).first()).toBeVisible({ timeout: 60_000 });
    expect(await quotaOf(typer)).toBe(baseGB + 1);
    await typer.context().close();
    await inviter.goto('/app/referrals', { waitUntil: 'networkidle' });
    await expect(inviter.locator('[data-earned=signup]')).toContainText('2 joined');
});

test('where a server gives nothing for an invite, the page promises nothing', async () => {
    await inviter.route('**/api/billing/referrals', async (route) => {
        const answer = await route.fetch();
        const nothing = { count: 0, bytes: '0', bonusBytes: '0', capBytes: '0' };
        const json = { ...(await answer.json()), joined: 0, signup: nothing, paid: nothing };
        await route.fulfill({ response: answer, json });
    });
    await inviter.goto('/app/referrals', { waitUntil: 'networkidle' });
    await expect(inviter.locator('[data-earned=signup]')).toContainText('None yet');
    await expect(inviter.locator('[data-invite=code]')).toContainText(code);
    await expect(inviter.getByText(/\d GB for|Up to|Space you earn/)).toHaveCount(0);
    await inviter.unroute('**/api/billing/referrals');
});

test('where the browser refuses to copy, one click selects the whole address', async () => {
    const url = 'https://drive.example:8443/r/abcdefgh';
    await inviter.route('**/api/billing/referrals', async (route) => {
        const answer = await route.fetch();
        await route.fulfill({ response: answer, json: { ...(await answer.json()), url } });
    });
    await inviter.goto('/app/referrals', { waitUntil: 'networkidle' });
    await inviter.locator('[data-invite=link] .font-mono').click();
    // Without https:// an address with a port isn't a link to whoever it is pasted for.
    expect(await inviter.evaluate(() => getSelection()?.toString())).toBe(url);
    await inviter.unroute('**/api/billing/referrals');
});

test('an invite link that resolves to nobody says so and still offers sign-up', async ({
    browser,
}) => {
    const visitor = await (await newContext(browser)).newPage();
    await visitor.goto('/r/zzzzzzzz', { waitUntil: 'networkidle' });
    await expect(
        visitor.getByRole('heading', { name: 'This invite link is not valid any more.' }),
    ).toBeVisible();
    await expect(visitor.getByRole('link', { name: /Create your account/ })).toBeVisible();
    await visitor.context().close();
});
