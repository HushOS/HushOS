import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import {
    grip,
    newContext,
    newFolder,
    newLink,
    registerAccount,
    rotationsDone,
    sampleFiles,
    sha256,
    waitForRotation,
} from './helpers';

/*
 * Links for anyone. The owner makes one for a folder, a visitor with no
 * account opens it from the full URL (the fragment opens the key on their
 * device), browses, previews and downloads byte-exact; a password link asks
 * for the password and refuses a wrong one; a stopped link stops. A signed-in
 * visitor can keep a copy, re-encrypted under their own keys.
 */

test.describe.configure({ mode: 'serial' });

let owner: Page;
let samples: ReturnType<typeof sampleFiles>;
let plainUrl: string;
let passwordUrl: string;

const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');

/* A link row keeps Copy link in view; its other actions are in its menu. */
async function linkAction(link: Locator, action: string) {
    await link.getByRole('button', { name: 'More for this link' }).click();
    await link.page().getByRole('menuitem', { name: action }).click();
}

async function makeLink(password: string | null) {
    await row(owner, 'Public').locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Share', exact: true }).click();
    const url = await newLink(owner, password ?? undefined);
    expect(url).toMatch(/\/s\/[A-Za-z0-9_-]{43}#[A-Za-z0-9_-]{43}$/);
    await dialog(owner).getByRole('button', { name: 'Done' }).first().click();
    await owner.keyboard.press('Escape');
    await expect(dialog(owner)).toHaveCount(0);
    return url;
}

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    samples = sampleFiles();
    owner = await (await newContext(browser)).newPage();
    await registerAccount(owner);
    await newFolder(owner);
    await owner.getByPlaceholder('Reports/2026').fill('Public/inner');
    await owner.keyboard.press('Enter');
    await row(owner, 'Public').getByRole('link', { name: 'Public' }).click();
    await expect(owner).toHaveURL(/\/app\/drive\/f\//);
    await expect(row(owner, 'inner')).toBeVisible();
    await owner
        .locator('input[type=file]')
        .first()
        .setInputFiles([samples.files.binary, samples.files.markdown]);
    await expect(row(owner, 'payload.bin')).toBeVisible({ timeout: 90_000 });
    await expect(row(owner, 'notes.md')).toBeVisible();
    await owner.locator('[data-crumb-id]').first().click();
    plainUrl = await makeLink(null);
    passwordUrl = await makeLink('open sesame');
});
test.afterAll(async () => {
    await owner.context().close();
});

