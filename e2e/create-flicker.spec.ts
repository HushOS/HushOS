import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { newFolder, newPage, registerAccount } from './helpers';

/*
 * A new folder or upload never blinks out. From the frame its row is first on screen (pending, as
 * Create is pressed or the file is picked) until three seconds later, and until the server's own
 * row has stood for a second, every animation frame shows a row with its name, pending or the
 * server's. The page samples itself, so one frame between the pending row going and the
 * server's row showing fails it, and so does a row that is in the page but faded out (an
 * entrance replayed for the server's row, which starts it transparent). With latency added, as
 * from a far edge, and without; among other rows, in a subfolder, for a chain ("a/b"), in the
 * grid, on Home, and for uploads. Each write is held at the network until the pending row has
 * been on screen, so the handoff from it to the server's row is what is sampled, however fast
 * the page or the runner.
 */

test.describe.configure({ mode: 'serial' });

let page: Page;
let cdp: CDPSession;

const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });

/* How visible the most visible row of each kind naming the item was, in one frame. */
type Frame = { t: number; pending: number; server: number };
/* A row at least this opaque is on screen. */
const SEEN = 0.5;

/*
 * Samples, every animation frame, how visible a row naming `name` is: for `ms` at least, and
 * until the server's row has been on screen for a second.
 */
async function startSampling(p: Page, name: string, ms = 3_000) {
    await p.evaluate(
        ({ name, ms, seen }) => {
            const w = window as unknown as { __frames: Frame[]; __sampled: boolean };
            const frames: Frame[] = [];
            w.__frames = frames;
            w.__sampled = false;
            // A row's opacity times its ancestors': in the page but faded out counts as not drawn.
            const opacity = (element: Element) => {
                let value = 1;
                for (let at: Element | null = element; at; at = at.parentElement)
                    value *= Number(getComputedStyle(at).opacity);
                return value;
            };
            const shown = (selector: string) =>
                Math.max(
                    0,
                    ...[...document.querySelectorAll(selector)]
                        .filter((element) =>
                            [element, ...element.querySelectorAll('*')].some(
                                (child) =>
                                    child.childElementCount === 0 &&
                                    child.textContent?.trim() === name,
                            ),
                        )
                        .map(opacity),
                );
            const start = performance.now();
            let serverSince: number | null = null;
            const tick = () => {
                const t = performance.now() - start;
                const frame = {
                    t: Math.round(t),
                    pending: shown('[data-pending-row]'),
                    server: shown('[data-node-id]'),
                };
                frames.push(frame);
                if (frame.server < seen) serverSince = null;
                else serverSince ??= t;
                const settled = serverSince !== null && t - serverSince >= 1_000;
                if ((t < ms || !settled) && t < 30_000) requestAnimationFrame(tick);
                else w.__sampled = true;
            };
            requestAnimationFrame(tick);
        },
        { name, ms, seen: SEEN },
    );
}

/* Fails on any frame, after the row was first on screen, with no row naming `name` on screen. */
async function expectNoGap(p: Page, name: string) {
    await p.waitForFunction(() => (window as unknown as { __sampled: boolean }).__sampled, null, {
        timeout: 60_000,
    });
    const frames = await p.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames);
    const seen = (frame: Frame) => Math.max(frame.pending, frame.server) >= SEEN;
    const first = frames.findIndex(seen);
    expect(first, `"${name}" was never drawn`).toBeGreaterThanOrEqual(0);
    // Drawn pending first: the handoff to the server's row was on screen to be sampled.
    expect(frames[first]!.pending, `"${name}" drawn pending first`).toBeGreaterThanOrEqual(SEEN);
    const gaps = frames.slice(first).filter((frame) => !seen(frame));
    // Soft: the paths after it still run, so one run names every path that blinks.
    expect
        .soft(
            gaps.map((frame) => frame.t),
            `ms after Create with no row named "${name}" on screen`,
        )
        .toEqual([]);
    expect
        .soft(frames.at(-1)!.server, `"${name}" ends as the server's row`)
        .toBeGreaterThanOrEqual(SEEN);
}

