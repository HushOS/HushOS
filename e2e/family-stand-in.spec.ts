import { expect, test, type Browser, type Page } from '@playwright/test';
import { SQL } from 'bun';
import { e2eDatabase, newContext, registerAccount, verificationLink } from './helpers';

/*
 * A family's stand-in (docs/groups-design.md 3.7), as the two people in it: Maya names Sam, who asks to take the
 * family over, takes that back, asks again and takes it over once the days are past. Where the server takes no
 * stand-in (packages/env/src/identity-v3.ts), nobody is offered one: asked of the server under test as it runs.
 */

const familiesOn = process.env.GROUPS_ENABLED !== 'false';

type Person = { page: Page; email: string; name: string };

async function person(browser: Browser, name: string): Promise<Person> {
    const page = await (await newContext(browser)).newPage();
    const { email } = await registerAccount(page, name);
    return { page, email, name };
}

/* What a row's menu offers, opened by whoever looks. */
async function menuOf(who: Person, member: Person) {
    await who.page
        .getByRole('button', { name: `More for ${member.name}` })
        .click({ timeout: 90_000 });
    return who.page.getByRole('menu');
}

/* Sam asks from his own row, and it runs. */
async function ask(sam: Person, family: string) {
    const menu = await menuOf(sam, sam);
    await menu.getByRole('menuitem', { name: 'Take over the family' }).click();
    const asked = sam.page.getByRole('alertdialog', { name: `Ask to take over ${family}?` });
    await asked.getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(sam.page.getByText(/^Can take over from /)).toBeVisible({ timeout: 60_000 });
}

test.describe.serial('a family’s stand-in', () => {
    let maya: Person;
    let sam: Person;
    let db: SQL;
    const family = 'Walker family';

    test.beforeAll(async ({ browser }) => {
        test.skip(!familiesOn, 'Families are off (GROUPS_ENABLED).');
        test.setTimeout(300_000);
        db = new SQL(e2eDatabase());
        [maya, sam] = await Promise.all([
            person(browser, 'Maya Walker'),
            person(browser, 'Sam Walker'),
        ]);
        await maya.page.goto('/app/family');
        await maya.page
            .locator('[data-no-family]')
            .getByRole('button', { name: 'Create a family' })
            .click();
        const create = maya.page.getByRole('dialog', { name: 'Create a family' });
        await create.getByLabel('Name').fill(family);
        await create.getByRole('button', { name: 'Create family' }).click();
        await maya.page.getByRole('button', { name: 'Invite someone' }).click({ timeout: 90_000 });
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
        const confirm = maya.page
            .getByRole('alertdialog', { name: 'Let Sam in?' })
            .getByRole('button', { name: 'Let them in' });
        await expect(confirm).toBeEnabled({ timeout: 30_000 });
        await confirm.click();
        await expect(
            sam.page.getByRole('heading', { level: 1, name: family, exact: true }),
        ).toBeVisible({ timeout: 90_000 });
    });
    test.afterAll(async () => {
        for (const who of [maya, sam]) await who?.page.context().close();
        await db?.close();
    });

    test('is named, asks, takes it back, and takes the family over once the days are past', async () => {
        test.setTimeout(300_000);
        const can = await maya.page.request.get('/api/drive/capabilities', {
            headers: { 'HushOS-Client': 'web/1.0.0' },
        });
        expect(can.ok(), 'the server says what it takes').toBe(true);
        const offered = ((await can.json()) as { identityV3?: true }).identityV3 === true;
        const menu = await menuOf(maya, sam);
        await expect(menu.getByRole('menuitem', { name: 'Let them manage' })).toBeVisible();
        const name = menu.getByRole('menuitem', { name: 'Make them the stand-in' });
        if (!offered) {
            await expect(name).toHaveCount(0);
            return;
        }
        await name.click();
        await maya.page
            .getByRole('alertdialog', { name: 'Make Sam the stand-in?' })
            .getByRole('button', { name: 'Make stand-in' })
            .click();
        await expect(
            maya.page
                .locator(`[data-member="${sam.email}"]`)
                .getByText('Stand-in', { exact: true }),
        ).toBeVisible({ timeout: 90_000 });
        // Maya's page on screen would end what Sam asks for.
        await maya.page.goto('about:blank');

        await sam.page.goto('/app/family');
        await ask(sam, family);
        await (await menuOf(sam, sam)).getByRole('menuitem', { name: 'Cancel request' }).click();
        await expect(sam.page.getByText(/^Can take over from /)).toHaveCount(0, {
            timeout: 60_000,
        });

        // Long past, both the asking taken back and then the 30 days of the next.
        const group = db`select m.group_id from group_memberships m join users u on u.id = m.user_id where u.email = ${sam.email}`;
        await db`update group_takeovers set began_at = began_at - interval '31 days', ready_at = ready_at - interval '31 days'
            where group_id in (${group})`;
        await ask(sam, family);
        await expect(sam.page.getByRole('button', { name: 'Take over', exact: true })).toHaveCount(
            0,
        );
        await db`update group_takeovers set began_at = began_at - interval '31 days', ready_at = ready_at - interval '31 days', reminded = 3
            where group_id in (${group})`;
        await sam.page.reload();
        await sam.page
            .getByRole('button', { name: 'Take over', exact: true })
            .click({ timeout: 90_000 });
        await expect(sam.page.getByText(`You now manage ${family}`)).toBeVisible({
            timeout: 90_000,
        });
        await expect(sam.page.getByRole('button', { name: 'Invite someone' })).toBeVisible({
            timeout: 60_000,
        });
        // Maya's own device takes the list he signed.
        await maya.page.goto('/app/family');
        await expect(
            maya.page
                .locator(`[data-member="${sam.email}"]`)
                .getByText('Manages the family', { exact: true }),
        ).toBeVisible({ timeout: 90_000 });
    });
});
