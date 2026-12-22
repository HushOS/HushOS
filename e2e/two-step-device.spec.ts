import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { landedOnHome, mailSubjects, newPage, PASSWORD, registerAccount } from './helpers';

/*
 * Approve on another device as the second step, in the web app (docs/two-step-design.md 12),
 * with two browsers on one account, against a server that offers two-step sign-in. What is
 * proved here and nowhere else: the two pages really exchange the commitment, the code and
 * the signature through the server, each computing its half in the browser; the person
 * chooses the device that turns the method on, none is chosen for them, and the method turns
 * on only with the code that device draws and shows, typed on this one and checked by the
 * server (this browser is sent nothing to check it by); a sign-in asks nothing of the
 * other device until a press; a wrong code and Deny both end the request without signing anyone in, and
 * are counted; the right code signs the other browser in by itself; and a change is not
 * offered the method while the devices are newer than seven days.
 */

test.beforeEach(() => {});

const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const section = (p: Page) => p.getByRole('region', { name: 'Two-step sign-in' });
const activity = (p: Page) => p.getByRole('list', { name: 'Recent security activity' });
const stepHeading = (p: Page) => p.getByRole('heading', { name: 'Approve on another device' });
/* The asking side: what it shows of its request, by state. */
const ask = (scope: Page | Locator, state: string) => scope.locator(`[data-device-ask=${state}]`);
/* The answering side: the requests waiting, as rows of Your devices, and the dialog that answers. */
const waiting = (p: Page) => p.locator('[data-approval]');
const answer = (p: Page) => p.locator('[data-approval-answer]');
const toast = (p: Page, words: string) =>
    p.locator('[data-slot=toast]').getByText(words, { exact: true });
const WRONG = 'Wrong answer to the second step, with another device';
/* The account's whole log, on its own page: a line there is there for good. */
async function openActivity(page: Page) {
    await openAccount(page);
    await page.getByRole('link', { name: 'See all recent activity' }).click();
    await expect(activity(page)).toBeVisible({ timeout: 60_000 });
}
/* The lines of it that say a step failed with another device. */
async function failedSteps(page: Page) {
    await openActivity(page);
    return activity(page).getByText(WRONG, { exact: true });
}
const REFUSED = 'Your other device didn’t approve this.';

/* Sign-in and security, where two-step sign-in is; and Devices, where a request is answered. */
async function openAccount(page: Page) {
    await page.goto('/app/settings/security', { waitUntil: 'networkidle' });
    await expect(section(page)).toBeVisible({ timeout: 60_000 });
}
async function openDevices(page: Page) {
    await page.goto('/app/settings/devices', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Your devices' })).toBeVisible({
        timeout: 60_000,
    });
}

async function enterPassword(page: Page, email: string) {
    await page.getByRole('textbox', { name: /email/i }).fill(email);
    const field = page.locator('input[autocomplete=current-password]');
    await field.fill(PASSWORD);
    await field.press('Enter');
}

async function signOut(page: Page) {
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/, { timeout: 60_000 });
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await page.waitForLoadState('networkidle');
}

/* Two browsers signed in to one new account, both on Account. */
async function twoBrowsers(browser: Browser) {
    const a = await newPage(browser);
    const { email } = await registerAccount(a);
    const b = await newPage(browser);
    await b.goto('/login', { waitUntil: 'networkidle' });
    await enterPassword(b, email);
    await landedOnHome(b);
    await openAccount(a);
    await openAccount(b);
    return { a, b, email };
}

/*
 * On the answering browser: the one request waiting, opened from its row. `says` is what the
 * row and the dialog's heading must read. The banner above the app offers Answer too; the row
 * is the one under Your devices.
 */
/*
 * Opens the one request waiting: the line in the app says it in a sentence (`says`), and the
 * prompt has it as a title, then the device and the place as rows (`device`: its row's label
 * and value as one string, "Calls itself“Chrome on Windows”, new").
 */
async function openRequest(page: Page, says: { line: RegExp; title: string; device: RegExp }) {
    if (!page.url().endsWith('/app/settings/devices')) await openDevices(page);
    await expect(waiting(page)).toHaveCount(1, { timeout: 30_000 });
    await expect(waiting(page)).toContainText(says.line);
    await waiting(page).getByRole('button', { name: 'Answer' }).click();
    await expect(answer(page).getByRole('heading', { name: says.title })).toBeVisible();
    await expect(answer(page).locator('[data-approval-details]')).toContainText(says.device);
}

