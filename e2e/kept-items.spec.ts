import { expect, test, type Page } from '@playwright/test';
import {
    addContact,
    grip,
    moveWithNoise,
    newContext,
    newFolder,
    openFolder,
    registerAccount,
    rotationsDone,
    sampleFiles,
    shareWith,
} from './helpers';

/*
 * An editor of a shared folder sends a move whose key opens for nobody, as anyone can who writes their
 * own request: the owner's browser, the next time it is open, puts the key back, gives the folder new
 * ones, and says on the folder who changed it until the owner has looked.
 */

test.describe.configure({ mode: 'serial' });

let owner: Page;
let carol: Page;
let project: string;

const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });
const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const folderUrl = (p: Page) => new URL(p.url()).pathname;

async function makeFolder(p: Page, path: string, shows: string) {
    await newFolder(p);
    await p.getByPlaceholder('Reports/2026').fill(path);
    await p.keyboard.press('Enter');
    await expect(row(p, shows)).toBeVisible({ timeout: 60_000 });
}

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    carol = await (await newContext(browser)).newPage();
    const { email } = await registerAccount(carol);
    owner = await (await newContext(browser)).newPage();
    await registerAccount(owner);
    await owner.goto('/app/contacts');
    await addContact(owner, email);
    await owner.goto('/app/drive');
    await makeFolder(owner, 'Project/Album', 'Project');
    await openFolder(owner, 'Project');
    project = folderUrl(owner);
    await makeFolder(owner, 'Trips', 'Trips');
    await openFolder(owner, 'Album');
    await owner.locator('input[type=file]').first().setInputFiles([sampleFiles().files.markdown]);
    await expect(row(owner, 'notes.md')).toBeVisible({ timeout: 60_000 });
    await owner.goto('/app/drive');
    await row(owner, 'Project').locator('button').first().click(grip);
    await owner.getByRole('button', { name: 'Share', exact: true }).click();
    await shareWith(owner, /E2E Tester/, 'Can edit');
    await expect(owner.getByText(/shared with E2E Tester/)).toBeVisible();
    await carol.goto('/app/shared');
    await carol.locator('[data-shared="Project"]').getByRole('link', { name: 'Project' }).click();
    await expect(row(carol, 'Album')).toBeVisible({ timeout: 60_000 });
});
test.afterAll(async () => {
    await owner.context().close();
    await carol.context().close();
});

test('a folder an editor broke opens again for its owner, with new keys, and says whose change it was', async () => {
    test.setTimeout(240_000);
    // The owner isn't looking: their browser finds it the next time it is open.
    await owner.goto('/');
    await moveWithNoise(carol, 'Album', 'Trips');

    await owner.goto(project);
    await openFolder(owner, 'Trips');
    const album = row(owner, 'Album');
    await expect(album).toBeVisible({ timeout: 120_000 });
    const restored = album.locator('[data-restored]');
    await expect(restored).toHaveText('Restored after E2E’s change');
    // Heard with the name, and no taller than its neighbours have always been.
    const id = await restored.getAttribute('id');
    await expect(album.locator('[data-row-name]')).toHaveAttribute('aria-describedby', id!);
    expect(Math.round((await album.boundingBox())!.height)).toBeLessThanOrEqual(57);
    // New keys follow: what Carol had opens nothing from here on.
    await expect.poll(() => rotationsDone(owner), { timeout: 120_000 }).toBeGreaterThan(0);
    await expect(album).toBeVisible();

    // Still said after a reload, and after the folder is reached by its address, which showed nothing.
    const trips = folderUrl(owner);
    const albumId = await album.getAttribute('data-node-id');
    await owner.goto(`/app/drive/f/${albumId}`);
    await expect(row(owner, 'notes.md')).toBeVisible({ timeout: 60_000 });
    await owner.goto(trips);
    await expect(restored).toBeVisible({ timeout: 60_000 });

    // Beside a tag, the line keeps its place; a tag with no room is out of sight and out of reach.
    await album.locator('button').first().click(grip);
    await owner.keyboard.press('t');
    await dialog(owner).getByPlaceholder('Find or add a tag').fill('Summer with everyone');
    await owner.keyboard.press('Enter');
    await expect(
        dialog(owner).getByRole('checkbox', { name: 'Summer with everyone' }),
    ).toBeChecked();
    await dialog(owner)
        .getByRole('button', { name: /save tags/i })
        .click();
    const tag = album.getByRole('link', { name: 'Tag Summer with everyone' });
    await expect(tag).toBeVisible();
    const wide = owner.viewportSize()!;
    await owner.setViewportSize({ width: 360, height: 800 });
    const takesFocus = () =>
        tag.evaluate((link: HTMLElement) => {
            link.focus();
            return document.activeElement === link;
        });
    await expect.poll(takesFocus).toBe(false);
    await expect(restored).toBeVisible();
    await owner.setViewportSize(wide);
    await expect.poll(takesFocus).toBe(true);
    await owner.keyboard.press('Escape');

    // Opened in a new tab, this one hasn't shown it.
    // The page has had the click by then, and no tab opens (drive.spec.ts says why none may): heard
    // on the document, behind React's own.
    const clicked = owner.evaluate(
        () =>
            new Promise<void>((resolve) =>
                document.addEventListener(
                    'click',
                    (event) => {
                        event.preventDefault();
                        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
                    },
                    { once: true },
                ),
            ),
    );
    await album.getByRole('link', { name: 'Album' }).click({ modifiers: ['ControlOrMeta'] });
    await clicked;
    await expect(restored).toBeVisible();

    // Opened from the row that says it, it has been seen.
    await openFolder(owner, 'Album');
    await row(owner, 'notes.md').getByRole('link', { name: 'notes.md' }).click();
    await expect(dialog(owner).locator('.rt-markdown')).toContainText('Notes', { timeout: 60_000 });
    await owner.keyboard.press('Escape');
    await owner.goto(project);
    await openFolder(owner, 'Trips');
    await expect(album).toBeVisible({ timeout: 60_000 });
    await expect(restored).toHaveCount(0);

    // Carol still may edit the folder, through the share sealed again with its new key.
    await carol.goto('/app/shared');
    await carol.locator('[data-shared="Project"]').getByRole('link', { name: 'Project' }).click();
    await openFolder(carol, 'Trips');
    await expect(row(carol, 'Album')).toBeVisible({ timeout: 60_000 });
});
