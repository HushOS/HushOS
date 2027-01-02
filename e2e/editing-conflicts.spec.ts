import { readFileSync } from 'node:fs';
import { S3Client, SQL } from 'bun';
import { expect, test, type Page } from '@playwright/test';
import {
    close,
    dialog,
    downloaded,
    earlierVersions,
    editingAccount,
    editor,
    holdListings,
    openEditor,
    retype,
    row,
} from './editing';
import { e2eDatabase, grip } from './helpers';

/*
 * Editing on the web, when the file moves on under the editor: saves in one editing session leave
 * one version, its replaced objects queued for deletion at once; a save after someone else's offers
 * Save on top, Save as a copy and Open theirs, and each does what it says. A lock that drops the
 * editor's text is drafts' own. The other editing specs:
 * editing-files (open, save, encodings, leaving), editing-preview (Markdown, diagrams, what the
 * editor loads) and editing-access (who may edit, signing out).
 */

test.describe.configure({ mode: 'serial' });

let page: Page;
let other: Page;

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    ({ page } = await editingAccount(browser, ['notes.txt']));
});
test.afterAll(async () => {
    await page.context().close();
});

function storage() {
    return new S3Client({
        endpoint: process.env.STORAGE_ENDPOINT || 'http://127.0.0.1:9000',
        region: process.env.STORAGE_REGION || 'us-east-1',
        accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || 'hushos-drive',
        secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
        bucket: process.env.E2E_STORAGE_BUCKET ?? process.env.STORAGE_BUCKET,
    });
}

async function save(p: Page, text: string) {
    await retype(p, text);
    await p.keyboard.press('ControlOrMeta+s');
    await expect(dialog(p).getByText('Saved', { exact: true })).toBeVisible({ timeout: 60_000 });
}

test('saves in one editing session leave one version, the ones it replaced queued for deletion', async () => {
    const id = await row(page, 'notes.txt').getAttribute('data-node-id');
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await openEditor(page, 'notes.txt');
    for (const text of ['session one', 'session two', 'session three']) await save(page, text);
    await close(page);
    const database = new SQL(e2eDatabase().url);
    try {
        // The uploaded version and the session's one; the session's first two purged, as tombstones.
        const versions = await database`
            select v.status, u.object_key, u.amends_version_id is not null as amends
            from file_versions v join drive_uploads u on u.version_id = v.id
            where v.node_id = ${id} order by v.created_at`;
        expect(versions.map((v: { status: string }) => v.status)).toEqual([
            'ready',
            'purged',
            'purged',
            'ready',
        ]);
        expect(versions.map((v: { amends: boolean }) => v.amends)).toEqual([
            false,
            false,
            true,
            true,
        ]);
        // The amended objects: out of the object table and queued for deletion from the store in the
        // same step (the deletion worker's own schedule removes them from the bucket later; its suite
        // covers that). The two versions kept are still in the store.
        const client = storage();
        for (const replaced of versions.slice(1, 3)) {
            const [object] = await database`
                select 1 from drive_objects where object_key = ${replaced.object_key}`;
            expect(object).toBeUndefined();
            const [queued] = await database`
                select published from drive_object_deletions where object_key = ${replaced.object_key}`;
            expect(queued?.published).toBe(true);
        }
        for (const kept of [versions[0], versions[3]])
            expect(await client.file(kept.object_key).exists()).toBe(true);
    } finally {
        await database.close();
    }
    expect((await downloaded(page, 'notes.txt')).toString()).toBe('session three');
    // The version before the session is still the earlier one in history.
    expect(await earlierVersions(page, 'notes.txt')).toBe(1);
});

