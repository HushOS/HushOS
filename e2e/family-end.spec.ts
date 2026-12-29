import { expect, test, type Browser, type Page, type Route } from '@playwright/test';
import { familyItem, newContext, registerAccount, verificationLink } from './helpers';

/*
 * Unsaved text at the end of a family, in two tabs of one browser (docs/editing-design.md, "Family's
 * end, on the web"). A family folder that is only no longer listed takes nothing, nor does a check
 * without an answer, which leaves the editor open too. Then Sam has a family file open in the editor
 * in both tabs, each with text he hasn't saved, and the second tab stops hearing from the server, as
 * one asleep does. Maya removes him: the first tab finds out, and this browser keeps none of his
 * text, though the second goes on being typed into. Let in again, he can keep unsaved text there, and
 * the old editor still can't.
 */

const familiesOn = process.env.GROUPS_ENABLED !== 'false';

type Person = { page: Page; email: string; name: string };

async function person(browser: Browser, name: string): Promise<Person> {
    const page = await (await newContext(browser)).newPage();
    const { email } = await registerAccount(page, name);
    return { page, email, name };
}

const family = 'Lind family';
const FILE = 'plan.txt';
const NOT_KEPT = 'Your unsaved changes couldn’t be kept on this device.';
const dialog = (page: Page) => page.locator('[data-slot=dialog-content]').first();
const editor = (page: Page) => page.getByRole('textbox', { name: /^Contents of / });
const fileRow = (page: Page, name: string) =>
    page.locator('[data-node-id]').filter({ has: page.getByText(name, { exact: true }) });

async function openFamilyFolder(page: Page) {
    await page.goto('/app/drive');
    await familyItem(page).click({ timeout: 60_000 });
    const row = page.locator('[data-area="Family"]');
    await expect(row).toHaveAttribute('data-area-write', 'writable', { timeout: 90_000 });
    await row.getByRole('link').click();
    await expect(
        page.getByRole('navigation', { name: 'Folder path' }).getByRole('heading', { level: 1 }),
    ).toHaveText('Family', { timeout: 60_000 });
}

async function openEditor(page: Page) {
    await openFamilyFolder(page);
    await fileRow(page, FILE)
        .getByRole('link', { name: FILE, exact: true })
        .click({ timeout: 60_000 });
    await dialog(page)
        .getByRole('button', { name: 'Edit', exact: true })
        .click({ timeout: 60_000 });
    await expect(editor(page)).toBeVisible({ timeout: 60_000 });
}

async function retype(page: Page, text: string) {
    await page.bringToFront();
    await expect(editor(page)).toBeVisible({ timeout: 15_000 });
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(text);
    await expect(editor(page)).toContainText(text);
}

/* Coming back to the tab, which starts a check of the families: WebKit's bringToFront says nothing of it. */
const comeBack = (page: Page) =>
    page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));

/* Which editor wrote each draft this browser holds: the drafts themselves are sealed. */
function drafts(page: Page) {
    return page.evaluate(async () => {
        const names = (await indexedDB.databases()).map((database) => database.name);
        if (!names.includes('hushos-drafts')) return [];
        return new Promise<string[]>((resolve, reject) => {
            const request = indexedDB.open('hushos-drafts');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const all = db.transaction('meta').objectStore('meta').getAll();
                all.onerror = () => reject(all.error);
                all.onsuccess = () => {
                    db.close();
                    resolve((all.result as { session: string }[]).map(({ session }) => session));
                };
            };
        });
    });
}

/*
 * Holds what `pattern` asks until `answer`, then lets `respond` answer it, so something can be typed
 * inside the editor's two-second write delay before the answer comes.
 */
async function hold(page: Page, pattern: string, respond: (route: Route) => Promise<void>) {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let asked = 0;
    const handler = async (route: Route) => {
        asked++;
        await answered;
        await respond(route);
    };
    await page.route(pattern, handler);
    return { asked: () => asked, answer, restore: () => page.unroute(pattern, handler) };
}
/* The family folders' listing, as a server gives it that leaves them out. */
async function unlisted(route: Route) {
    const response = await route.fetch();
    const body = (await response.json()) as { spaces: { areas: unknown[] }[] };
    for (const space of body.spaces) space.areas = [];
    await route.fulfill({ response, json: body });
}

