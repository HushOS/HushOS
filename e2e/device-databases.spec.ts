import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type * as Connection from '../packages/drive/src/connection';
import type * as Mirror from '../packages/drive/src/mirror';

/*
 * What is kept on the device, read without being made (packages/drive/src/connection.ts): whether a
 * database is there is asked by opening it and undoing the upgrade that would make it, which the unit
 * tests can only show on a stand-in for IndexedDB. Here the same source runs in the browser itself, on
 * an empty page of the app's origin. A database made by the question would outlive a sign-out, its name
 * saying which family folder it was for; one that could not be made after it would leave no mirror.
 */
const DRIVE = join(import.meta.dirname, '..', 'packages', 'drive', 'src');
const PAGE = '/device-databases-spec';

type Rows = { rows: { key: string; value: string } };
type Loaded = { connection: typeof Connection; mirror: typeof Mirror };

/* An empty page with the two modules on `window.loaded`, as `bun build` makes them for a browser. */
async function load(page: Page) {
    const bundles = new Map(
        ['connection', 'mirror'].map((name) => {
            const out = test.info().outputPath(`${name}.js`);
            const entry = join(DRIVE, `${name}.ts`);
            execFileSync('bun', ['build', entry, '--target=browser', `--outfile=${out}`]);
            return [`${PAGE}/${name}.js`, readFileSync(out, 'utf8')];
        }),
    );
    await page.route(
        (url) => url.pathname.startsWith(PAGE),
        (route) => {
            const script = bundles.get(new URL(route.request().url()).pathname);
            return script
                ? route.fulfill({ contentType: 'text/javascript', body: script })
                : route.fulfill({
                      contentType: 'text/html',
                      body: '<!doctype html><title>.</title>',
                  });
        },
    );
    await page.goto(PAGE);
    await page.evaluate(async (at) => {
        const [connection, mirror] = await Promise.all([
            import(`${at}/connection.js`),
            import(`${at}/mirror.js`),
        ]);
        Object.assign(window, { loaded: { connection, mirror } });
    }, PAGE);
}

/* The databases the browser itself says there are. */
const databases = (page: Page) =>
    page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name));

test.beforeEach(async ({ page }) => load(page));

test('a database that isn’t there reads as missing and isn’t made, can be made right after, and one that is there opens', async ({
    page,
}) => {
    const missing = await page.evaluate(async () => {
        const { cachedConnection, databaseExists } = (window as unknown as { loaded: Loaded })
            .loaded.connection;
        const asked = cachedConnection<Rows>('asked', 1, (db) => void db.createObjectStore('rows'));
        return [await asked.existing(), await asked.existing(), await databaseExists('asked')];
    });
    expect(missing).toEqual([null, null, false]);
    expect(await databases(page)).toEqual([]);

    const made = await page.evaluate(async () => {
        const { cachedConnection, databaseExists } = (window as unknown as { loaded: Loaded })
            .loaded.connection;
        const connect = (name: string) =>
            cachedConnection<Rows>(name, 1, (db) => void db.createObjectStore('rows'));
        // The question still out as the same connection makes it.
        const asked = connect('asked');
        const question = asked.existing();
        await (await asked()).put('rows', 'kept', 'key');
        await question;
        // Another tab's connection, and the question alone.
        const there = await connect('asked').existing();
        return [await there?.get('rows', 'key'), await databaseExists('asked')];
    });
    expect(made).toEqual(['kept', true]);
    expect(await databases(page)).toEqual(['asked']);
});

test('the tree mirror of a family folder let go of is read and cleared without coming back', async ({
    page,
}) => {
    const read = await page.evaluate(async () => {
        const { createIndexedDbMirror } = (window as unknown as { loaded: Loaded }).loaded.mirror;
        const mirror = createIndexedDbMirror('mirror:folder');
        const before = await mirror.database();
        await mirror.apply('folder', 0, [], 7, before);
        const kept = await mirror.cursor('folder');
        // As another tab's wipe: this one's connection lets go of it.
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase('mirror:folder');
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
        const late = await mirror.apply('folder', 7, [], 9, before).then(
            () => 'written',
            (error: Error) => error.name,
        );
        await mirror.clear('folder');
        return [kept, late, await mirror.cursor('folder'), await mirror.workspaces()];
    });
    expect(read).toEqual([7, 'MirrorWiped', 0, []]);
    expect(await databases(page)).toEqual([]);
});
