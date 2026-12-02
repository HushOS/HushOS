import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SQL } from 'bun';
import { expect, test, type Page, type Route } from '@playwright/test';
import Vips from 'wasm-vips';
import {
    addContact,
    e2eDatabase,
    grip,
    newContext,
    newLink,
    registerAccount,
    rightClick,
    sha256,
    shareWith,
} from './helpers';

/*
 * Sharing a photo without its location and camera details (docs/editing-design.md, "As built:
 * cleaned share copies"), as two people against the production build. The owner's phone photo
 * (stored sideways, GPS, a camera canary in its EXIF, a Display P3 profile) is shared with the
 * guest and linked with Remove location and camera details: what the guest and a link's visitor
 * download is the cleaned copy, upright, the profile kept byte for byte, no EXIF, GPS or canary,
 * and the original stays byte-identical and unshared. A clean stopped by closing the sheet leaves
 * no copy, share or upload. Replace and delete the original asks first, naming who already had
 * it, then leaves the file one cleaned version. A HEIC becomes a cleaned JPEG where the browser
 * decodes it and is refused in words elsewhere. No stored object holds the canary.
 */

test.describe.configure({ mode: 'serial' });

const FIXTURES = join(__dirname, 'fixtures/images/convert');
const PHOTO = readFileSync(join(FIXTURES, 'quadrants.jpg'));
const CANARY = Buffer.from('HushCanaryCam');
// The quadrants upright: the stored bottom-left (blue) is the top-left once turned.
const BLUE = [20, 20, 230];
const OPTION = 'Remove location and camera details';

let owner: Page;
let guest: Page;
let guestEmail: string;
let vips: Awaited<ReturnType<typeof Vips>>;

const dialog = (p: Page) => p.locator('[data-slot=dialog-content]');
const row = (p: Page, name: string) =>
    p.locator('[data-node-id]').filter({ has: p.getByText(name, { exact: true }) });

async function openShare(name: string) {
    await owner.keyboard.press('Escape');
    await rightClick(row(owner, name), grip);
    await owner.getByRole('menuitem', { name: 'Share', exact: true }).click();
    await expect(dialog(owner)).toContainText('Who can open this?');
    await expect(dialog(owner).getByText(name, { exact: true })).toBeVisible();
}

async function closeShare() {
    await dialog(owner).getByRole('button', { name: 'Done' }).click();
    await expect(dialog(owner)).toHaveCount(0);
}

async function ownerDownload(name: string) {
    await owner.keyboard.press('Escape');
    await row(owner, name).locator('button').first().click(grip);
    const [file] = await Promise.all([
        owner.waitForEvent('download'),
        owner.getByRole('button', { name: 'Download', exact: true }).first().click(),
    ]);
    return new Uint8Array(readFileSync((await file.path())!));
}

/* What the guest gets from Shared with me: the item's own Download. */
async function guestDownload(name: string) {
    await guest.goto('/app/shared');
    const item = guest.locator(`[data-shared="${name}"]`);
    await expect(item).toBeVisible({ timeout: 60_000 });
    await item.getByRole('button', { name: `More for ${name}` }).click();
    const [file] = await Promise.all([
        guest.waitForEvent('download'),
        guest.getByRole('menuitem', { name: 'Download' }).click(),
    ]);
    expect(file.suggestedFilename()).toBe(name);
    return new Uint8Array(readFileSync((await file.path())!));
}

function read(bytes: Uint8Array) {
    const image = vips.Image.newFromBuffer(bytes);
    return {
        image,
        format: image.getString('vips-loader'),
        pixel: (x: number, y: number) => image.getpoint(x, y).slice(0, 3),
        has: (name: string) => image.getTypeof(name) !== 0,
        profile: () =>
            image.getTypeof('icc-profile-data')
                ? Buffer.from(image.getBlob('icc-profile-data'))
                : null,
    };
}

/* Cleaned: upright, its profile the original's byte for byte, and no EXIF, XMP, IPTC or canary. */
function expectCleaned(bytes: Uint8Array, format = 'jpegload_buffer') {
    expect(Buffer.from(bytes).includes(CANARY)).toBe(false);
    const out = read(bytes);
    expect(out.format).toBe(format);
    expect([out.image.width, out.image.height]).toEqual([48, 64]);
    const pixel = out.pixel(4, 4);
    pixel.forEach((value, i) => expect(Math.abs(value - BLUE[i]!)).toBeLessThanOrEqual(24));
    for (const field of ['exif-data', 'xmp-data', 'iptc-data', 'exif-ifd3-GPSLatitude'])
        expect(out.has(field), field).toBe(false);
    expect(out.profile()?.equals(read(PHOTO).profile()!)).toBe(true);
}