/*
 * A tab that has yet to hear: the account's families read as they do now, so it has no reason to
 * check them again, and nothing else answers.
 */
async function standStill(page: Page) {
    const answer = await page.request.get(new URL('/api/groups', page.url()).href, {
        headers: { 'HushOS-Client': 'web/1' },
    });
    expect(answer.status()).toBe(200);
    const json: unknown = await answer.json();
    await page.route('**/api/**', (route) =>
        new URL(route.request().url()).pathname === '/api/groups'
            ? route.fulfill({ json })
            : route.abort(),
    );
}

async function invite(maya: Person, sam: Person) {
    await maya.page.goto('/app/family');
    await maya.page.getByRole('button', { name: 'Invite someone' }).click({ timeout: 60_000 });
    const ask = maya.page.getByRole('dialog', { name: 'Invite someone' });
    await ask.getByLabel('Email').fill(sam.email);
    await ask.getByRole('button', { name: 'Send invitation' }).click();
    await expect(maya.page.locator(`[data-invitation="${sam.email}"]`)).toBeVisible({
        timeout: 60_000,
    });
}

/* Sam takes the invitation at `link`, and Maya lets him in. */
async function letIn(maya: Person, sam: Person, link: URL) {
    await sam.page.bringToFront();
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
    await expect(
        sam.page.getByRole('heading', { level: 1, name: family, exact: true }),
    ).toBeVisible({ timeout: 120_000 });
}