/* Holds the next POST to `path` until the returned release is called. */
async function hold(p: Page, path: RegExp) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await p.route(
        (url) => path.test(url.pathname),
        async (route) => {
            expect(route.request().method()).toBe('POST');
            await released;
            await route.fallback();
        },
        { times: 1 },
    );
    return release;
}
/* Until the sampler has seen the pending row on screen. */
const pendingSeen = (p: Page) =>
    p.waitForFunction(
        (seen) =>
            (window as unknown as { __frames: Frame[] }).__frames.some(
                (frame) => frame.pending >= seen,
            ),
        SEEN,
        { timeout: 30_000 },
    );

async function createAndWatch(p: Page, typed: string, shown: string) {
    await newFolder(p);
    await p.getByPlaceholder('Reports/2026').fill(typed);
    // Whatever the dialog asked for as it opened has answered, as after a person typed.
    await p.waitForLoadState('networkidle');
    const release = await hold(p, /^\/api\/drive\/folders$/);
    await startSampling(p, shown);
    await p.keyboard.press('Enter');
    await pendingSeen(p);
    release();
    await expectNoGap(p, shown);
    await expect(row(p, shown)).toBeVisible();
}

async function uploadAndWatch(p: Page, name: string) {
    await p.waitForLoadState('networkidle');
    const release = await hold(p, /^\/api\/drive\/uploads\/[^/]+\/complete$/);
    await startSampling(p, name);
    await p
        .locator('input[type=file]')
        .first()
        .setInputFiles({
            name,
            mimeType: 'text/plain',
            buffer: Buffer.from(`${name}\n`),
        });
    await pendingSeen(p);
    release();
    await expectNoGap(p, name);
    await expect(row(p, name)).toBeVisible();
}

/* Every request from now on takes `ms` longer each way. */
async function latency(ms: number) {
    await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: ms,
        downloadThroughput: -1,
        uploadThroughput: -1,
    });
}

test.beforeAll(async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'latency is added through CDP');
    test.setTimeout(300_000);
    // The rows' entrance is what blanked them: it runs only with motion allowed.
    page = await newPage(browser, { reducedMotion: 'no-preference' });
    await registerAccount(page);
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    // Other rows around the new ones, so each lands among them.
    for (const name of ['Alpha', 'Mid', 'Zulu']) {
        await newFolder(page);
        await page.getByPlaceholder('Reports/2026').fill(name);
        await page.keyboard.press('Enter');
        await expect(row(page, name)).toBeVisible();
    }
});
test.afterAll(async () => {
    await page?.close();
});

test('a new folder never blinks out, at local speed, alone or as a chain', async () => {
    await createAndWatch(page, 'local-one', 'local-one');
    await createAndWatch(page, 'chain-a/chain-b', 'chain-a');
});

test('a new folder never blinks out from far away: My files, a subfolder, a chain, the grid', async () => {
    test.setTimeout(180_000);
    await latency(300);
    await createAndWatch(page, 'far-one', 'far-one');
    await createAndWatch(page, 'far-chain/inner', 'far-chain');
    await row(page, 'Mid').getByRole('link', { name: 'Mid' }).click();
    await expect(page.getByText('Nothing here yet')).toBeVisible({ timeout: 60_000 });
    await createAndWatch(page, 'sub-one', 'sub-one');
    await createAndWatch(page, 'sub-two', 'sub-two');
    await page.getByRole('button', { name: 'Show as grid' }).click();
    await createAndWatch(page, 'grid-one', 'grid-one');
    await page.getByRole('button', { name: 'Show as list' }).click();
});

test('an upload never blinks out, from far away and at local speed', async () => {
    test.setTimeout(180_000);
    await uploadAndWatch(page, 'far-upload.txt');
    await latency(0);
    await uploadAndWatch(page, 'local-upload.txt');
});

test('on Home, neither a new folder nor an upload blinks out', async () => {
    test.setTimeout(180_000);
    await page.getByRole('link', { name: 'Home', exact: true }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible({
        timeout: 60_000,
    });
    // Home's tiles are drawn and settled, whatever they are: this test may run on its own.
    await expect(page.locator('[data-node-id]:not([inert])').first()).toBeVisible({
        timeout: 60_000,
    });
    await createAndWatch(page, 'home-one', 'home-one');
    await latency(300);
    await createAndWatch(page, 'home-far', 'home-far');
    await uploadAndWatch(page, 'home-upload.txt');
});