async function nodeId(p: Page, name: string) {
    return (await row(p, name).getAttribute('data-node-id'))!;
}

test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    vips = await Vips();
    // The fixture really carries what is to be removed.
    const source = read(PHOTO);
    expect(source.has('exif-ifd3-GPSLatitude')).toBe(true);
    expect(PHOTO.includes(CANARY)).toBe(true);
    expect(source.profile()).not.toBeNull();

    guest = await (await newContext(browser)).newPage();
    guestEmail = (await registerAccount(guest)).email;
    owner = await (await newContext(browser, { acceptDownloads: true })).newPage();
    await registerAccount(owner);
    await owner.goto('/app/contacts');
    await addContact(owner, guestEmail);
    await owner.goto('/app/drive');
    await owner
        .locator('input[type=file]')
        .first()
        .setInputFiles([
            { name: 'quadrants.jpg', mimeType: 'image/jpeg', buffer: PHOTO },
            {
                name: 'quadrants.heic',
                mimeType: 'image/heic',
                buffer: readFileSync(join(FIXTURES, 'quadrants.heic')),
            },
            { name: 'beach.jpg', mimeType: 'image/jpeg', buffer: PHOTO },
            {
                name: 'animated.webp',
                mimeType: 'image/webp',
                buffer: readFileSync(join(FIXTURES, 'animated.webp')),
            },
            {
                name: 'motion-google.jpg',
                mimeType: 'image/jpeg',
                buffer: readFileSync(join(FIXTURES, 'motion-google.jpg')),
            },
            {
                name: 'convert.json',
                mimeType: 'application/json',
                buffer: readFileSync(join(FIXTURES, 'convert.json')),
            },
        ]);
    for (const name of [
        'quadrants.jpg',
        'quadrants.heic',
        'beach.jpg',
        'animated.webp',
        'motion-google.jpg',
        'convert.json',
    ])
        await expect(row(owner, name)).toBeVisible({ timeout: 120_000 });
});

test.afterAll(async () => {
    await owner?.context().close();
    await guest?.context().close();
});

test('offered for photos only, off until asked for', async () => {
    await openShare('quadrants.jpg');
    await expect(dialog(owner).getByRole('checkbox', { name: OPTION })).not.toBeChecked();
    await closeShare();
    await openShare('convert.json');
    await expect(dialog(owner).getByRole('checkbox', { name: OPTION })).toHaveCount(0);
    await closeShare();
});

test('closing the sheet while it cleans leaves no copy, no share and no upload', async () => {
    // libvips's WebAssembly is held, so the clean is still on its way when the sheet closes.
    const held: Route[] = [];
    await owner.route(/\/assets\/vips-[\w-]+\.wasm$/, (route) => void held.push(route));
    await openShare('quadrants.jpg');
    await dialog(owner).getByRole('checkbox', { name: OPTION }).click();
    await shareWith(owner, /E2E Tester/);
    await expect(dialog(owner).getByText('Removing location and camera details')).toBeVisible();
    await expect.poll(() => held.length, { timeout: 60_000 }).toBeGreaterThan(0);
    await owner.keyboard.press('Escape');
    await expect(dialog(owner)).toHaveCount(0);
    await owner.unrouteAll({ behavior: 'ignoreErrors' });
    for (const route of held) await route.continue().catch(() => {});

    await owner.reload();
    await expect(row(owner, 'quadrants.jpg')).toBeVisible({ timeout: 60_000 });
    await expect(row(owner, 'quadrants (cleaned).jpg')).toHaveCount(0);
    const database = new SQL(e2eDatabase().url);
    try {
        const id = await nodeId(owner, 'quadrants.jpg');
        const [node] = await database`select workspace_id from drive_nodes where id = ${id}`;
        const shares = await database`
            select count(*)::int as n from drive_shares where workspace_id = ${node.workspace_id}`;
        expect(shares[0].n).toBe(0);
        const open = await database`
            select count(*)::int as n from drive_uploads
            where workspace_id = ${node.workspace_id} and status in ('open', 'completing')`;
        expect(open[0].n).toBe(0);
    } finally {
        await database.close();
    }
});