/* The code the asking browser shows once the other one opened its request: two digits and a word. */
async function codeOn(scope: Page | Locator) {
    const shown = scope.locator('[data-device-code]');
    await expect(shown).toHaveText(/^\d{2} [a-z]+$/, { timeout: 30_000 });
    return shown.innerText();
}

/* Types a code where the other device's is asked for, and presses Approve. */
async function typeCode(page: Page, code: string) {
    const field = answer(page).getByLabel('Code on the other device');
    await expect(field).toBeVisible({ timeout: 30_000 });
    await field.fill(code);
    await answer(page).getByRole('button', { name: 'Approve' }).click();
}

/* A well-formed code that is not `code`: the same word under another number. */
function another(code: string) {
    const [digits, word] = code.split(' ') as [string, string];
    return `${String((Number(digits) + 1) % 100).padStart(2, '0')} ${word}`;
}

test('another browser turns the step on, then answers a sign-in: a wrong code and Deny sign nobody in, the right code does', async ({
    browser,
}) => {
    test.setTimeout(600_000);
    const { a, b, email } = await twoBrowsers(browser);

    // Turning it on from A. The method is offered because another device is signed in.
    await expect(section(a).locator('[data-two-step=off]')).toBeVisible();
    await section(a).getByRole('button', { name: 'Turn on two-step sign-in' }).click();
    const setup = dialog(a);
    await setup.getByRole('button', { name: 'Approve on another device' }).click();
    const first = setup.getByRole('heading', { name: 'Approve on another device' });
    await expect(first).toBeVisible();
    // The person chooses which device approves. Its name is its own word for itself, so even
    // the only one there is not chosen for them, and nothing is asked until they choose.
    const choices = setup.getByRole('radiogroup', { name: 'Device that will approve' });
    await expect(choices.getByRole('radio')).toHaveCount(1);
    await expect(choices.getByRole('radio')).not.toBeChecked();
    const approver = await choices
        .getByRole('radio')
        .evaluate((radio) =>
            document.getElementById(radio.getAttribute('aria-labelledby')!)!.innerText.trim(),
        );
    expect(approver).not.toBe('');
    await expect(choices.getByRole('radio')).toHaveAccessibleName(approver);
    // The one other device is the one that will approve, and stays: none is left to offer to sign
    // out. With more, the offer is there, ticked (account-two-step.test.tsx).
    await expect(setup.getByRole('checkbox', { name: /^Sign out my/ })).toHaveCount(0);
    await setup.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await setup.getByRole('button', { name: 'Continue' }).click();
    await expect(setup.getByText('Choose the device that will approve.')).toBeVisible();
    await expect(first).toBeVisible();
    await choices.getByRole('radio').check();
    await setup.getByRole('button', { name: 'Continue' }).click();
    await expect(setup.getByRole('heading', { name: `Approve on ${approver}` })).toBeVisible({
        timeout: 60_000,
    });
    await expect(ask(setup, 'waiting')).toHaveText(`Open HushOS on ${approver} and choose Answer.`);

    // B is asked, by the name the account has for A, and told it was the one chosen. Turning
    // the method on runs the code the other way: nothing is typed on B. It approves on a
    // press, and then shows the code; A shows none, and no QR code, and waits for it typed.
    await openDevices(b);
    // With no second step yet, A's name is only A's word for itself: the prompt says so, and when it was added.
    const turnOn = {
        line: /^Turn on Approve on another device on a device calling itself “.+”, added \d{1,2} \w+/,
        title: 'Turn on Approve on another device',
        device: /Calls itself“.+”, added \d{1,2} \w+/,
    };
    const approveOn = async (page: Page) => {
        await openRequest(page, turnOn);
        await expect(
            answer(page).getByText('The other device asked for this device to approve.'),
        ).toBeVisible();
        await expect(answer(page).getByRole('textbox')).toHaveCount(0);
        await expect(answer(page).locator('[data-approval-code]')).toHaveCount(0);
        await answer(page).getByRole('button', { name: 'Approve' }).click();
        await expect(toast(page, 'Approved').first()).toBeVisible({ timeout: 60_000 });
        const shown = answer(page).locator('[data-approval-code]');
        await expect(shown).toHaveText(/^\d{2} [a-z]+$/);
        return shown.innerText();
    };
    const field = setup.getByLabel(`Code on ${approver}`);
    await expect(field).toHaveCount(0);
    const drawn = await approveOn(b);
    await expect(field).toBeVisible({ timeout: 30_000 });
    await expect(setup.locator('[data-device-code]')).toHaveCount(0);
    await expect(setup.getByRole('img', { name: 'QR code for your other device' })).toHaveCount(0);
    // The approval alone turned nothing on, and a code that is not B's does not either. Only
    // the server can tell: one try, this request is over, and it is a failed step.
    const turnOnButton = setup.getByRole('button', { name: 'Turn on', exact: true });
    await expect(turnOnButton).toBeDisabled();
    await field.fill(another(drawn));
    await turnOnButton.click();
    await expect(
        setup.getByText('That code didn’t match, so nothing was turned on.'),
    ).toBeVisible();
    await expect(field).toHaveCount(0);
    // (B's own page says so once its dialog is closed: the method is still off.)
    await answer(b).getByRole('button', { name: 'Done' }).click();
    await openAccount(b);
    await expect(section(b).locator('[data-two-step=off]')).toBeVisible();
    // Asked again: a new request, a new code on B, and typed on A it turns the method on.
    await setup.getByRole('button', { name: 'Ask again' }).click();
    await expect(ask(setup, 'waiting')).toBeVisible({ timeout: 30_000 });
    const second = await approveOn(b);
    await field.fill(second);
    await turnOnButton.click();
    await expect(setup.getByRole('heading', { name: 'Save your backup codes' })).toBeVisible({
        timeout: 60_000,
    });
    const codes = await setup
        .getByRole('list', { name: 'Backup codes' })
        .locator('li')
        .allInnerTexts();
    expect(codes).toHaveLength(10);
    await setup.getByRole('button', { name: 'Done' }).click();
    await expect(setup).toHaveCount(0);
    await expect(section(a).locator('[data-two-step=on]')).toBeVisible({ timeout: 60_000 });
    await expect(section(a).locator('[data-two-step-device=on]')).toBeVisible();
    await openActivity(a);
    await expect(activity(a)).toContainText('Two-step sign-in turned on');
    await expect
        .poll(async () => (await mailSubjects(email)).join('\n'), { timeout: 30_000 })
        .toContain('Two-step sign-in is on');
    // Removing the other devices kept the one that approved: it is the method.
    await openAccount(b);
    await expect(section(b).locator('[data-two-step-device=on]')).toBeVisible({
        timeout: 60_000,
    });

    // A sign-in on B: the step opens on the account's usual way, and asks the other device by itself.
    await signOut(b);
    await enterPassword(b, email);
    await expect(stepHeading(b)).toBeVisible({ timeout: 60_000 });
    await expect(b.locator('[data-step-method=device]')).toBeVisible();
    await expect(ask(b, 'waiting')).toBeVisible({ timeout: 30_000 });
    await expect(b.locator('[data-step-note]')).toHaveCount(0);
    await openDevices(a);
    await expect(waiting(a)).toHaveCount(1, { timeout: 30_000 });
    // The other ways are behind Use another way, and coming back shows the same request: it is
    // not made again, so A still has the one to answer.
    await b.getByRole('button', { name: 'Use another way' }).click();
    const ways = b.getByRole('list', { name: 'Other ways' }).getByRole('button');
    await expect(ways).toHaveCount(2);
    await expect(ways.nth(0)).toHaveAccessibleName('Backup code');
    await expect(ways.nth(1)).toHaveAccessibleName('Recovery phrase');
    await ways.nth(0).click();
    await expect(b.getByRole('textbox', { name: 'Backup code' })).toBeVisible();
    await b.getByRole('button', { name: 'Use another way' }).click();
    await b.getByRole('button', { name: 'Another device', exact: true }).click();
    await expect(ask(b, 'waiting')).toContainText(
        'Choose Answer in HushOS on another device, or scan this with your phone.',
    );

    // A is asked. The name is the new browser's own word for itself, and the prompt says so.
    const signIn = {
        line: /^Sign-in on a new device calling itself “.+”/,
        title: 'Approve this sign-in?',
        device: /Calls itself“.+”, new/,
    };
    await openRequest(a, signIn);
    await expect(answer(a).getByText(/asked for this device/)).toHaveCount(0);
    // A wrong code: nothing is approved, the request is over, and B is not signed in.
    await typeCode(a, another(await codeOn(b)));
    await expect(toast(a, 'That code didn’t match, so nothing was approved.')).toBeVisible({
        timeout: 60_000,
    });
    await expect(ask(b, 'ended')).toContainText(REFUSED, { timeout: 30_000 });
    await expect(b).toHaveURL(/\/login/);
    await expect(stepHeading(b)).toBeVisible();
    // It is counted as a failed step, by the kind of method and never the device's name: one
    // for the wrong code typed while turning the method on, and one for this.
    await openAccount(a);
    await expect(await failedSteps(a)).toHaveCount(2);

    // Asked again, and denied: over again, nobody signed in, counted again.
    await ask(b, 'ended').getByRole('button', { name: 'Ask again' }).click();
    await expect(ask(b, 'waiting')).toBeVisible({ timeout: 30_000 });
    await openRequest(a, signIn);
    await answer(a).getByRole('button', { name: 'Deny', exact: true }).click();
    await expect(toast(a, 'Denied')).toBeVisible({ timeout: 60_000 });
    await expect(ask(b, 'ended')).toContainText(REFUSED, { timeout: 30_000 });
    await expect(b).toHaveURL(/\/login/);
    await openAccount(a);
    await expect(await failedSteps(a)).toHaveCount(3);

    // Asked a third time: a new request has a new code, and the right one signs B in by itself.
    await ask(b, 'ended').getByRole('button', { name: 'Ask again' }).click();
    await expect(ask(b, 'waiting')).toBeVisible({ timeout: 30_000 });
    await openRequest(a, signIn);
    const third = await codeOn(b);
    await typeCode(a, third);
    await expect(toast(a, 'Approved')).toBeVisible({ timeout: 60_000 });
    await expect(b).toHaveURL(/\/app/, { timeout: 60_000 });
    await openActivity(a);
    await expect(activity(a)).toContainText('Signed in with your password and another device');
    await expect(await failedSteps(a)).toHaveCount(3);
    await openDevices(a);
    await expect(waiting(a)).toHaveCount(0);
    await openAccount(a);

    // A change, on devices newer than seven days: another device is not a way to confirm it.
    // The form says its usual way is out in one line, and opens on the next.
    await section(a).getByRole('button', { name: 'More for Approve on another device' }).click();
    await a.getByRole('menuitem', { name: 'Turn off' }).click();
    const off = dialog(a);
    await expect(off.getByRole('heading', { name: 'Turn off two-step sign-in?' })).toBeVisible();
    await off.getByLabel('Password', { exact: true }).fill(PASSWORD);
    const step = off.locator('[data-step-up]');
    await expect(step.locator('[data-step-note]')).toHaveText(
        'Your usual way isn’t available for this change.',
        { timeout: 60_000 },
    );
    await expect(step.locator('[data-step-method=backup]')).toBeVisible();
    await expect(step.locator('[data-device-ask]')).toHaveCount(0);
    await step.getByRole('button', { name: 'Use another way' }).click();
    const left = step.getByRole('list', { name: 'Other ways' }).getByRole('button');
    await expect(left).toHaveCount(1);
    await expect(left).toHaveAccessibleName('Recovery phrase');
    // A backup code still answers it, and nothing was asked of B. Back puts the list away.
    await step.getByRole('button', { name: 'Back' }).click();
    await step.getByRole('textbox', { name: 'Backup code' }).fill(codes[0]!);
    await off.getByRole('button', { name: 'Turn off' }).click();
    await expect(section(a).locator('[data-two-step=off]')).toBeVisible({ timeout: 60_000 });
    await expect(await failedSteps(a)).toHaveCount(3);

    await a.context().close();
    await b.context().close();
});