test.describe.serial('unsaved text at the end of a family', () => {
    test.skip(!familiesOn, 'Families are off (GROUPS_ENABLED).');
    let maya: Person;
    let sam: Person;
    let invitation: URL;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(360_000);
        [maya, sam] = await Promise.all([
            person(browser, 'Maya Lind'),
            person(browser, 'Sam Lind'),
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
        await invite(maya, sam);
        invitation = new URL(await verificationLink(sam.email, '/join'));
        await letIn(maya, sam, invitation);

        await openFamilyFolder(sam.page);
        await sam.page
            .locator('input[type=file]')
            .first()
            .setInputFiles([{ name: FILE, mimeType: 'text/plain', buffer: Buffer.from('plan') }]);
        await expect(fileRow(sam.page, FILE)).toBeVisible({ timeout: 60_000 });
    });
    test.afterAll(async () => {
        for (const who of [maya, sam]) await who?.page.context().close();
    });

    test('stays when a folder is only not listed, and when a check gets no answer', async () => {
        test.setTimeout(480_000);
        // Neither is an end: a folder the server only stops listing, and a check of the family that
        // gets no answer. What he typed a moment before is kept, and offered when he opens the file.
        for (const [text, pattern, respond, stays] of [
            ['typed as the folder went', '**/api/drive/spaces', unlisted, false],
            [
                'typed as the check failed',
                '**/api/groups/*/rosters*',
                (route: Route) => route.abort(),
                true,
            ],
        ] as const) {
            await openEditor(sam.page);
            const held = await hold(sam.page, pattern, respond);
            // Again and again: a check already under way takes no second one.
            await expect
                .poll(
                    async () => {
                        await comeBack(sam.page);
                        return held.asked();
                    },
                    { timeout: 60_000, intervals: [5_000] },
                )
                .toBeGreaterThan(0);
            await retype(sam.page, text);
            held.answer();
            await expect.poll(async () => (await drafts(sam.page)).length).toBe(1);
            // Past the editor's own delay and the check's end. Without an answer he goes on where he
            // was; without its folder the editor may close.
            await sam.page.waitForTimeout(4_000);
            if (stays) {
                await expect(editor(sam.page)).toContainText(text);
                await retype(sam.page, `${text}, and on`);
            }
            await held.restore();
            await openEditor(sam.page);
            await sam.page
                .locator('[data-draft-offer]')
                .getByRole('button', { name: 'Restore', exact: true })
                .click({ timeout: 30_000 });
            await expect(editor(sam.page)).toContainText(text);
            await dialog(sam.page).getByRole('button', { name: 'Close preview' }).click();
            await sam.page
                .getByRole('alertdialog')
                .getByRole('button', { name: 'Discard changes' })
                .click();
            await expect.poll(() => drafts(sam.page), { timeout: 15_000 }).toEqual([]);
        }
    });

    test('goes from the browser with the family, whichever tab holds it, and is kept again after a return', async () => {
        test.setTimeout(480_000);
        // Both tabs' editors open before either types, so neither is offered the other's text.
        const other = await sam.page.context().newPage();
        await openEditor(other);
        await sam.page.bringToFront();
        await openEditor(sam.page);
        await retype(sam.page, 'typed in the first tab');
        await expect.poll(async () => (await drafts(sam.page)).length).toBe(1);
        const [first] = await drafts(sam.page);
        await retype(other, 'typed in the second tab');
        await expect
            .poll(async () => (await drafts(other)).filter((session) => session !== first).length)
            .toBe(1);
        // From here the second tab hears nothing new.
        await standStill(other);

        await maya.page.goto('/app/family');
        await maya.page.getByRole('button', { name: 'More for Sam Lind' }).click();
        await maya.page.getByRole('menuitem', { name: 'Remove from family' }).click();
        await maya.page
            .getByRole('alertdialog', { name: `Remove Sam from ${family}?` })
            .getByRole('button', { name: 'Remove from family' })
            .click();
        const sheet = maya.page.getByRole('dialog', { name: 'Remove Sam' });
        await expect(sheet.locator('[data-outcome="removed"]')).toBeVisible({ timeout: 120_000 });
        await sheet.getByRole('button', { name: 'Done' }).click();

        // The first tab finds out by itself: its editor closes, and the text of both is gone.
        await sam.page.bringToFront();
        await expect(editor(sam.page)).toHaveCount(0, { timeout: 120_000 });
        // The check that ends it runs as he comes back, unless one ran within the last minute.
        await expect
            .poll(
                async () => {
                    await comeBack(sam.page);
                    return drafts(sam.page);
                },
                { timeout: 90_000, intervals: [5_000] },
            )
            .toEqual([]);

        // The second goes on with its text on screen, says it isn't kept, and keeps none.
        await retype(other, 'typed after the end');
        await expect(other.getByText(NOT_KEPT).first()).toBeVisible({ timeout: 30_000 });
        await other.screenshot({ path: test.info().outputPath('01-not-kept.png') });
        expect(await drafts(other)).toEqual([]);

        // Invited and let in again: a newly opened editor keeps its text, the old one still doesn't.
        await invite(maya, sam);
        let again = invitation;
        await expect
            .poll(
                async () => {
                    again = new URL(await verificationLink(sam.email, '/join'));
                    return again.href;
                },
                { timeout: 60_000 },
            )
            .not.toBe(invitation.href);
        await letIn(maya, sam, again);
        await openEditor(sam.page);
        await expect(sam.page.locator('[data-draft-offer]')).toHaveCount(0);
        await retype(other, 'typed after the return');
        await expect(other.getByText(NOT_KEPT).first()).toBeVisible();
        // Past the editor's two-second write delay.
        await other.waitForTimeout(4_000);
        expect(await drafts(other)).toEqual([]);
        await retype(sam.page, 'typed since the return');
        await expect.poll(async () => (await drafts(sam.page)).length).toBe(1);
        await sam.page.close({ runBeforeUnload: false });
        const reopened = await other.context().newPage();
        await openEditor(reopened);
        await reopened
            .locator('[data-draft-offer]')
            .getByRole('button', { name: 'Restore', exact: true })
            .click({ timeout: 30_000 });
        await expect(editor(reopened)).toContainText('typed since the return');
        await reopened.screenshot({ path: test.info().outputPath('02-kept-again.png') });
    });
});