test('a visitor with no account browses, previews and downloads byte-exact', async ({
    browser,
}) => {
    const visitor = await (await newContext(browser)).newPage();
    // Every link API response the visitor's browser gets, to read back below.
    const answers: { url: string; token: string | null; body: unknown }[] = [];
    visitor.on('response', async (response) => {
        if (!new URL(response.url()).pathname.startsWith('/api/drive/links')) return;
        answers.push({
            url: response.url(),
            token: (await response.request().headerValue('x-link-token')) ?? null,
            body: await response.json().catch(() => null),
        });
    });
    await visitor.goto(plainUrl);
    await expect(visitor.getByRole('heading', { name: 'Public' })).toBeVisible({ timeout: 60_000 });
    await expect(row(visitor, 'inner')).toBeVisible();
    await expect(row(visitor, 'payload.bin')).toBeVisible();
    // Opened with the one answer the page asked for, not asked for again.
    const opens = answers.filter((answer) => answer.url.endsWith('/links/open'));
    expect(opens).toHaveLength(1);
    // The token travels in a header, never in an address a proxy would log.
    const token = new URL(plainUrl).pathname.split('/').at(-1)!;
    expect(answers.length).toBeGreaterThan(1);
    for (const answer of answers) {
        expect(answer.url).not.toContain(token);
        expect(answer.token).toBe(token);
    }
    // A visitor has no keys to check a writer against, and gets no writer or signature to
    // test against keys from a contact lookup: not even as null.
    const leaked = JSON.stringify(answers.map((answer) => answer.body));
    expect(leaked.includes('metadataEnvelope')).toBe(true);
    for (const field of ['metadataSigner', 'metadataSignature', '"signer"', '"signature"'])
        expect(leaked.includes(field), `${field} in a visitor's response`).toBe(false);
    // Nor the owner's change sequence, which would say how busy their drive is.
    expect(/"changeSeq":\d/.test(leaked), 'a change sequence in a visitor’s response').toBe(false);
    // Folders inside the link open; the breadcrumb stays inside it.
    await row(visitor, 'inner').locator('button').first().click(grip);
    await expect(visitor).toHaveURL(/folder=/);
    await expect(visitor.getByText('This folder is empty')).toBeVisible();
    await visitor.locator('[data-crumb-id]').first().click();
    await expect(row(visitor, 'notes.md')).toBeVisible();

    await row(visitor, 'notes.md').locator('button').first().click(grip);
    await expect(dialog(visitor).locator('.rt-markdown')).toContainText('Notes', {
        timeout: 60_000,
    });
    await visitor.keyboard.press('Escape');
    // The next preview would open while this one is still on its way out, each with a Download.
    await expect(dialog(visitor)).toHaveCount(0);

    await row(visitor, 'payload.bin').locator('button').first().click(grip);
    // No preview for a .bin: its notice carries a Download of its own beside the header's,
    // and appears a moment after the dialog. Wait for it, then take the header's.
    await expect(dialog(visitor).getByText('This kind of file has no preview yet.')).toBeVisible();
    const [download] = await Promise.all([
        visitor.waitForEvent('download'),
        dialog(visitor).getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    expect(sha256(readFileSync((await download.path())!))).toBe(samples.hashes.binary);
    await visitor.keyboard.press('Escape');

    // Without the fragment there is no key: the page asks for it, and pasting it opens the link.
    await visitor.goto(plainUrl.split('#')[0]!);
    await expect(visitor.getByRole('heading', { name: 'This link is incomplete' })).toBeVisible();
    await expect(visitor.getByRole('button', { name: 'Open' })).toBeDisabled();
    await visitor.getByLabel('The whole link').fill(plainUrl.split('#')[1]!);
    await visitor.getByRole('button', { name: 'Open' }).click();
    await expect(visitor.getByRole('heading', { name: 'Public' })).toBeVisible({ timeout: 60_000 });
    await expect(row(visitor, 'payload.bin')).toBeVisible();
    // The API refuses a guessed token the way it refuses a stopped one.
    const probe = await visitor.request.get('/api/drive/links/open', {
        headers: { 'HushOS-Client': 'web/1', 'x-link-token': 'A'.repeat(43) },
    });
    expect(probe.status()).toBe(404);
    // The token in the path, as clients before it sent it, is refused outright.
    const old = await visitor.request.get(`/api/drive/links/${'A'.repeat(43)}/open`, {
        headers: { 'HushOS-Client': 'web/1' },
    });
    expect(old.status()).toBe(410);
    await visitor.context().close();
});

test('a password link asks first, refuses a wrong password, and opens with the right one', async ({
    browser,
}) => {
    const visitor = await (await newContext(browser)).newPage();
    await visitor.goto(passwordUrl);
    await expect(visitor.getByRole('heading', { name: 'This link has a password' })).toBeVisible({
        timeout: 60_000,
    });
    await visitor.getByLabel('Password', { exact: true }).fill('wrong');
    await visitor.getByRole('button', { name: 'Open' }).click();
    await expect(visitor.getByRole('alert')).toContainText(/didn’t work/, { timeout: 60_000 });
    await visitor.getByLabel('Password', { exact: true }).fill('open sesame');
    await visitor.getByRole('button', { name: 'Open' }).click();
    await expect(visitor.getByRole('heading', { name: 'Public' })).toBeVisible({ timeout: 60_000 });
    await expect(row(visitor, 'payload.bin')).toBeVisible();
    await visitor.context().close();
});

test('a signed-in visitor keeps a copy under their own keys', async ({ browser }) => {
    const context = await newContext(browser);
    const linkPage = await context.newPage();
    await registerAccount(linkPage);
    // The link page does not ask who is signed in until the visitor asks to keep a copy.
    const sessionAsked: string[] = [];
    linkPage.on('request', (request) => {
        if (new URL(request.url()).pathname === '/api/auth/session')
            sessionAsked.push(request.url());
    });
    await linkPage.goto(plainUrl);
    await expect(row(linkPage, 'payload.bin')).toBeVisible({ timeout: 60_000 });
    await expect(linkPage.getByRole('button', { name: 'Save a copy to my files' })).toBeVisible();
    expect(sessionAsked).toEqual([]);
    await linkPage.getByRole('button', { name: 'Save a copy to my files' }).click();
    await expect(linkPage.getByText(/to your files/)).toBeVisible({ timeout: 60_000 });
    expect(sessionAsked.length).toBeGreaterThan(0);
    // The copy uploads from the link page, so that page stays open; a browser
    // that cannot stash the bytes (WebKit here) would lose it to a reload.
    // Their Drive, in another tab, sees the files land through the change feed.
    const keeper = await context.newPage();
    await keeper.goto('/app/drive');
    await expect(row(keeper, 'Public')).toBeVisible({ timeout: 90_000 });
    // Saved on purpose from a link: no Unverified mark, on the folder or what is in it,
    // and Info says plainly who saved it and that the original's writer is unknown.
    const saved = 'Saved from a link by you. HushOS can’t confirm who made the original.';
    const info = keeper.locator('[data-details]');
    const select = async (name: string) => {
        const box = (await row(keeper, name).boundingBox())!;
        await keeper.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2);
        await expect(row(keeper, name)).toHaveAttribute('aria-selected', 'true');
    };
    await select('Public');
    await keeper.keyboard.press('i');
    await expect(info.locator('[data-integrity-saved]')).toHaveText(saved, { timeout: 60_000 });
    await expect(row(keeper, 'Public').locator('[data-integrity]')).toHaveCount(0);
    await keeper.keyboard.press('i');
    await row(keeper, 'Public').getByRole('link', { name: 'Public' }).click();
    await expect(row(keeper, 'payload.bin')).toBeVisible({ timeout: 90_000 });
    await expect(row(keeper, 'inner')).toBeVisible();
    await select('payload.bin');
    await keeper.keyboard.press('i');
    await expect(info.locator('[data-integrity-saved]')).toHaveText(saved, { timeout: 60_000 });
    await expect(info.locator('[data-integrity]')).toHaveCount(0);
    await expect(row(keeper, 'payload.bin').locator('[data-integrity]')).toHaveCount(0);
    await expect(row(keeper, 'inner').locator('[data-integrity]')).toHaveCount(0);
    await keeper.keyboard.press('i');
    // The copy is theirs: it shares no key with the link, so it downloads the same bytes through their own account.
    await row(keeper, 'payload.bin').locator('button').first().click(grip);
    const [download] = await Promise.all([
        keeper.waitForEvent('download'),
        keeper.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    expect(sha256(readFileSync((await download.path())!))).toBe(samples.hashes.binary);
    await context.close();
});

test('a link can be shown again, given a password, and shown as a QR code, without changing the link', async ({
    browser,
    browserName,
}) => {
    // The test reads the clipboard back; WebKit under Playwright cannot grant that.
    test.skip(browserName === 'webkit', 'WebKit cannot grant clipboard permissions');
    await owner.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await row(owner, 'Public').locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Share', exact: true }).click();
    const rows = dialog(owner).locator('[data-link]');
    await expect(rows).toHaveCount(2);
    // The plain link is the first made: copying it again yields the very URL shown at creation.
    await rows.first().getByRole('button', { name: 'Copy link' }).click();
    await expect(owner.getByText('Link copied')).toBeVisible();
    expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe(plainUrl);
    await linkAction(rows.first(), 'Show as QR code');
    await expect(rows.first().locator('svg:has(title)')).toHaveCount(1);

    // A password added later applies to the same URL.
    await linkAction(rows.first(), 'Password and end date');
    const options = owner
        .locator('[data-slot=dialog-content]')
        .filter({ hasText: 'Password and end date' });
    await options.getByLabel('Password', { exact: true }).fill('later on');
    await options.getByRole('button', { name: 'Save' }).click();
    await expect(owner.getByText('Link updated')).toBeVisible();
    await expect(rows.first()).toContainText('password');
    await owner.keyboard.press('Escape');

    const visitor = await (await newContext(browser)).newPage();
    await visitor.goto(plainUrl);
    await expect(visitor.getByRole('heading', { name: 'This link has a password' })).toBeVisible({
        timeout: 60_000,
    });
    await visitor.getByLabel('Password', { exact: true }).fill('later on');
    await visitor.getByRole('button', { name: 'Open' }).click();
    await expect(row(visitor, 'payload.bin')).toBeVisible({ timeout: 60_000 });
    // Moving into a folder keeps the fragment, so a reload inside still has the key,
    // and the folder opens even though this fresh page has only seen the link's root.
    await row(visitor, 'inner').locator('button').first().click(grip);
    await expect(visitor).toHaveURL(/folder=.*#/);
    await visitor.reload();
    await visitor.getByLabel('Password', { exact: true }).fill('later on');
    await visitor.getByRole('button', { name: 'Open' }).click();
    await expect(visitor.getByText('This folder is empty')).toBeVisible({ timeout: 60_000 });
    await expect(visitor.locator('[data-crumb-id]')).toHaveCount(2);
    await visitor.context().close();

    // The Shared page manages the same link from one place.
    await owner.goto('/app/shared?view=by-me');
    const managed = owner.locator('[data-outgoing="Public"]');
    await expect(managed).toBeVisible({ timeout: 60_000 });
    await managed.getByRole('button', { name: 'More for Public' }).click();
    // One Copy link for each of its two links, and the first copies the very URL the share sheet did.
    const copies = owner.getByRole('menuitem', { name: /^Copy link/ });
    await expect(copies).toHaveCount(2);
    await owner.evaluate(() => navigator.clipboard.writeText(''));
    await copies.first().click();
    await expect.poll(() => owner.evaluate(() => navigator.clipboard.readText())).toBe(plainUrl);
    await owner.goto('/app/drive');
    await expect(row(owner, 'Public')).toBeVisible({ timeout: 60_000 });
});

test('a stopped link stops, and the Shared page lists what is left', async ({ browser }) => {
    // Opened while it still works, then left for another page in the same tab.
    const earlier = await (await newContext(browser)).newPage();
    await earlier.goto(plainUrl);
    await expect(earlier.getByRole('heading', { name: 'Public' })).toBeVisible({ timeout: 60_000 });
    await earlier.getByRole('contentinfo').getByRole('link', { name: 'Security' }).click();
    await expect(earlier).toHaveURL(/\/security$/);

    await row(owner, 'Public').locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(dialog(owner).locator('[data-link]')).toHaveCount(2);
    await linkAction(dialog(owner).locator('[data-link]').first(), 'Turn off link');
    await dialog(owner).getByRole('button', { name: 'Turn off link' }).click();
    await expect(owner.getByText('Link turned off')).toBeVisible();
    await expect(dialog(owner).locator('[data-link]')).toHaveCount(1);
    await owner.keyboard.press('Escape');
    await owner.goto('/app/shared?view=by-me');
    const left = owner.locator('[data-outgoing="Public"]');
    await expect(left).toHaveCount(1, { timeout: 60_000 });
    // One row holds an item's links, however many: this one has one link left to turn off.
    await left.getByRole('button', { name: 'More for Public' }).click();
    await expect(owner.getByRole('menuitem', { name: /^Turn off link/ })).toHaveCount(1);
    await expect(owner.getByRole('menuitem', { name: /^Copy link/ })).toHaveCount(1);
    await owner.keyboard.press('Escape');

    const visitor = await (await newContext(browser)).newPage();
    await visitor.goto(plainUrl);
    await expect(visitor.getByRole('heading', { name: 'This link no longer works' })).toBeVisible({
        timeout: 60_000,
    });
    await visitor.context().close();
    // Back where it had opened: what the tab still holds from then opens nothing.
    await earlier.goBack();
    await expect(
        earlier.getByRole('heading', { name: /^This link (no longer works|couldn’t be opened)$/ }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(earlier.getByRole('heading', { name: 'Public' })).toHaveCount(0);
    await earlier.context().close();
});

test('a link made right after stopping one opens, and a stopped link leaves no preview', async ({
    browser,
}) => {
    await owner.goto('/app/drive');
    await expect(row(owner, 'Public')).toBeVisible({ timeout: 60_000 });
    await row(owner, 'Public').locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(dialog(owner).locator('[data-link]')).toHaveCount(1);
    // Stopping rotates the folder's key behind the dialog, which still holds the
    // node as it was opened; the next link must seal under the new key.
    const rotated = await rotationsDone(owner);
    await linkAction(dialog(owner).locator('[data-link]').first(), 'Turn off link');
    await dialog(owner).getByRole('button', { name: 'Turn off link' }).click();
    await expect(dialog(owner).locator('[data-link]')).toHaveCount(0);
    await waitForRotation(owner, rotated, 60_000);
    const url = await newLink(owner);
    const copy = dialog(owner).locator('button[data-url]');
    await expect(dialog(owner).getByRole('alert')).toHaveCount(0);
    expect(url).toMatch(/\/s\/[A-Za-z0-9_-]{43}#[A-Za-z0-9_-]{43}$/);
    await expect(dialog(owner).locator('[data-link]')).toHaveCount(1);

    const visitor = await (await newContext(browser)).newPage();
    await visitor.goto(url);
    await expect(visitor.getByRole('heading', { name: 'Public' })).toBeVisible({ timeout: 60_000 });
    await expect(row(visitor, 'inner')).toBeVisible();
    await visitor.context().close();

    // Turning the link off takes its address and QR code with it.
    await linkAction(dialog(owner).locator('[data-link]').first(), 'Turn off link');
    await dialog(owner).getByRole('button', { name: 'Turn off link' }).click();
    await expect(dialog(owner).locator('[data-link]')).toHaveCount(0);
    await expect(copy).toHaveCount(0);
    await expect(dialog(owner).getByRole('button', { name: 'New link' })).toBeVisible();
    await owner.keyboard.press('Escape');
});

test('a second link turned off while the first one’s keys change waits, says so, and is turned off', async ({
    browser,
}) => {
    test.setTimeout(240_000);
    const person = await (await newContext(browser)).newPage();
    await registerAccount(person);
    await newFolder(person);
    await person.getByPlaceholder('Reports/2026').fill('Twice');
    await person.keyboard.press('Enter');
    await expect(person.getByRole('button', { name: 'More for Twice', exact: true })).toBeVisible();
    await person.getByRole('button', { name: 'More for Twice', exact: true }).click();
    await person.getByRole('menuitem', { name: /^Share/ }).click();
    await newLink(person);
    await newLink(person);
    const links = dialog(person).locator('[data-link]');
    await expect(links).toHaveCount(2);
    const turnOff = async () => {
        await linkAction(links.first(), 'Turn off link');
        await dialog(person).getByRole('button', { name: 'Turn off link' }).click();
    };

    // The new keys on their way to the server, and no answer yet.
    const batches: Route[] = [];
    let answering = false;
    await person.route('**/rotation/nodes*', (route) =>
        answering ? route.continue() : void batches.push(route),
    );
    await turnOff();
    await expect(links).toHaveCount(1);
    await expect.poll(() => batches.length, { timeout: 60_000 }).toBe(1);
    let stopped = 0;
    person.on('request', (request) => {
        if (request.method() === 'DELETE' && /\/links\//.test(request.url())) stopped++;
    });
    await turnOff();
    const waiting = person.getByText('Updating this folder');
    await expect(waiting).toBeVisible();
    expect(stopped).toBe(0);
    await expect(links).toHaveCount(1);

    answering = true;
    await Promise.all(batches.map((route) => route.continue()));
    await expect(links).toHaveCount(0, { timeout: 60_000 });
    await expect(waiting).toHaveCount(0);
    expect(stopped).toBe(1);
    await person.context().close();
});