test('a share the server refuses takes the copy back, by the server’s own guarded delete', async () => {
    const grant = /\/versions\/[^/]+\/shares$/;
    await owner.route(grant, (route) =>
        route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'stale', message: 'This item changed.' }),
        }),
    );
    const removed = owner.waitForResponse(
        (reply) => reply.request().method() === 'DELETE' && reply.url().includes('/while-only/'),
        { timeout: 120_000 },
    );
    await openShare('quadrants.jpg');
    await dialog(owner).getByRole('checkbox', { name: OPTION }).click();
    await shareWith(owner, /E2E Tester/);
    // Nobody touched it: it is as this browser says it made it, so it goes for good.
    expect((await removed).status()).toBe(200);
    await expect(dialog(owner)).toContainText('This item changed.');
    await expect(dialog(owner)).not.toContainText('so it was kept');
    await expect(dialog(owner)).not.toContainText('still in the folder');
    await owner.unroute(grant);
    await closeShare();
    await owner.reload();
    await expect(row(owner, 'quadrants.jpg')).toBeVisible({ timeout: 60_000 });
    await expect(row(owner, 'quadrants (cleaned).jpg')).toHaveCount(0);
});

test('shared with the guest: the guest gets the cleaned copy, the original stays as it was', async () => {
    await openShare('quadrants.jpg');
    await dialog(owner).getByRole('checkbox', { name: OPTION }).click();
    await expect(dialog(owner).getByRole('radio', { name: 'Save as a new file' })).toBeChecked();
    await shareWith(owner, /E2E Tester/);
    await expect(owner.getByText('“quadrants (cleaned).jpg” shared with E2E Tester')).toBeVisible({
        timeout: 120_000,
    });
    // The sheet goes on as the copy's: that is what was shared.
    await expect(dialog(owner).getByText('quadrants (cleaned).jpg', { exact: true })).toBeVisible();
    await expect(dialog(owner).locator(`[data-share="${guestEmail}"]`)).toBeVisible();
    await closeShare();
    await expect(row(owner, 'quadrants (cleaned).jpg')).toBeVisible({ timeout: 60_000 });

    expectCleaned(await guestDownload('quadrants (cleaned).jpg'));
    // Only the copy was shared: the original isn't the guest's to see.
    await expect(guest.locator('[data-shared="quadrants.jpg"]')).toHaveCount(0);
    // The original, byte for byte.
    expect(sha256(await ownerDownload('quadrants.jpg'))).toBe(sha256(PHOTO));
});

test('a link made with it on opens the cleaned copy for a visitor', async ({ browser }) => {
    await openShare('beach.jpg');
    await dialog(owner).getByRole('checkbox', { name: OPTION }).click();
    const url = await newLink(owner);
    await expect(dialog(owner).getByText('beach (cleaned).jpg', { exact: true })).toBeVisible();
    await closeShare();
    const visitor = await (await newContext(browser, { acceptDownloads: true })).newPage();
    try {
        await visitor.goto(url);
        await expect(visitor.getByText('beach (cleaned).jpg').first()).toBeVisible({
            timeout: 60_000,
        });
        const [file] = await Promise.all([
            visitor.waitForEvent('download'),
            visitor.getByRole('button', { name: 'Download', exact: true }).first().click(),
        ]);
        expectCleaned(new Uint8Array(readFileSync((await file.path())!)));
    } finally {
        await visitor.context().close();
    }
    expect(sha256(await ownerDownload('beach.jpg'))).toBe(sha256(PHOTO));
});

test('replace and delete the original asks first, then leaves one cleaned version', async () => {
    // Shared with the guest as it is: the question names them.
    await openShare('beach.jpg');
    await shareWith(owner, /E2E Tester/);
    await expect(dialog(owner).locator(`[data-share="${guestEmail}"]`)).toBeVisible({
        timeout: 60_000,
    });
    await dialog(owner).getByRole('checkbox', { name: OPTION }).click();
    await dialog(owner).getByRole('radio', { name: 'Replace and delete the original' }).click();
    await dialog(owner).getByRole('button', { name: 'New link' }).click();
    await expect(dialog(owner)).toContainText('Replace “beach.jpg” and delete the original?');
    await expect(dialog(owner)).toContainText(
        'The original, with its location and camera details, and its earlier versions are deleted for good. E2E Tester could already have opened or kept it.',
    );
    // Cancel changes nothing.
    await dialog(owner).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(owner)).toContainText('Who can open this?');
    await expect(dialog(owner).locator('[data-link]')).toHaveCount(0);
    // Asked again, and answered.
    await dialog(owner).getByRole('button', { name: 'New link' }).click();
    await dialog(owner).getByRole('button', { name: 'Replace and delete' }).click();
    const card = dialog(owner).locator('[data-link]').first().locator('button[data-url]');
    await expect(card).toBeVisible({ timeout: 120_000 });
    // The sheet stays the original's: the same file is what is linked.
    await expect(dialog(owner).getByText('beach.jpg', { exact: true })).toBeVisible();
    await closeShare();

    const database = new SQL(e2eDatabase().url);
    try {
        const id = await nodeId(owner, 'beach.jpg');
        const versions = await database`
            select status from file_versions where node_id = ${id} order by created_at`;
        // The original is gone for good; only the cleaned version is left.
        expect(versions.map((version: { status: string }) => version.status)).toEqual([
            'purged',
            'ready',
        ]);
    } finally {
        await database.close();
    }
    // The guest, who had the original, now gets the cleaned version and nothing earlier.
    expectCleaned(await guestDownload('beach.jpg'));
});

