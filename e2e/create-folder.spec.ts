import { expect, test, type Page, type Request } from '@playwright/test';
import { newFolder, newPage, registerAccount, sampleFiles } from './helpers';

/*
 * New folder and uploads in a folder, timed by what a person sees: the row is drawn as Create is
 * pressed (or as a file is picked), inert until the server has it, and the server's own row
 * takes its place from the write's answer, with no listing of the folder asked for again. A
 * create the server refuses takes its row away and says so. In this account's own drive the
 * folder takes no epochs request, and the people this person trusts are loaded as the dialog
 * opens, not after the folder is made.
 *
 * Each write is held at the network until the pending row has been looked at, so nothing here
 * waits on a duration.
 */

test.describe.configure({ mode: 'serial' });

let page: Page;

const pending = (p: Page, name: string) =>
    p.locator('[data-pending-row]').filter({ has: p.getByText(name, { exact: true }) });
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');

/* Every request the page sends from now on, as "METHOD /path". */
function record(p: Page) {
    const sent: string[] = [];
    const listen = (request: Request) =>
        sent.push(`${request.method()} ${new URL(request.url()).pathname}`);
    p.on('request', listen);
    return { sent, stop: () => p.off('request', listen) };
}
/* Requests to `path` the page has sent and not yet had an answer to. */
function inFlight(p: Page, path: RegExp) {
    const open = new Set<Request>();
    p.on('request', (request) => {
        if (path.test(new URL(request.url()).pathname)) open.add(request);
    });
    const done = (request: Request) => open.delete(request);
    p.on('requestfinished', done);
    p.on('requestfailed', done);
    return () => open.size;
}
/* Holds the next request matching `method` and `path` until `release` is called. */
async function hold(p: Page, method: string, path: RegExp, outcome: 'go' | 'fail' = 'go') {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const matches = (url: URL) => path.test(url.pathname);
    // Once: only the next such request is held, and the route goes by itself.
    await p.route(
        matches,
        async (route) => {
            expect(route.request().method()).toBe(method);
            arrived();
            await released;
            if (outcome === 'fail') await route.abort('failed');
            else await route.fallback();
        },
        { times: 1 },
    );
    return { release, reached };
}

/*
 * Every request to `path` from now on waits until `release`: a row that lands while they wait
 * came from somewhere else. Whatever else the page asks for meanwhile (a poll, a refetch on its
 * own schedule) waits too, and goes on afterwards.
 */
async function holdAll(p: Page, path: RegExp) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const matches = (url: URL) => path.test(url.pathname);
    await p.route(matches, async (route) => {
        await released;
        await route.fallback();
    });
    return async () => {
        release();
        await p.unroute(matches);
    };
}
const LISTING = /^\/api\/drive\/nodes\/[^/]+\/children$/;

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    page = await newPage(browser);
    await registerAccount(page);
});
test.afterAll(async () => {
    await page.close();
});

test('a new folder is drawn as Create is pressed, takes no action until the server has it, and lands with nothing listed again', async () => {
    const settings = inFlight(page, /^\/api\/auth\/settings$/);
    await newFolder(page);
    await page.getByPlaceholder('Reports/2026').fill('Reports/2026');
    // What the dialog loaded as it opened has answered: anything asked for from here on is Create's.
    await expect.poll(settings).toBe(0);
    const create = await hold(page, 'POST', /^\/api\/drive\/folders$/);
    // No listing, and no settings read, can answer before the row lands: it comes from the create.
    const listings = await holdAll(page, LISTING);
    const settingsRead = await holdAll(page, /^\/api\/auth\/settings$/);
    const { sent, stop } = record(page);
    const at = page.url();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toHaveCount(0);
    await create.reached;

    // On screen while the server has yet to answer, and nothing acts on it.
    const drawn = pending(page, 'Reports');
    await expect(drawn).toHaveAttribute('aria-busy', 'true');
    await expect(drawn).toHaveAttribute('inert');
    // Pressed where a person would: its name, twice, and its menu. Nothing opens or selects.
    await drawn.getByRole('link').click({ force: true });
    await drawn.dblclick({ force: true });
    await drawn.click({ button: 'right', force: true });
    await expect(page.getByRole('menuitem', { name: 'Move to Trash' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('[aria-selected=true]')).toHaveCount(0);

    create.release();
    await expect(row(page, 'Reports')).toBeVisible();
    await expect(page.locator('[data-pending-row]')).toHaveCount(0);
    // Had a press opened it, the page would have gone by now.
    expect(page.url()).toBe(at);
    stop();
    await listings();
    await settingsRead();
    // One request on the way, and no epochs asked for in this account's own drive.
    expect(sent.filter((line) => line.startsWith('POST /api/drive/folders'))).toHaveLength(1);
    expect(sent.filter((line) => line.endsWith('/epochs'))).toEqual([]);
    const marks = await page.evaluate(() =>
        ['create:submitted', 'create:row-shown', 'create:confirmed'].map(
            (name) => performance.getEntriesByName(name).at(-1)?.startTime ?? null,
        ),
    );
    expect(marks.every((mark) => mark !== null)).toBe(true);
    expect(marks).toEqual([...marks].sort((a, b) => a! - b!));

    // The server's row acts: it opens, and the chain is in it.
    await row(page, 'Reports').getByRole('link', { name: 'Reports' }).click();
    await expect(row(page, '2026')).toBeVisible({ timeout: 60_000 });
    await page.goBack();
    await expect(row(page, 'Reports')).toBeVisible({ timeout: 60_000 });
});

test('a create the server never answers takes its row away and says why', async () => {
    await newFolder(page);
    await page.getByPlaceholder('Reports/2026').fill('Doomed');
    const create = await hold(page, 'POST', /^\/api\/drive\/folders$/, 'fail');
    await page.keyboard.press('Enter');
    await create.reached;
    await expect(pending(page, 'Doomed')).toHaveAttribute('aria-busy', 'true');
    create.release();
    await expect(page.getByText('Couldn’t make “Doomed”')).toBeVisible();
    await expect(pending(page, 'Doomed')).toHaveCount(0);
    await expect(row(page, 'Doomed')).toHaveCount(0);
});

test('a file is drawn pending as it is picked, and its own row lands from the completion', async () => {
    const complete = await hold(page, 'POST', /^\/api\/drive\/uploads\/[^/]+\/complete$/);
    await page.locator('input[type=file]').first().setInputFiles(sampleFiles().files.text);
    const name = 'README';
    await expect(pending(page, name)).toHaveAttribute('inert');
    await complete.reached;
    await expect(pending(page, name)).toHaveAttribute('aria-busy', 'true');
    // Its row comes from the completion's answer: no listing can answer before it lands.
    const listings = await holdAll(page, LISTING);
    complete.release();
    await expect(row(page, name)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-pending-row]')).toHaveCount(0);
    await listings();
    const marks = await page.evaluate(() =>
        ['upload:picked', 'upload:begin', 'upload:complete', 'upload:row-shown'].map(
            (mark) => performance.getEntriesByName(mark).length,
        ),
    );
    expect(marks).toEqual([1, 1, 1, 1]);
});
