import { expect, test, type Page } from '@playwright/test';
import { SQL } from 'bun';
import { randomBytes } from 'node:crypto';
import { e2eDatabase, hydrated, newPage, registerAccount, verificationLink } from './helpers';

/*
 * An affiliate invites somebody by email. Whoever opens the link with another account learns nothing
 * of it; the one it was sent to signs up from it, comes back to it, says yes, and is on the page of
 * whoever invited them.
 */

test('an invitation is answered by a new account at its address, and by no other', async ({
    browser,
}) => {
    test.setTimeout(420_000);
    const tag = randomBytes(4).toString('hex');
    const [adaCode, mayaCode] = [`ADA${tag}`.toUpperCase(), `MAYA${tag}`.toUpperCase()];
    const mayaEmail = `e2e-maya-${tag}@hushos.local`;

    const ada = await newPage(browser);
    const { email } = await registerAccount(ada, 'Ada Lindgren');
    // As an operator enrols her.
    const database = new SQL(e2eDatabase().url);
    try {
        await database`
            insert into affiliates (user_id, name, slug, code, percent_off, duration, commission_bps, may_bring_in)
            select id, 'Ada Lindgren', ${adaCode.toLowerCase()}, ${adaCode}, 20, 'forever', 3000, true
            from users where normalized_email = ${email}`;
    } finally {
        await database.close();
    }
    await ada.goto('/app/affiliate', { waitUntil: 'networkidle' });
    await ada.getByRole('button', { name: 'Add someone' }).click();
    const dialog = ada.getByRole('dialog', { name: 'Add someone' });
    await dialog.getByLabel('Email').fill(mayaEmail);
    await dialog.getByLabel('Code').fill(mayaCode);
    await dialog.getByLabel('Commission (%)').fill('12');
    await expect(dialog.getByText('They earn 12%, you keep 18%.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Send invite' }).click();
    await expect(dialog).toHaveCount(0);
    const row = (page: Page, name: string) => page.getByRole('row').filter({ hasText: name });
    await expect(row(ada, mayaEmail)).toContainText('Invited');
    const link = await verificationLink(mayaEmail, '/affiliate-invite#invite=');

    // Somebody else has the link too, and is signed in.
    const eve = await newPage(browser);
    await registerAccount(eve, 'Eve Stone');
    await eve.goto(link);
    await expect(
        eve.getByRole('heading', { name: 'This invitation is for another address' }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(eve.getByText(/Ada Lindgren|MAYA/)).toHaveCount(0);
    await eve.context().close();

    const maya = await newPage(browser);
    await maya.goto(link);
    await expect(
        maya.getByRole('heading', { name: 'You’re invited to earn with HushOS' }),
    ).toBeVisible({ timeout: 60_000 });
    // Nothing of who sent it before they are known, and the token is out of the address.
    await expect(maya.getByText('Ada Lindgren')).toHaveCount(0);
    expect(new URL(maya.url()).hash).toBe('');
    const signUp = maya.getByRole('link', { name: 'Create an account' });
    await hydrated(signUp);
    await signUp.click();
    await registerAccount(maya, 'Maya Chen', mayaEmail, {
        viaCurrentPage: true,
        landsOn: /\/affiliate-invite/,
    });
    await expect(maya.getByRole('heading', { name: 'Ada Lindgren invites you' })).toBeVisible({
        timeout: 60_000,
    });
    await expect(maya.getByLabel('Name on your page')).toHaveValue('Maya Chen');
    await expect(maya.getByText('12% of what they pay, before tax')).toBeVisible();
    await maya.getByRole('button', { name: 'Accept' }).click();
    await maya.waitForURL(/\/app\/affiliate\?place=/, { timeout: 60_000 });
    await expect(maya.getByText('Added by')).toBeVisible({ timeout: 60_000 });
    await expect(maya.getByText('Ada Lindgren')).toBeVisible();
    // Their place gives no right that wasn't given.
    await expect(maya.getByRole('button', { name: 'Add someone' })).toHaveCount(0);

    // The link was used: it opens nothing more, and leads on to what came of it.
    await maya.goto('/affiliate-invite');
    await maya.goto(link);
    await expect(
        maya.getByRole('heading', { name: 'This invitation isn’t open any more' }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(maya.getByRole('link', { name: 'Open your Affiliate page' })).toBeVisible();

    await ada.reload({ waitUntil: 'networkidle' });
    await expect(row(ada, 'Maya Chen')).toContainText(mayaCode);
    await expect(ada.getByText(mayaEmail)).toHaveCount(0);
    await ada.context().close();
    await maya.context().close();
});