test('a HEIC is cleaned to a JPEG copy where the browser reads HEIC, refused in words elsewhere', async ({
    browserName,
}) => {
    await openShare('quadrants.heic');
    await dialog(owner).getByRole('checkbox', { name: OPTION }).click();
    // A HEIC is never replaced: its cleaned JPEG would be a version in another format.
    await expect(dialog(owner).getByRole('radio')).toHaveCount(0);
    await expect(dialog(owner)).toContainText('“quadrants (cleaned).jpg”');
    if (browserName === 'webkit') {
        await newLink(owner);
        await closeShare();
        await expect(row(owner, 'quadrants (cleaned) (2).jpg')).toBeVisible({ timeout: 60_000 });
        return;
    }
    {
        await dialog(owner).getByRole('button', { name: 'New link' }).click();
        await expect(
            owner.getByText(
                'This browser can’t open HEIC photos such as “quadrants.heic”. Use Safari, or HushOS on your phone.',
            ),
        ).toBeVisible({ timeout: 60_000 });
        await closeShare();
        // Nothing was made and nothing linked.
        await expect(row(owner, 'quadrants (cleaned) (2).jpg')).toHaveCount(0);
        const database = new SQL(e2eDatabase().url);
        try {
            const id = await nodeId(owner, 'quadrants.heic');
            const links = await database`
                select count(*)::int as n from drive_links where node_id = ${id}`;
            expect(links[0].n).toBe(0);
        } finally {
            await database.close();
        }
    }
});

for (const { name, words, copy } of [
    {
        // Typed as a still WebP: only its bytes say it moves.
        name: 'animated.webp',
        words: '“animated.webp” moves, and only its first frame would be kept, so it wasn’t cleaned or shared.',
        copy: 'animated (cleaned).webp',
    },
    {
        // A Pixel's motion photo: a JPEG with its video after the picture.
        name: 'motion-google.jpg',
        words: '“motion-google.jpg” is a motion photo, and its video would be lost, so it wasn’t cleaned or shared.',
        copy: 'motion-google (cleaned).jpg',
    },
]) {
    test(`${name} is refused in words: never cleaned to a still, nothing replaced or shared`, async () => {
        await openShare(name);
        await dialog(owner).getByRole('checkbox', { name: OPTION }).click();
        // Refused when its bytes are read, before anything is made or deleted.
        await dialog(owner).getByRole('radio', { name: 'Replace and delete the original' }).click();
        await dialog(owner).getByRole('button', { name: 'New link' }).click();
        await dialog(owner).getByRole('button', { name: 'Replace and delete' }).click();
        await expect(owner.getByText(words)).toBeVisible({ timeout: 60_000 });
        await closeShare();
        const database = new SQL(e2eDatabase().url);
        try {
            const id = await nodeId(owner, name);
            // Its history whole (nothing replaced or deleted) and no link made.
            const versions = await database`
                select status from file_versions where node_id = ${id}`;
            expect(versions.map((version: { status: string }) => version.status)).toEqual([
                'ready',
            ]);
            const links = await database`
                select count(*)::int as n from drive_links where node_id = ${id}`;
            expect(links[0].n).toBe(0);
        } finally {
            await database.close();
        }
        await expect(row(owner, copy)).toHaveCount(0);
    });
}

test('no stored object holds the camera canary', async () => {
    const { S3Client } = await import('bun');
    const database = new SQL(e2eDatabase().url);
    let keys: string[];
    try {
        const id = await nodeId(owner, 'quadrants.jpg');
        const [node] = await database`select workspace_id from drive_nodes where id = ${id}`;
        const objects = await database`
            select object_key from drive_objects where workspace_id = ${node.workspace_id}`;
        keys = objects.map((object: { object_key: string }) => object.object_key);
        expect(keys.length).toBeGreaterThanOrEqual(4);
    } finally {
        await database.close();
    }
    const client = new S3Client({
        endpoint: process.env.STORAGE_ENDPOINT || 'http://127.0.0.1:9000',
        region: process.env.STORAGE_REGION || 'us-east-1',
        accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || 'hushos-drive',
        secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
        bucket: process.env.E2E_STORAGE_BUCKET ?? process.env.STORAGE_BUCKET,
    });
    for (const key of keys) {
        const bytes = Buffer.from(await client.file(key).bytes());
        expect(bytes.includes(CANARY), key).toBe(false);
    }
});
