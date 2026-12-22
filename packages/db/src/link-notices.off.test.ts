import { afterAll, beforeEach, expect, test } from 'vitest';

// Read once, when the settings load.
process.env.NOTIFICATIONS_ENABLED = 'false';

const { closeDatabase, resetDatabase, sentFileInput } = await import('../test/helpers');
const { driveWithInbox, MB } = await import('../test/taking');
const { db } = await import('./client');
const { driveAddLinks } = await import('./schema');
const sent = await import('./sent-files');

beforeEach(resetDatabase);
afterAll(closeDatabase);

test('with notifications off a link notes nothing to say once they are on, nor that it was said', async () => {
    const d = await driveWithInbox();
    const on = await d.link({ spaceLimit: 40n * 1024n * MB });
    await d.waiting(on, 30n * 1024n * MB);
    const refused = sentFileInput(on, { size: 20n * 1024n * MB });
    expect(await sent.beginSentFile(refused)).toEqual({ status: 'full' });
    const [link] = await db.select().from(driveAddLinks);
    expect(link).toMatchObject({ noticesDue: [], noticesTold: [], filesToldAt: null });
});