test.describe('when someone else saved first', () => {
    test.beforeAll(async () => {
        // A second tab of the same person: "someone else" is any other save of the file.
        other = await page.context().newPage();
        await other.goto('/app/drive');
        await expect(row(other, 'notes.txt')).toBeVisible({ timeout: 60_000 });
    });

    /*
     * Mine open with an edit, theirs saved meanwhile from the other tab; then mine saves. Both are
     * opened before either types: an editor opened on a file another tab has unsaved text in is
     * offered that tab's draft once it is kept (two seconds after typing; WebKit's run got there).
     */
    async function race(mine: string, theirs: string) {
        await openEditor(page, 'notes.txt');
        await openEditor(other, 'notes.txt');
        await retype(page, mine);
        await retype(other, theirs);
        await other.keyboard.press('ControlOrMeta+s');
        await expect(dialog(other).getByText('Saved', { exact: true })).toBeVisible({
            timeout: 60_000,
        });
        await close(other);
        await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
        const choices = page.getByRole('alertdialog');
        await expect(choices).toContainText('This file changed', { timeout: 60_000 });
        for (const choice of ['Save on top', 'Save as a copy', 'Open theirs'])
            await expect(choices.getByRole('button', { name: choice })).toBeVisible();
        return choices;
    }

    test('Save on top makes a new version after theirs, and both stay in history', async () => {
        const choices = await race('mine on top', 'theirs first');
        await choices.getByRole('button', { name: 'Save on top' }).click();
        await expect(dialog(page).getByText('Saved', { exact: true })).toBeVisible({
            timeout: 60_000,
        });
        await close(page);
        expect((await downloaded(page, 'notes.txt')).toString()).toBe('mine on top');
        await row(page, 'notes.txt')
            .locator('button')
            .first()
            .click({ ...grip, button: 'right' });
        await page.getByRole('menuitem', { name: 'Versions' }).click();
        const [earlier] = await Promise.all([
            page.waitForEvent('download'),
            dialog(page).getByRole('button', { name: 'Download earlier version' }).first().click(),
        ]);
        expect(readFileSync((await earlier.path())!, 'utf8')).toBe('theirs first');
        await page.keyboard.press('Escape');
    });

    test('Save as a copy makes a file beside it under the next free name', async () => {
        const choices = await race('mine as a copy', 'theirs again');
        await choices.getByRole('button', { name: 'Save as a copy' }).click();
        await expect(dialog(page).getByText('Saved as “notes (2).txt”')).toBeVisible({
            timeout: 60_000,
        });
        await close(page);
        expect((await downloaded(page, 'notes (2).txt')).toString()).toBe('mine as a copy');
        expect((await downloaded(page, 'notes.txt')).toString()).toBe('theirs again');
    });

    test('closing while a copy is on its way never offers Discard: it waits, then closes', async () => {
        const choices = await race('mine, copied as it closed', 'theirs once more');
        // Every listing the copy asks for (its folder, the next free name, the copy's row) held back.
        const release = await holdListings(page);
        await choices.getByRole('button', { name: 'Save as a copy' }).click();
        await dialog(page).getByRole('button', { name: 'Close preview' }).click();
        await expect(dialog(page)).toContainText('Finishing your save, then closing');
        await expect(page.getByRole('alertdialog')).toHaveCount(0);
        expect(await release()).toBeGreaterThan(0);
        await expect(page.locator('[data-slot=dialog-content]')).toHaveCount(0, {
            timeout: 60_000,
        });
        expect((await downloaded(page, 'notes (3).txt')).toString()).toBe(
            'mine, copied as it closed',
        );
        expect((await downloaded(page, 'notes.txt')).toString()).toBe('theirs once more');
    });

    test('Open theirs discards mine only after a confirmation', async () => {
        const choices = await race('mine, discarded', 'theirs to open');
        await choices.getByRole('button', { name: 'Open theirs' }).click();
        const confirm = page.getByRole('alertdialog');
        await expect(confirm).toContainText('Discard your changes?');
        await confirm.getByRole('button', { name: 'Cancel' }).click();
        // Cancelled: back to the three choices, nothing discarded.
        await expect(choices.getByRole('button', { name: 'Save on top' })).toBeVisible();
        await choices.getByRole('button', { name: 'Open theirs' }).click();
        const release = await holdListings(page);
        await confirm.getByRole('button', { name: 'Discard changes' }).click();
        // While their version is looked up: nothing can be typed or saved into the text on its way out.
        await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
        await expect(
            dialog(page).getByRole('button', { name: 'Save', exact: true }),
        ).toBeDisabled();
        expect(await release()).toBeGreaterThan(0);
        await expect(editor(page)).toContainText('theirs to open', { timeout: 60_000 });
        await expect(editor(page)).not.toContainText('mine, discarded');
        await close(page);
        expect((await downloaded(page, 'notes.txt')).toString()).toBe('theirs to open');
        await other.close();
    });
});
